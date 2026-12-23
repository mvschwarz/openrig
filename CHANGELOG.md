# OpenRig Changelog

Agent-readable release notes for coding agents and human operators installing,
upgrading, or operating OpenRig.

Versioning: pre-1.0 minor releases may include contract additions,
deprecations, and behavioral changes. Breaking changes are called out explicitly.

---

## [0.8.1]

OpenRig 0.8.1 is a patch that finishes what 0.8.0 started. Herdr in the browser stays available on macOS, Studio opens Codex sessions, Home becomes ready on the page you already have open, and you can answer more permission requests in your own words from Needs you.

### Before you upgrade

Upgrading from 0.7.x? Read [0.8.0's Before you upgrade](https://github.com/mvschwarz/openrig/releases/tag/v0.8.0) first: it covers Studio starting with the daemon, the classic UI's new address, and becoming the person OpenRig asks. 0.8.1 adds no database migrations.

A Studio workspace on 0.8.0 upgrades in place and keeps its settings, data, apps, team and conversation.

### What gets better

**Herdr in the browser stays available on macOS.** On macOS, a process group whose members have exited but haven't been cleaned up yet answers "permission denied" when it's signalled. Studio read that as a stop it couldn't confirm, so Herdr in the browser could stay off until you restarted OpenRig. Studio now waits for such a group to finish, up to its usual 5 seconds, both when it signals the group and while it checks that it's gone. This fixes 0.8.0's known issue "Herdr in the browser on macOS". The same repair applies when Studio shuts down or restarts its web page. ([#5133](https://github.com/mvschwarz/openrig/pull/5133))

**Codex sessions in Studio.** The session viewer opens Codex sessions as well as Claude ones.
- It shows the person's messages and Codex's replies, and names Codex as the speaker.
- It keeps your words beside any context Codex added.
- It reads the session's folder from the session's own records.

([#5134](https://github.com/mvschwarz/openrig/pull/5134))

**Home's Ask goes to your Advisor.** Home's Ask box, its Conversation link and its example asks go to the kernel's Advisor when it's listed and isn't offline, and otherwise to your team's lead. The Welcome page still talks to the lead.

**Home becomes ready on the page you have open.**
- While your agents are still starting, Home says "Starting your team, about a minute per agent." When the lead is ready, the Ask box appears on the same page, with anything you'd typed kept. You don't need to reload.
- Home calls the team ready only when Core says it is: on the kernel, when every kernel agent is ready; for another lead, when its seat reports ready.
- If Home can't read the team's state for a while, it keeps what it showed, says "Checking on your team…", and keeps checking, instead of saying there's no team lead. If the team couldn't start, Home says so.
- If an agent is down or needs attention, Home shows the Ask box without calling the team ready. The Agents page shows that agent's state.
- Work shows "Your Operator is starting" only on an empty first look.
- The Agents page no longer asks you to sign in while you're signed in and the lead is still starting.

**An agent out of usage says so.**
- When a provider's usage limit stops an agent, its card and its own page say why it stopped and when it resumes, in your local time. When no time is known, they say "when its usage resets", and once the reset has passed, that its usage has reset. The note clears when the agent resumes, including on another machine's agent page.
- A permission prompt waiting on that agent keeps its card beside the limit.

**More permission answers in Needs you.** When a Claude Code agent's permission request is sent to a conversation you have with an agent, you can now answer it in your own words, beyond its options or a plain yes or no. Before, that route refused those words.
- Your words go to the agent in that conversation, which judges the request. That may be a different agent from the one asking for permission.
- Your own words don't allow or deny the request by themselves. One of its options, or a plain yes or no, still answers it directly.
- Requests that already went to the Operator to judge keep that route, and the card now names who received your words.
- If the card says "Answer in its terminal", answer in the terminal. Codex permission requests still need the terminal.
- If the request is answered in its terminal first, your card says so, and a later decision isn't recorded as applied.

**Your words show on an agent's question.** When you answer an agent's ordinary question from Needs you in your own words, its card shows your words and names the agent they went to.

**Missions keep their ID.** `rig scope mission create` also writes the mission's ID into `mission.yaml` as `metadata.id`, beside its name, and its advice names both files where the ID is edited.

### Behaviour that changed
- **Words on a permission request sent to a conversation:** on a Claude Code agent's permission request sent to a conversation, words beyond its options or a plain yes or no are no longer refused. They go to the agent in that conversation to judge (see above). Option picks and a plain yes or no are unchanged.
- **Home's Ask** goes to the kernel's Advisor when it's listed and not offline, where 0.8.0 sent it to the lead.

### Known issues
- **Codex agents can fail to resume (added December 20, 2026).** With Codex 0.178.0 or 0.179.0, OpenRig can fail to resume a saved Codex conversation, including after a restart or restore, with `Cannot confirm --add-dir in the current workspace before resuming.` This compatibility issue also affects earlier OpenRig releases; upgrading to 0.8.1 does not fix it. Follow [#5016](https://github.com/mvschwarz/openrig/issues/5016) for updates on a fix.
- **An agent can stay marked "at a prompt" after you refuse the prompt in its terminal.** If you refuse a permission prompt in the agent's terminal while that prompt's card is open in Needs you, OpenRig can go on showing the agent as waiting at a prompt for several minutes. During that time Needs you shows a card for a prompt that has already ended, and `rig send` to that agent is refused. An answer given on that card then is withdrawn and not sent. 0.8.0 behaves the same way. We're working on a fix for a later patch.
- **Requests through a proxy can fail under load on Node 22.24.0.** When OpenRig's command-line client reaches the daemon over HTTPS through a proxy, such as one an agent's sandbox supplies, a request can occasionally fail with "socket hang up" before it's sent. Node 22.24.0 added a check that stops a request when its connection already has data waiting. OpenRig's proxy connection hands the request over before the secure handshake has finished, so on a busy machine the daemon's handshake reply can arrive first and trip that check. Node's own report of the same check ([nodejs/node#68144](https://github.com/nodejs/node/issues/68144)) also lists 24.24.0 and 26.15.0. 0.8.0 has the same behaviour, and a fix is planned for a later patch.
- **Answering a Codex seat's permission prompt from Needs you isn't supported.** The prompt shows in Needs you, but you answer it in the agent's terminal.
- **A Codex seat whose config names a permission profile:** when OpenRig launches a Codex seat with `-s workspace-write` and the seat's `config.toml` sets `default_permissions`, Codex applies `-s workspace-write` instead of that named profile. OpenRig keeps the profile's choice to turn network access off, but the rest of the profile doesn't apply to the seat. This is an existing limit, unchanged in 0.8.1. ([#4748](https://github.com/mvschwarz/openrig/issues/4748))
- **Smaller issues we'll fix in a later patch:**
  - If an answer in your own words is retried while Core can't return the prompt's card, the receipt can name the agent that asked instead of the conversation's agent.
  - On another machine's agent page that stays open, the status label and its "as of" line can lag until you reload, and a change from a usage limit to a needed sign-in shows no sign-in line until you reload.
  - If one of Home's first reads is slow, the lead's line can stay blank until that read finishes, up to about 30 seconds, before "Checking on your team…" appears.
  - If you answer while the "Your replies" count is still loading for the first time, the count can stay one behind until you reload.
  - Once a project becomes a mission, its "See the session" link isn't shown.
  - Once your team has posts in the Press, Home's general Ask box isn't shown; each post has its own "Ask … about this" link.
- **Release testing:** these were checked in code and automated tests, not on a real machine: Home staying on the same page across a restart of the team's kernel, the usage-limit note (no test account actually ran out of usage), the receipts for a retried answer, and how a Codex reply looks in the session viewer. On macOS, the Herdr helper's stop and restart paths that testing reached showed no regression. The exact situation the fix handles didn't occur, so the fix itself is checked in code, and the browser view wasn't checked. The setup prompt pasted into Claude Code was walked on an earlier 0.8.1 build that was already installed, skipping the prompt's install step. On the final package, the Mac setup commands were run by hand rather than pasted. The prompt is unchanged, but the package it installs changed. macOS testing used macOS 26.7.2.
- **Carried from 0.8.0:** every 0.8.0 known issue except "Herdr in the browser on macOS", which this release fixes. See the [0.8.0 notes](https://github.com/mvschwarz/openrig/releases/tag/v0.8.0).

### For the agent doing the upgrade

Use the same steps as for [0.8.0](https://github.com/mvschwarz/openrig/releases/tag/v0.8.0) (stop, back up the database and its `-wal` file, install, start, or the systemd and launchd steps), with `@openrig/cli@0.8.1` and the backup named `before-0.8.1`. The bundled `openrig` plugin is 0.8.1, and `openrig-core` stays 0.1.64.

## [0.7.32]

OpenRig 0.7.32 makes a team of coding agents more dependable day to day. Messages and wakes reach seats that 0.7.31 misread, more kinds of stalled work reach someone who can move it, and restores and handovers keep the right conversation. Queue listings and workflow reads do far less work as history grows. Most of the changes come from people using OpenRig. Before you upgrade, note the database migrations, the bundled plugin that replaces its installed copy at the first start, and the inventory a `rig network` enrollment may now share.

### Before you upgrade

To upgrade, stop the daemon, back up its database, install the patch and start the daemon again. The daemon's own stop command leaves your agents running. If systemd or launchd manages it, first check the settings below that keep the manager from stopping the seats too. Don't use `rig down` for the upgrade. The exact commands are under "For the agent doing the upgrade" below.

The first start applies 20 database migrations. They add tables, columns and indexes and change no existing data, though a few build an index over existing queue or usage rows once, which can take a moment on a large database. Going back to 0.7.31 on a migrated database isn't established, so keep the backup.

At the first start, the daemon installs its bundled `openrig-core` plugin 0.1.49 over the installed copy, as it does for every newer version, and keeps the files it replaced under `backups/managed-refresh/` in the OpenRig home. If you edited files in the installed copy, copy your changes back from there. In a Codex home, it's installed only where a Codex seat has selected the plugin, and waits until no Codex seat runs there. The daemon doesn't update the `openrig` plugin in the Claude Code or Codex you're working in, outside your team; its 0.7.32 changes reach you when you update that plugin there.

If this machine is enrolled with `rig network enroll`, then from the first start its daemon asks the network's account site whether your account there lists this machine as your own computer. On a network you own, if the machine is listed that way, about ten seconds after startup the daemon begins sharing its fleet inventory with that account page: the machines in `hosts.yaml` with their rigs, seats, runtimes, states and last activity, refreshed every 5 minutes. To stop, run `rig network sharing <network> off`; this also asks the account to delete what it holds for this machine. There is no documented setting to turn sharing off before the first start, so the first upload may already have happened when you turn it off. With no enrollment, nothing is sent; on a network you don't own, sharing stays off unless you choose `on`. ([#4394](https://github.com/mvschwarz/openrig/pull/4394))

### What gets better

**Messages and wakes reach the right seats.** Sends and wakes reach Claude Code seats whose footer shows the Remote Control hint, or whose finished reply quoted a prompt's numbered choices, and they're never typed into Claude Code's plan approval or AskUserQuestion. Idle Codex 0.169 and later seats stop flapping to working. A Codex seat resumed with `codex resume` keeps receiving sends after its first `/clear`, and a Claude Code seat keeps its identity after `/clear`. ([#4650](https://github.com/mvschwarz/openrig/pull/4650), [#4654](https://github.com/mvschwarz/openrig/pull/4654), [#4656](https://github.com/mvschwarz/openrig/pull/4656), [#4465](https://github.com/mvschwarz/openrig/pull/4465), [#4525](https://github.com/mvschwarz/openrig/pull/4525), [#4587](https://github.com/mvschwarz/openrig/pull/4587))

**Stalled work reaches someone who can move it.** On an install where nobody is registered to answer questions, work left for an agent seat that's gone now sends its sender the usual stuck-work notice instead of sitting silent. Pi and OMP turn failures go to the seat's escalation owner, and `rig ps --nodes` and `rig health` show those seats' recent turn results. `rig seat move-work <source> --to <destination>` moves a seat's open tasks to another seat, and an opt-in wake window (`rig seat set-wake-window <seat> --seconds <1-20>`) lets routine tasks share one wake. A `keep_alive` seat whose agent exited to its shell is relaunched in its own pane. ([#4578](https://github.com/mvschwarz/openrig/pull/4578), [#4434](https://github.com/mvschwarz/openrig/pull/4434), [#4479](https://github.com/mvschwarz/openrig/pull/4479), [#4561](https://github.com/mvschwarz/openrig/pull/4561), [#4613](https://github.com/mvschwarz/openrig/pull/4613))

**Restores and handovers keep the right conversation.** A seat stopped before it ever became ready, for example at Claude Code's workspace-trust prompt, starts fresh with `rig launch` instead of failing to resume. A Claude fork resumes the conversation its hook recorded, and when a fork handover's new fork can't open, the seat keeps its current conversation and process. Moving a seat to a community harness that takes its first input at launch, such as Cursor, passes the handover there. An interrupted kernel restore recovers at the next start. `rig seat restart --rig <rig> --keep-conversation` plans an in-place restart of every Claude Code seat in a rig, and `--apply` runs it one seat at a time. ([#4577](https://github.com/mvschwarz/openrig/pull/4577), [#4727](https://github.com/mvschwarz/openrig/pull/4727), [#4312](https://github.com/mvschwarz/openrig/pull/4312), [#4724](https://github.com/mvschwarz/openrig/pull/4724), [#4567](https://github.com/mvschwarz/openrig/pull/4567), [#4488](https://github.com/mvschwarz/openrig/pull/4488))

**Less work as history grows.** Queue listings, workflow reads and handing work to your team from the conversation you're working in do far less work as history grows, and `rig up` and `rig down` no longer fail with `database is locked`. ([#4668](https://github.com/mvschwarz/openrig/pull/4668), [#4669](https://github.com/mvschwarz/openrig/pull/4669), [#4667](https://github.com/mvschwarz/openrig/pull/4667), [#4679](https://github.com/mvschwarz/openrig/pull/4679), [#4665](https://github.com/mvschwarz/openrig/pull/4665))

**Starting a team.** A new Starter or factory team's lead claims your goal before it writes its roster, so its roster question reaches you where you asked for the work. Codex seats no longer stop at "Hooks need review" when the conversation plugin is installed in the Codex home they share, and the `rigs` skill now shows the whole Exa and Context7 entries for turning them off in Codex. The `rigs` skill also says exactly what each of its commands prints, reads, changes and asks, and the README has a direct install path. Before the commands that start OpenRig, the README now says that OpenRig also starts its operator and other kernel agents, and that their default permissions allow work without asking at every step and can reach beyond your project, with a link to the settings that change them. ([#4745](https://github.com/mvschwarz/openrig/pull/4745), [#4627](https://github.com/mvschwarz/openrig/pull/4627), [#4689](https://github.com/mvschwarz/openrig/pull/4689), [#4751](https://github.com/mvschwarz/openrig/pull/4751))

**Paired machines.** `rig host pair` records the paired machine's own id, so a reply to it routes without `rig host doctor`. Tasks staged for that machine before pairing go with `rig queue staged --push --for <alias>`, each with its own id. A pairing request says who is asking, and an account move within one runtime keeps the seat's own permission choice. Linking a machine the home can't reach (`rig host dial-home`) and an optional sign-in door are new and experimental; see Known issues. ([#4683](https://github.com/mvschwarz/openrig/pull/4683), [#4493](https://github.com/mvschwarz/openrig/pull/4493), [#4744](https://github.com/mvschwarz/openrig/pull/4744), [#4499](https://github.com/mvschwarz/openrig/pull/4499), [#4637](https://github.com/mvschwarz/openrig/pull/4637))

**Native Windows (experimental).** The contributor demonstrated the `starter` rig's Claude Code builder and Codex reviewer completing a queued change under psmux on Windows 10, without WSL. An opt-in installer script sets it up. Native Windows was not part of our release testing. ([#4441](https://github.com/mvschwarz/openrig/pull/4441), [#4710](https://github.com/mvschwarz/openrig/pull/4710))

**Also,** fixes across the TUI, `rig capture`, dotted tmux session names, `rig ui open` on Linux and Slack formatting; `wraps:` lets an agent spec extend a stock one; a rig spec can set `claude_remote_control`; `rig watchdog list`, `show` and `status` no longer show a token or percentage context watch as waiting to bind a transcript ([#4753](https://github.com/mvschwarz/openrig/pull/4753)); and the daemon moves to `@hono/node-server` 1.19.19 and tar 8. Every pull request in this release is listed in the [comparison with 0.7.31](https://github.com/mvschwarz/openrig/compare/v0.7.31...v0.7.32).

### Behaviour that changed

- **Turn-failure notices:** each Pi or OMP turn-failure episode becomes a "Turn failure at <seat>" task, with a wake, for the seat's escalation owner. On the first pass after the upgrade, only failures by a Pi or OMP seat's current agent count. With no owner, nothing is sent, and there's no setting to turn it off. ([#4434](https://github.com/mvschwarz/openrig/pull/4434))
- **Removing a paired machine:** `rig host remove <id>` now also deletes the token file pairing wrote for that machine, and its marker, while the file still holds what pairing wrote. That includes machines paired with 0.7.31. Other credential files stay. ([#4499](https://github.com/mvschwarz/openrig/pull/4499))
- **Proxy and certificate settings:** managed Claude Code, OMP and Pi launches now pass on the proxy and CA variables (`HTTP(S)_PROXY`, `ALL_PROXY`, `NO_PROXY`, `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS` and the like), from the daemon's environment, so those seats' provider traffic follows its proxy settings. ([#4636](https://github.com/mvschwarz/openrig/pull/4636))
- **`keep_alive`:** a seat you `/exit` on purpose is relaunched like one that crashed. `keep_alive` is opt-in. ([#4613](https://github.com/mvschwarz/openrig/pull/4613))
- **Codex launches:** when a config file Codex loads names the conversation plugin, a managed launch turns that plugin off for the launch with a `-c` option; nothing is written to `config.toml`. A fresh launch no longer repeats a managed block already in `AGENTS.md`, and OpenRig warns when that file exceeds Codex's `project_doc_max_bytes`. ([#4627](https://github.com/mvschwarz/openrig/pull/4627), [#4635](https://github.com/mvschwarz/openrig/pull/4635), [#4277](https://github.com/mvschwarz/openrig/pull/4277))
- **Claude Code launches:** a changed `managed_blocks.claude-code` in the rig spec applies to every fresh launch, while a resume keeps its file. A Claude Code seat started for an account move gets narrow allow rules for its own move steps; Claude Code's deny and ask rules still win. ([#4595](https://github.com/mvschwarz/openrig/pull/4595), [#4744](https://github.com/mvschwarz/openrig/pull/4744))
- **Compaction restores:** each Claude Code restore claims its packet, and the restore request names a `rig compaction-packets release` command. Removing older packets stays opt-in, with `rig compaction-packets apply --limit <n>`; see Known issues for how it relates to `preview`. ([#4349](https://github.com/mvschwarz/openrig/pull/4349))
- **A Claude Code seat on its default login:** on macOS and Linux, a Claude Code seat with a Manual or Auto permission mode, and no account home, token or API key of its own, now keeps a `CLAUDE_CODE_OAUTH_TOKEN` exported in its terminal, so it uses that token rather than a login stored in Claude Code. ([#4807](https://github.com/mvschwarz/openrig/pull/4807))
- **Snapshots:** the newest 10 launch, handover and runtime- or provider-switch snapshots of each kind are kept per rig, plus the newest one a restore can use. Older ones are deleted at the next capture of that kind, never at the upgrade. ([#4509](https://github.com/mvschwarz/openrig/pull/4509))
- **Smaller changes:**
  - `rig queue create` prints a short request id on stderr, with the full recovery text only when the outcome is unknown ([#4553](https://github.com/mvschwarz/openrig/pull/4553), [#4570](https://github.com/mvschwarz/openrig/pull/4570));
  - `rig queue block --on ""` parks with a warning that nothing can lift that blocker ([#4548](https://github.com/mvschwarz/openrig/pull/4548));
  - an unchanged context reading no longer advances its update time, and a seat's identity time in node inventory can lag up to 5 minutes ([#4404](https://github.com/mvschwarz/openrig/pull/4404));
  - the daemon checks `config.json` every second for poll-interval changes ([#4733](https://github.com/mvschwarz/openrig/pull/4733));
  - watchdog jobs that remind agents about waiting tasks are retired at startup for archived or deleted rigs, with their history kept ([#4660](https://github.com/mvschwarz/openrig/pull/4660));
  - a removed seat's unchanged skill storage is deleted, and edited files are kept ([#4716](https://github.com/mvschwarz/openrig/pull/4716));
  - a restore of a forked Claude Code conversation that Claude can't reopen now stops, rolls back the blank session and says so, instead of starting a fresh conversation ([#4312](https://github.com/mvschwarz/openrig/pull/4312));
  - a Codex seat resumed outside a pod now runs on the seat's own account home, and the provider keys it would have inherited are removed ([#3703](https://github.com/mvschwarz/openrig/pull/3703));
  - `~/` and `$OPENRIG_HOME/` in `message_file_path` are now expanded ([#4441](https://github.com/mvschwarz/openrig/pull/4441)).

### Known issues

- **An expired sign-in pass:** behind the optional sign-in door, a pass that expires on its own misleads `rig start`'s kernel wait and `rig status`, gives an unhelpful error from `rig stream watch`, and crashes `rig chatroom watch`. Renewing the pass in the usual way restores access without restarting OpenRig. The door is off by default.
- **An account move:** during the few seconds of an account move, a new session's own permission prompt waits and the move reports a timeout; it doesn't appear under Needs you, OpenRig's list of what's waiting on you, yet.
- **Codex hook trust:** 0.7.32 trusts each OpenRig activity hook under one spelling of the Codex config file's path: its resolved path, or the plain path when it can't be resolved. An off choice you made under another spelling is carried there, a choice already there wins, and if two spellings disagree the hook stays off.
  - If your Codex config file or folder is reached through a link and your Codex version spells the path another way, Codex may ask you to review OpenRig's hooks again. On native Windows (experimental) the spelling isn't checked yet, with the same worst case. Nothing is trusted that shouldn't be.
  - On such a linked Codex home, hook choices that 0.7.30 or 0.7.31 left at an old position can make Codex ask about one of your own hooks again, or keep one of OpenRig's activity hooks off. Make the choice again in Codex.
  - Turning off individual OpenRig activity hooks (`enabled = false`) doesn't stop OpenRig from trusting its team plugin's own hooks when it installs, upgrades or starts that plugin. To stop that, run `rig config set runtime.codex.hooks_enabled false`; it doesn't remove trust already given.
- **Machines that dial in (experimental):** `rig host dial-home`, and a home started with `OPENRIG_REVERSE_CHANNEL=1` to accept it, are off by default. Working across a linked machine end to end is still being tested, so don't rely on it yet.
- **Typing off over a dial-home link:** for a machine linked with `rig host dial-home`, a message your home relays to one of that machine's seats listed under `typing_off` can still be typed into that seat.
- **Which Claude Code a seat runs:** some launches of a Claude seat find `claude` on the PATH OpenRig itself was started with, and others on the seat's own shell PATH. If the two find different installs, the next launch after you set or clear a seat's permission mode, or after you move a seat back from another account, can start it on a different Claude Code version. We saw this on Linux after choosing a permission mode; the move back takes the same route but wasn't observed on its own. Other platforms weren't tested.
- **Slower views:** In release testing, some mission and slice views were slower than in 0.7.31. A small-mission read took about 23 ms longer, and a large slice listing took about 0.41 s longer. We have not established the cause.
- **Repeated checks of unclaimed work:** With default settings, unclaimed tasks for seats that have exited or been detached may be checked again every five minutes without alerting anyone if the sender is also unreachable. Starting the operator does not resolve this: the check reads two receiving-agent settings that are empty by default, rather than finding the running operator. On our large test database, with no person registered in OpenRig, status and fleet-summary requests were slower than in 0.7.31, and these repeated checks are the likely cause. We have not measured the impact on a normal installation.
- **Removing older compaction packets:** `rig compaction-packets preview --limit <n>` prints counts per seat; add `--json` to list which packets. `rig compaction-packets apply --limit <n>` counts again with its own limit and checks each packet before removing it, so it isn't tied to an earlier preview: if packets change between the two commands, it can remove a different set. The capability map in this package describes the two commands less exactly.
- **A daemon that stops answering:** a report of a Linux daemon that stops answering `/healthz` about ten minutes after each start, on a host where `lsof` is slow, is still open, and the cause isn't known. If you see it, add what you see to [#4489](https://github.com/mvschwarz/openrig/issues/4489).
- **Carried from 0.7.31 and 0.7.30:** the limits on waiting for work with `rig queue wait` and `rig_join`, the conversation plugin's "Turn on the plugin" menu in a Claude Code project, relaunching into the right conversation in 0.7.30's cases (0.7.31's case, a Claude Code seat stopped after `/clear` before a snapshot saved its new conversation, is fixed in the case we tested, [#4587](https://github.com/mvschwarz/openrig/pull/4587)), and context pressure on Claude Code 2.1.336 and later still apply. See the [0.7.31 release notes](https://github.com/mvschwarz/openrig/releases/tag/v0.7.31). The 0.7.31 issues about "Hooks need review" on Codex seats and the `rigs` skill's Exa and Context7 entries are fixed above.

### For the agent doing the upgrade

Run the upgrade in the environment that owns the daemon, keeping the same `OPENRIG_HOME` (legacy `RIGGED_HOME`) if it's set. If the daemon was started with `--db`, or with `OPENRIG_DB` (legacy `RIGGED_DB`) set differently from this shell, replace the `DB=` line below with that database path. Then pass the same `--db "$DB"` to every `rig daemon start`, including recovery: `rig config get db.path` reads this shell's configuration, not the running daemon's.

If systemd or launchd runs the daemon, skip this block and use the manager steps below it.

```sh
DB="$(rig config get db.path)" &&
STOP="$(rig daemon stop)" && printf '%s\n' "$STOP" &&
{ printf '%s\n' "$STOP" | grep -qx 'Daemon stopped' || { echo "The stop wasn't confirmed clean; see below before continuing." >&2; false; }; } &&
BACKUP="$DB.before-0.7.32-$(date -u +%Y%m%dT%H%M%SZ)" &&
{ [ ! -e "$BACKUP" ] || { echo "$BACKUP already exists; keep it and run again." >&2; false; }; } &&
cp "$DB" "$BACKUP" &&
{ [ ! -e "$DB-wal" ] || cp "$DB-wal" "$BACKUP-wal"; } &&
npm install -g @openrig/cli@0.7.32 &&
rig daemon start --db "$DB"
```

A failure stops the commands after it, so fix it before continuing. Back up and install only after `rig daemon stop` prints `Daemon stopped`. If it reports no recorded target or doesn't confirm the stop, make sure the daemon is running on its original home and database, then run the whole block again. `daemon-shutdown.json`, `daemon.log` and `rig context get help` explain an unconfirmed stop.

If systemd or launchd runs the daemon, stop and start it through that manager instead, so a `Restart=always` or `KeepAlive` setting doesn't start the old daemon again, and don't run `rig daemon start` beside it.

1. First check that stopping the unit keeps the seats running: systemd `KillMode=process`, or launchd `AbandonProcessGroup` set to true. Without that, stopping it ends every seat.
2. Stop the unit and confirm its daemon has exited, then back up the database it opens and its `-wal` file if there is one. Check the unit's start command, service account, working directory and environment, not your interactive shell. For `rig daemon start`, use its `--db` path if supplied; otherwise use the path reported by `rig config get db.path` under those same settings. If the unit starts the daemon directly, use its non-empty `OPENRIG_DB`, then legacy `RIGGED_DB`; if neither names a path, use `openrig.sqlite` in that daemon's OpenRig home. Resolve any relative path from the unit's working directory.
3. Run `npm install -g @openrig/cli@0.7.32`, and start the unit again.

A daemon from 0.7.26 or earlier that a manager runs doesn't record itself, so `rig daemon stop` may refuse with `Daemon state is missing`. The `openrig-upgrade` skill walks these steps. The bundled `openrig` plugin is 0.7.32, and `openrig-core` is 0.1.49.

### Credits

Thanks to Artem Yakimenko (Temikus), billbenetti, Dery Ferdika (DeryFerd), Duc (vanducng), Edward Bowie (Kayhusk), Evgeny Zotov (EZotoff), Hyein Cho (hyein-cbio), James B. Shields (Aummadour), JUSHUANGHUI LI (oodadoudou), Kevin (kevinb361), Leon.C (zichen0116), Mahmoud ElNeMeR (ElNeMeR70), Mike Schwarz, NIKHIL (Nikhi00718), Paul Eipper (lkraider), PohpeDJH, Roberto Campos (cavalcanticampos), Sajjad Pakdamansavoji (SajjadPSavoji), Samuel Smith (sn1thy), Shravan Sumanthanan (shravansumanthanan), syn (synscott), TlME, tomioe, ziadeh and 弹铁蛋 (NieZhuZhu).


## [0.7.31]

OpenRig 0.7.31 makes it easier to follow work across a team of coding agents. Chats sharing a local MCP connection can now keep their requests and replies separate, and a new command waits for tasks and returns when work is available. You can also ask for a short recap when starting a Claude Code or Codex seat fresh. The queue, the CLI and the TUI get a round of fixes, many of them from people using OpenRig. Before you upgrade, note the three database migrations, and that seats you add to a rig with an assigned Claude account now start on that account.

### Before you upgrade

Upgrading stops the daemon, backs up its database, installs the patch and starts the daemon again. The daemon's own stop command leaves your agents running. If systemd or launchd manages it, first check the settings below that keep the manager from stopping the seats too. Don't use `rig down` for the upgrade. The exact commands are under "For the agent doing the upgrade" below.

The first start applies three database migrations. One records whether an erased queue id belonged to a task or a staged item, and two record how each of a seat's conversations began and when it ended. Going back to 0.7.30 on a migrated database isn't established, so keep the backup. ([#4435](https://github.com/mvschwarz/openrig/pull/4435), [#4487](https://github.com/mvschwarz/openrig/pull/4487))

If a rig has a Claude account assigned with `rig provider assign`, seats you add with `rig add`, `rig expand` or `rig grow` now start on that account, and use it, instead of the default login. A member with its own `claude_token` or an absolute `CLAUDE_CONFIG_DIR` keeps it. ([#4524](https://github.com/mvschwarz/openrig/pull/4524))

### What gets better

**Waiting for work and keeping chats separate.** `rig queue wait` waits for new tasks addressed to its seat, prints them and exits, without claiming them. It can return the same task again if it changes while still pending, even when you pass the previous cursor. When you create a task, OpenRig tells you if its seat is listening, or if nothing can hear it now. Several chats sharing a local MCP connection can each use a separate seat when `OPENRIG_SEATS` names those seats. Each chat selects its seat with `rig_join` and passes the returned handle on its calls. OpenRig's setup guidance now tells your coding agent to offer the optional openrig conversation plugin at a point where you can weigh it, and in Codex before the team's seats start. Codex agents did not consistently make this offer in our setup tests, even after reading the guidance. ([#4507](https://github.com/mvschwarz/openrig/pull/4507), [#4505](https://github.com/mvschwarz/openrig/pull/4505), [#4526](https://github.com/mvschwarz/openrig/pull/4526))

**Continuing a seat's work.** `rig seat launch <seat> --fresh --recap --reason "start over with a recap"` requests a new conversation with a short recap of the seat's earlier saved conversation: its last few exchanges and where its full record is. Add `--stop` if the managed seat is still running. This is a new conversation, not a resume. A program connected to the daemon can list a seat's earlier conversations and read their records. When OpenRig can't prove which process runs in a seat, it now records "unconfirmed" instead of "mismatch", so a running seat no longer looks stopped. Two launch refusal messages have updated guidance. Before a rig's first usable snapshot, OpenRig suggests `rig snapshot <rig>` followed by `rig launch <rig> <seat>`. For a Claude Code seat stopped before it ever became ready, that second command still fails; follow the resulting fresh-start command if the seat was never used. When a session is no longer running and has no recorded conversation id, the hint advises a fresh start rather than waiting for an id. ([#4487](https://github.com/mvschwarz/openrig/pull/4487), [#4517](https://github.com/mvschwarz/openrig/pull/4517), [#4473](https://github.com/mvschwarz/openrig/pull/4473), [#4527](https://github.com/mvschwarz/openrig/pull/4527))

**Stalled work and the queue.** On a large backlog, the stuck-work sweep does its per-task work for at most 200 tasks a pass, oldest first, and reaches the rest in later passes; `queue.stuck_sweep_max_rows_per_pass` changes the cap. A note summary survives when a task's holder resumes it by claiming it, the context watches that follow a seat's transcript keep watching while that file doesn't exist yet, and a staged item stays visible when a task with the same id is erased from 0.7.31 on. For hosts that pull their tasks, pull receivers are listed on their own and a pull resumes only with the same sender. ([#4111](https://github.com/mvschwarz/openrig/pull/4111), [#4508](https://github.com/mvschwarz/openrig/pull/4508), [#4496](https://github.com/mvschwarz/openrig/pull/4496), [#4435](https://github.com/mvschwarz/openrig/pull/4435), [#4481](https://github.com/mvschwarz/openrig/pull/4481))

**Agents' own text.** Prepared text can now come from a file or stdin in `rig send` and `rig broadcast` (`--text-file`), `rig stream emit` (`--body-file`), and these `rig queue` subcommands: `relay-answer` (`--text-file`), `block`, `handoff` and `handoff-and-complete` (`--note-file`), and `unclaim` and `fallback` (`--reason-file`). These file options accept `-` to read stdin. Backticks, `$(...)` and quotes in text read this way stay text. OpenRig's refocus reminder no longer asks the agent to recite its checklist, and after a Codex seat compacts, it points the agent at its project's post-compaction context. For Codex seats, a skill file that can't be read or parsed is named, with the reason. ([#4522](https://github.com/mvschwarz/openrig/pull/4522), [#4531](https://github.com/mvschwarz/openrig/pull/4531), [#4323](https://github.com/mvschwarz/openrig/pull/4323), [#4475](https://github.com/mvschwarz/openrig/pull/4475))

**Machines.** A machine whose daemon sits behind a gateway that needs its own request headers can be reached with `rig host add --headers-file`. ([#4494](https://github.com/mvschwarz/openrig/pull/4494))

**Also,** smaller fixes across the TUI, the queue, `rig chatroom wait`, `rig stream watch`, model and transcript records, and faster workflow validation, and the reference docs now describe 0.7.30's behaviour. Every pull request in this release is listed in the [comparison with 0.7.30](https://github.com/mvschwarz/openrig/compare/v0.7.30...v0.7.31).

### Behaviour that changed

- **Recap on request:** `--fresh --recap` can add text from an available earlier conversation record to a new Claude Code or Codex session. Plain `--fresh` does not add a recap. Seats in execution environments, such as OpenShell, or outside tmux get none. ([#4487](https://github.com/mvschwarz/openrig/pull/4487))
- **Reading your own queue counts as listening:** a seat that read its own queue in the last 2 minutes, even with `rig queue list`, gets no "couldn't wake" finding from the stuck-work sweep; its tasks stay in the sweep's unclaimed check. `rig queue create` prints a `Reachability:` line on stderr when the seat is listening or nothing can reach it, and `rig queue show` on a pending task adds `reachability`. ([#4507](https://github.com/mvschwarz/openrig/pull/4507))
- **A new wait route and MCP tool:** `GET /api/queue/wait` lets a caller name any seat and returns task summaries, never bodies, with the same access as the daemon's other queue reads. `rig_queue_wait` is offered to local MCP clients and to token grants without `--allow`; a grant that lists its tools keeps exactly those. ([#4507](https://github.com/mvschwarz/openrig/pull/4507))
- **Codex plugin install:** the Codex process gets the daemon's environment without OpenRig's credential variables, `OPENRIG_RUN_GRANT_*` and the `bearer_env` names in `hosts.yaml`. ([#4536](https://github.com/mvschwarz/openrig/pull/4536))
- **Pulled tasks:** a saved pull position without a sender id is dropped, so each pulling host's next pull starts once from the first page. ([#4481](https://github.com/mvschwarz/openrig/pull/4481))
- **Paired machines:** removing a machine through the daemon (`POST /api/hosts/remove`) also deletes the token file pairing wrote for it, HTTP machines included, while that file still holds what pairing wrote. Pairing through the daemon now writes a marker beside that file; machines paired before 0.7.31 have none, so their token files stay, and `rig host remove` still removes only the registry entry. ([#4498](https://github.com/mvschwarz/openrig/pull/4498))
- **Claude Code context samples** are filed under the seat's name. After the upgrade, the daemon refreshes the collector a seat's status line runs the first time it checks that seat's context. The seat's old file then stops updating, and `rig ps --nodes` reads the new one once the status line runs again. OpenRig keeps a custom status-line command and does not add its collector; that command may already collect OpenRig samples itself. ([#4528](https://github.com/mvschwarz/openrig/pull/4528))
- **Smaller changes:** a Codex seat's launch, restore or runtime switch warns `seat_skill_not_indexed` once per skill file OpenRig can't read or parse ([#4475](https://github.com/mvschwarz/openrig/pull/4475)); transcript freshness can read older than in 0.7.30, and more truthfully ([#4544](https://github.com/mvschwarz/openrig/pull/4544)); a `rig send` to a seat on another machine now runs `rig send [options] -- <seat> <message>` there ([#4522](https://github.com/mvschwarz/openrig/pull/4522)).
- **Plugin text:** the bundled `openrig-core` plugin is 0.1.48, so an upgrade installs its new refocus reminder and skill text. In a Codex home where a Codex seat is running, that install waits until no Codex seat runs there. The daemon refreshes the `rigs` skill when it starts, if OpenRig installed it. ([#4323](https://github.com/mvschwarz/openrig/pull/4323), [#4522](https://github.com/mvschwarz/openrig/pull/4522), [#4531](https://github.com/mvschwarz/openrig/pull/4531), [#4505](https://github.com/mvschwarz/openrig/pull/4505), [#4526](https://github.com/mvschwarz/openrig/pull/4526))

### Known issues

- **Waiting for work:** An MCP wait can't wake an idle chat by itself: the app must keep calling it or support a background command that wakes the conversation. Automatic pickup through Claude Code background tasks and the Code tab of Claude Desktop has not been independently checked on this release. A seat handle from `rig_join` doesn't expire, and two chats with the same configuration can use each other's handles, so give conversations that must stay apart separate grants. After a grant is narrowed to one seat, a conversation still passing an old handle acts as that seat without saying so. On macOS, some `rig mcp serve` processes stayed running after Claude Desktop quit, and the cause isn't known. Claude Desktop asks before quitting while a background `rig queue wait` runs; `--timeout` ends a wait nobody needs.
- **Codex hook trust:** 0.7.31 keeps 0.7.30's single Codex trust entry per OpenRig activity hook, keyed by the config file's resolved path, or its plain path when it can't be resolved.
  - With the Codex home and folder layout unchanged, upgrading adds no trust entries for other spellings of that path. Other parts of the upgrade can still write to Codex's config.
  - A hook you turned off under another spelling of its path stays in your file, but OpenRig doesn't use it and doesn't move it with the hooks, and Codex may ask you to review the hooks again.
  - If your Codex config file is reached through a link and your Codex version spells its path another way, Codex may ask you to review OpenRig's hooks again.
  - Turning off individual OpenRig activity hooks in a Codex home (`enabled = false`) doesn't stop OpenRig from trusting its team plugin's own hooks when it installs, upgrades or starts that plugin. To keep OpenRig from adding that trust, run `rig config set runtime.codex.hooks_enabled false`; that doesn't remove trust already given.
- **Conversation plugin on OpenRig Codex seats:** if the optional conversation plugin (`openrig@openrig-app`) is installed in the Codex configuration folder (Codex home) used by your OpenRig seats, a Codex seat that starts afterwards can stop at "Hooks need review" before it starts work. This includes OpenRig's operator, not just your team's seats. This prompt is for the conversation plugin's two hooks, not the team plugin (`openrig-core@openrig`). Open each affected seat's terminal to make your choice. In our two-seat test, choosing "Continue without trusting" let both seats work without those hooks. The Codex conversation where you first asked the team to work has its own hook-review choice.
- **Conversation plugin in a Claude Code project:** in one setup test on Claude Code 2.1.337, installing `openrig@openrig-app` with local scope while two OpenRig team seats were running in the same project folder stopped both at Claude Code's "Turn on the plugin" menu. OpenRig did not automatically relay these menus as questions. If this happens, open each affected seat's terminal and choose there. Choosing "Turn it on" also enables the conversation plugin inside that team seat; "Not now" was not tested.
- **Keeping Exa and Context7 off in Codex:** the `rigs` skill says Codex's own setting for this is an entry with `enabled = false`, but doesn't show the whole entry. If your agent writes only `enabled = false` under `[mcp_servers.exa]` or `[mcp_servers.context7]`, the entry has no `url` or `command`, and Codex then rejects its whole configuration ("invalid transport"), even for `codex logout`. Keep the server's `url` beside `enabled = false`: `https://mcp.exa.ai/mcp` for Exa and `https://mcp.context7.com/mcp` for Context7. That follows how Codex reads its configuration; it hasn't been tested with Codex on this release. If Codex 0.174 already rejects the file, it cannot take a turn to repair it. Use a text editor outside Codex to edit the `config.toml` named in the error (normally `~/.codex/config.toml`). Add each URL above while keeping `enabled = false`, or undo the change by removing only the newly added incomplete Exa or Context7 blocks, including their headers. Keep all other settings. Neither recovery path has been tested on this release. The `rigs` skill's wording is unchanged from 0.7.30.
- **A daemon that stops answering:** a report of a Linux daemon that stops answering `/healthz` about ten minutes after each start, on a host where `lsof` is slow, is still open. Its diagnostics have been looked at and the cause isn't known, and this release doesn't claim to fix it. If you see it, add what you see to [#4489](https://github.com/mvschwarz/openrig/issues/4489).
- **Machines that dial in (experimental):** a daemon started with `OPENRIG_REVERSE_CHANNEL=1` can accept a machine that dials in to it. It's off by default, and nothing in this release dials in yet.
- **Relaunching into the right conversation:** 0.7.30's cases still apply, including this one, added to the 0.7.30 notes after its release:
  - After `/clear` in a Claude Code seat in a pod, if the seat stops before an automatic snapshot saves its new conversation, `rig launch <rig> <seat>` can resume the older conversation without warning. A newer manual snapshot made with `rig snapshot` does not override an older automatic one on a plain launch. To use a manual snapshot that recorded the new conversation, name it with `rig launch <rig> <seat> --snapshot-id <id>`. `rig down` attempts an automatic snapshot before stopping the rig, but still stops it if the snapshot fails.
- **Carried from 0.7.30:** the other known issues listed for 0.7.30 still apply, such as relaunching into the right conversation (above) and context pressure on Claude Code 2.1.336 and later. This release updates the guidance on when your agent should offer the openrig plugin; if the plugin isn't active, your agent still needs to check for the team's replies. See the [0.7.30 release notes](https://github.com/mvschwarz/openrig/releases/tag/v0.7.30).

### For the agent doing the upgrade

Run the upgrade in the environment that owns the daemon, keeping the same `OPENRIG_HOME` (legacy `RIGGED_HOME`) if it's set. If the daemon was started with `--db`, or with `OPENRIG_DB` (legacy `RIGGED_DB`) set differently from this shell, replace the `DB=` line below with that database path. Then pass the same `--db "$DB"` to every `rig daemon start`, including recovery: `rig config get db.path` reads this shell's configuration, not the running daemon's.

```sh
DB="$(rig config get db.path)" &&
STOP="$(rig daemon stop)" && printf '%s\n' "$STOP" &&
{ printf '%s\n' "$STOP" | grep -qx 'Daemon stopped' || { echo "The stop wasn't confirmed clean; see below before continuing." >&2; false; }; } &&
BACKUP="$DB.before-0.7.31-$(date -u +%Y%m%dT%H%M%SZ)" &&
{ [ ! -e "$BACKUP" ] || { echo "$BACKUP already exists; keep it and run again." >&2; false; }; } &&
cp "$DB" "$BACKUP" &&
{ [ ! -e "$DB-wal" ] || cp "$DB-wal" "$BACKUP-wal"; } &&
npm install -g @openrig/cli@0.7.31 &&
rig daemon start --db "$DB"
```

A failure stops the commands after it, so fix it before continuing. Back up and install only after `rig daemon stop` prints `Daemon stopped`. If it reports no recorded target or doesn't confirm the stop, make sure the daemon is running on its original home and database, then run the whole block again. `daemon-shutdown.json`, `daemon.log` and `rig context get help` explain an unconfirmed stop.

If systemd or launchd runs the daemon, stop and start it through that manager instead, so a `Restart=always` or `KeepAlive` setting doesn't start the old daemon again, and don't run `rig daemon start` beside it.
1. First check that stopping the unit keeps the seats running: systemd `KillMode=process`, or launchd `AbandonProcessGroup` set to true. Without that, stopping it ends every seat.
2. Stop the unit and confirm its daemon has exited, then back up the database it opens and its `-wal` file if there is one. Check the unit's start command, service account, working directory and environment, not your interactive shell. For `rig daemon start`, use its `--db` path if supplied; otherwise use the path reported by `rig config get db.path` under those same settings. If the unit starts the daemon directly, use its non-empty `OPENRIG_DB`, then legacy `RIGGED_DB`; if neither names a path, use `openrig.sqlite` in that daemon's OpenRig home. Resolve any relative path from the unit's working directory.
3. Run `npm install -g @openrig/cli@0.7.31`, and start the unit again.

A daemon from 0.7.26 or earlier that a manager runs doesn't record itself, so `rig daemon stop` may refuse with `Daemon state is missing`. The `openrig-upgrade` skill walks these steps. The bundled `openrig` plugin is 0.7.31, and `openrig-core` is 0.1.48.

### Credits

Thanks to Dery Ferdika (DeryFerd), Devulapalli Naga Sri Vaishnavi (Vaishnavi220506), Edward Bowie (Kayhusk), Hyein Cho (hyein-cbio), James B. Shields (Aummadour), JUSHUANGHUI LI (oodadoudou), Leon.C (zichen0116), Mike Schwarz, PohpeDJH, Roberto Campos (cavalcanticampos), Samuel Smith (sn1thy) and Shravan Sumanthanan (shravansumanthanan). Thanks also to Adam (adam-nectar), billbenetti and Thomas Mustard (tjmustard), whose reports led to changes here.

## [0.7.30]

OpenRig 0.7.30 is a patch for people who run a team of coding agents. `rig launch <rig> <seat>` for one seat in a pod now follows the conversation the seat is in now. A fresh launch and a handover also take a restore snapshot, so when that snapshot is taken, a seat in a pod stopped and launched again soon after comes back in its latest conversation; a whole-rig restore or a launch with `--snapshot-id` can still resume the older one (see Known issues). Stopping the daemon with a terminal view open now finishes cleanly, and a daemon start interrupted before a reboot no longer blocks the next one. You can also enroll one OpenRig in several of an account's networks, and a program connected to this daemon can reach a seat's terminal on a paired machine. Known issues says what can still fall short. Behaviour that changed and Known issues matter most to an agent on an install that was just upgraded to 0.7.30.

### Before you upgrade

Upgrading stops the daemon, backs up its database, installs the patch and starts the daemon again. The daemon's own stop command leaves your agents running. If systemd or launchd manages it, first check the settings below that keep the manager from stopping the seats too. Don't use `rig down` for the upgrade. The exact commands are under "For the agent doing the upgrade" below. The first start applies two database migrations: one adds a column for Claude Code's own compaction figure, and one lets an OpenRig hold enrollments in several networks. Going back to 0.7.29 on a migrated database isn't established, so keep the backup. Once this OpenRig has had a second enrollment, even one since removed, a 0.7.29 daemon treats every enrollment as active and refuses `rig network connect` by name (`installation_ambiguous`); connecting with `--hub` still works. ([#4395](https://github.com/mvschwarz/openrig/pull/4395))

OpenRig now sends this machine's name to an account site when it enrolls, and shows it in Slack sender lines. The name is `host.name` if you've set it, otherwise the machine's hostname, or failing that the one rig it runs. If you'd rather not share the hostname, set `host.name` first. ([#4462](https://github.com/mvschwarz/openrig/pull/4462))

### What gets better

**Relaunching into the right conversation.** A fresh launch and a handover now each take a restore snapshot, so when that snapshot is taken, a seat in a pod stopped and launched again before the next periodic snapshot comes back in its latest conversation. A snapshot taken before Codex reported the new conversation's id still resumes that conversation. For a seat in a pod, an explicit `rig launch <rig> <seat>` now resumes the seat's current conversation even when the snapshot it uses names an older one. Its result says which conversation it followed, and warns when the snapshot was older. If the current conversation has no recorded id, the launch stops for a decision, as before, instead of resuming the older one. ([#4467](https://github.com/mvschwarz/openrig/pull/4467), [#4484](https://github.com/mvschwarz/openrig/pull/4484))

**Questions to people.** A question to a person who is registered with no Slack or other connection waits for them where they're asked, and no "couldn't be woken" card about it reaches them an hour later. When an agent relays a person's answer to a pairing request that another agent receives, the receiving agent now makes the decision with `rig host approve` or `rig host deny`, instead of the request being refused. A reply line from another machine that names a command this machine has no route for is replaced with one that says so and names the setup that adds the route. ([#4476](https://github.com/mvschwarz/openrig/pull/4476), [#4485](https://github.com/mvschwarz/openrig/pull/4485), [#4469](https://github.com/mvschwarz/openrig/pull/4469))

**Machines and networks.**
- One OpenRig can be enrolled in several of an account's networks. Each network's code adds its own enrollment, and removing one leaves the others working. With more than one, `rig network connect --network <network>` picks the network; without it, a seat goes back through the network it last connected through, or is shown the choices. Enrollment choices print in a stable order. ([#4395](https://github.com/mvschwarz/openrig/pull/4395), [#4461](https://github.com/mvschwarz/openrig/pull/4461))
- Each machine paired over HTTP reports its own name in `GET /api/hosts`, and Slack sender lines use it. An enroll sends this machine's name to the account site, which can show it. A machine paired over SSH has no name. ([#4462](https://github.com/mvschwarz/openrig/pull/4462))
- A program connected to this daemon can open, watch and type into a seat's terminal on a machine it's paired with over HTTP, through the daemon (`/api/terminal/<session>?host=<id>`). OpenRig's TUI and `rig terminal` don't open these yet. ([#4437](https://github.com/mvschwarz/openrig/pull/4437))
- `rig ps --resources` reports CPU, memory and free space on the disks OpenRig uses. A paired machine's figures are read through the daemon's route, `GET /api/ps/resources?host=<id>`. ([#4433](https://github.com/mvschwarz/openrig/pull/4433))
- `rig daemon status` shows the addresses the daemon listens on and whether bearer checks are configured, and warns when a listener outside loopback and the tailnet has no operator or terminal bearer check. Loopback and tailnet listeners, including any address in 100.64.0.0/10 whether or not Tailscale assigned it, get no such warning. `rig doctor` and `rig daemon status` also warn when a listener is on a public address, and give the fix. ([#4455](https://github.com/mvschwarz/openrig/pull/4455), [#4486](https://github.com/mvschwarz/openrig/pull/4486))
- `/healthz` describes the event loop over the last ten minutes, so a stall that has already ended still shows. ([#4468](https://github.com/mvschwarz/openrig/pull/4468))

**Claude Code.** From Claude Code 2.1.336, the context figure is a share of the model's full window again, with Claude's own compaction figure beside it, for example `18% / 69% compaction (Claude)`. `rig compact-plan` shows how much room the managed compaction threshold leaves before Claude compacts on its own, and the reference says where to set it: on a 200K window, the default 80% leaves about 7,000 tokens, too little for OpenRig's preparation turn. A managed launch that keeps your custom status line now says why OpenRig's context collector wasn't added. `rig seat set-runtime --dry-run` checks that the installed Claude Code offers the selected permission mode. ([#4446](https://github.com/mvschwarz/openrig/pull/4446), [#4471](https://github.com/mvschwarz/openrig/pull/4471), [#4470](https://github.com/mvschwarz/openrig/pull/4470), [#4463](https://github.com/mvschwarz/openrig/pull/4463), [#4436](https://github.com/mvschwarz/openrig/pull/4436))

After `rig provider switch` on a stopped Claude Code seat, the launch it prints brings back the conversation it names. For a seat in a pod, that's now the conversation the seat was in, not an older one from its last snapshot. For a seat in no pod whose snapshot can resume its conversation, it prints a `--snapshot-id` launch naming that snapshot; when only the periodic carry holds the conversation, it now saves the new login for the seat's next Claude start and prints no launch, instead of one that was refused. ([#4520](https://github.com/mvschwarz/openrig/pull/4520))

**Codex.** OpenRig's activity hooks now stay in the file that holds your own Codex hooks, `config.toml` or `hooks.json`, and carry your disables and trust when they move. The profile check before a Codex seat launches fresh runs in the seat's working directory; a resume's check still runs in the daemon's directory when no Codex home is selected. When a resumed Codex seat is running but OpenRig couldn't prove it reopened the requested conversation, `rig ps --nodes` shows "conversation unverified" and `rig seat status` "Conversation: unverified since …". ([#4450](https://github.com/mvschwarz/openrig/pull/4450), [#4466](https://github.com/mvschwarz/openrig/pull/4466), [#4451](https://github.com/mvschwarz/openrig/pull/4451))

**Seats, the daemon and terminals.**
- `rig health` reports when a Claude Code or Codex seat runs a model or effort other than the one saved for it. ([#4430](https://github.com/mvschwarz/openrig/pull/4430))
- Stopping the daemon with a terminal view open closes those views and finishes its cleanup, instead of running out of time. ([#4464](https://github.com/mvschwarz/openrig/pull/4464))
- A daemon start interrupted before a reboot no longer blocks `rig daemon start` afterwards. ([#4457](https://github.com/mvschwarz/openrig/pull/4457))
- On Homebrew, the commands OpenRig writes for seats and hooks keep working after Node is upgraded. Seats already running keep the commands they were given until they're launched again. ([#4454](https://github.com/mvschwarz/openrig/pull/4454))
- A terminal viewer that's still connecting stays connected when the last other viewer leaves, and overlapping terminal previews share one capture. `rig terminal open --all` with Herdr waits up to 240 seconds, and says when it couldn't confirm the result, since a retry can open another workspace. ([#4440](https://github.com/mvschwarz/openrig/pull/4440), [#4447](https://github.com/mvschwarz/openrig/pull/4447), [#3482](https://github.com/mvschwarz/openrig/pull/3482))

**Also.** `-ojson` reports errors as JSON, as `-o json` does, and TUI completion no longer cuts an emoji or other character in half. When `rig host edit` ends pull delivery, it says how many tasks still wait and how to restore it, and a transfer export keeps a reply's link note. There's a new reference for requests through OpenRig's MCP tools, and the network connector, telemetry and queue-delivery docs, and 0.7.28's corrected docs and help text, are brought up to date. ([#4445](https://github.com/mvschwarz/openrig/pull/4445), [#4448](https://github.com/mvschwarz/openrig/pull/4448), [#4431](https://github.com/mvschwarz/openrig/pull/4431), [#4438](https://github.com/mvschwarz/openrig/pull/4438), [#3330](https://github.com/mvschwarz/openrig/pull/3330), [#4458](https://github.com/mvschwarz/openrig/pull/4458), [#3708](https://github.com/mvschwarz/openrig/pull/3708), [#4439](https://github.com/mvschwarz/openrig/pull/4439), [#4444](https://github.com/mvschwarz/openrig/pull/4444))

Every pull request in this release is listed in the [comparison with 0.7.29](https://github.com/mvschwarz/openrig/compare/v0.7.29...v0.7.30).

### Behaviour that changed

- **Context figures on Claude Code 2.1.336 and later:** the percentage OpenRig shows, the `contextUsage.percent` filter and the `context-usage-threshold` watchdog policy now use the full window, so when Claude's auto-compact window is smaller than the model's window, they read lower and fire later than in 0.7.29. Managed compaction and the warning and critical context states use Claude's own figure. ([#4446](https://github.com/mvschwarz/openrig/pull/4446))
- **More about this machine on the daemon's read routes:**
  - `/api/info` returns its name;
  - `/healthz` lists the addresses the daemon listens on;
  - `/api/ps/resources` adds CPU, memory and storage, including the paths it measures.

  `GET /api/hosts` now checks each machine paired over HTTP for its terminal and name, presenting the credential this daemon holds for that machine; the credential isn't returned to the caller. These routes answer without a bearer token, as the daemon's other read routes do, so keep the daemon on loopback or a private network. ([#4462](https://github.com/mvschwarz/openrig/pull/4462), [#4455](https://github.com/mvschwarz/openrig/pull/4455), [#4433](https://github.com/mvschwarz/openrig/pull/4433), [#4437](https://github.com/mvschwarz/openrig/pull/4437))
- **Paired terminals:** on a daemon with no terminal bearer configured, the default on loopback, any program that can reach it can open terminals on the machines it's paired with over HTTP, using the credential it holds for them. ([#4437](https://github.com/mvschwarz/openrig/pull/4437))
- **A second enrollment at the same account site** now uses the code and adds an enrollment, for a network this OpenRig isn't already enrolled in; 0.7.29 refused it. A code for a network it already has is refused and isn't spent. ([#4395](https://github.com/mvschwarz/openrig/pull/4395))
- **The OpenRig block in each seat's `CLAUDE.md` or `AGENTS.md`** is rewritten to the shorter version when OpenRig next writes that seat's startup files, unless it keeps the existing block, for example one you've edited; the launch then names it in its warnings. ([#3778](https://github.com/mvschwarz/openrig/pull/3778))
- **Codex hooks:** when the daemon starts with a Codex seat, or a Codex seat launches, OpenRig's activity hooks can move between `config.toml` and `hooks.json`. ([#4450](https://github.com/mvschwarz/openrig/pull/4450))
- **Homebrew:** Claude Code settings and OpenRig's activity endpoint file now name Node by its Homebrew `opt` link, `<prefix>/opt/<formula>/bin/node` (for example `opt/node@22/bin/node`), when that link points at the same Node. ([#4454](https://github.com/mvschwarz/openrig/pull/4454))
- **Checks that run on their own:**
  - the daemon compares each seat's running model and effort with its saved settings about once a minute, and a deliberate live model switch raises the finding until the saved value is updated ([#4430](https://github.com/mvschwarz/openrig/pull/4430));
  - `rig seat set-runtime --dry-run` runs `claude --help` to read the permission modes, and the real switch checks again before it launches ([#4436](https://github.com/mvschwarz/openrig/pull/4436)).
- **Daemon stop:** a stop whose terminal cleanup fails now reports `failed` instead of a clean stop. Later shutdown steps still run, but the clean mark isn't written, so the upgrade commands below stop before the backup. ([#4464](https://github.com/mvschwarz/openrig/pull/4464))
- **MCP tool titles:** `rig_queue_claim` is now titled "Claim a request" and `rig_queue_update` "Mark a request done". Their names and behaviour are unchanged. Text that said a request was "handed on" now says "handed off". ([#4483](https://github.com/mvschwarz/openrig/pull/4483))

### Known issues

- **Relaunching into the right conversation:** these changes cover a seat relaunched right after a fresh launch or a handover, and an explicit `rig launch` for one seat. We tested a relaunch after a fresh launch, and after an upgrade from 0.7.29, with Codex and Claude Code seats on Linux. A relaunch after a handover, and macOS, weren't tested.
  - `rig ps` still reads its own newest snapshot, so what it forecasts can differ from what a launch does.
  - `rig launch --plan` for one seat doesn't name a conversation.
  - A seat in no pod, such as a Claude Code session adopted with `rig bind`, isn't resumed by a plain `rig launch <rig> <seat>`; only `rig launch <rig> <seat> --snapshot-id <id>`, naming a snapshot that can resume that conversation, brings it back.
  - If a fresh launch's snapshot can't be taken, the fresh launch's result says so. Until the next snapshot, a whole-rig restore or a launch with `--snapshot-id` can still resume the replaced conversation; for a seat in a pod, `rig launch <rig> <seat>` follows the current one.
  - After `/clear` in a Claude Code seat in a pod, if the seat stops before an automatic snapshot saves its new conversation, `rig launch <rig> <seat>` can resume the older conversation without warning. A newer manual snapshot made with `rig snapshot` does not override an older automatic one on a plain launch. To use a manual snapshot that recorded the new conversation, name it with `rig launch <rig> <seat> --snapshot-id <id>`. `rig down` attempts an automatic snapshot before stopping the rig, but still stops it if the snapshot fails.

  After a relaunch, read the result's warning and the conversation it followed.
- **Codex hook trust:** 0.7.30 keeps 0.7.29's single Codex trust entry per OpenRig activity hook, keyed by the config file's resolved path, or its plain path when it can't be resolved.
  - With the Codex home and folder layout unchanged, upgrading adds no trust entries for other spellings of that path. Other parts of the upgrade, such as moving the hooks between `config.toml` and `hooks.json`, can still write to Codex's config.
  - A hook you turned off under another spelling of its path stays in your file, but OpenRig doesn't use it and doesn't move it with the hooks, and Codex may ask you to review the hooks again.
  - If your Codex config file is reached through a link and your Codex version spells its path another way, Codex may ask you to review OpenRig's hooks again.
  - Turning off individual OpenRig activity hooks in a Codex home (`enabled = false`) doesn't stop OpenRig from trusting its team plugin's own hooks when it installs, upgrades or starts that plugin. To keep OpenRig from adding that trust, run `rig config set runtime.codex.hooks_enabled false`; that doesn't remove trust already given.
- **A daemon that stops answering:** a report of a Linux daemon that stops answering `/healthz` about ten minutes after each start, on a host where `lsof` is slow, is open and its cause isn't known. This release doesn't claim to fix it. If you see it, add what you see to [#4489](https://github.com/mvschwarz/openrig/issues/4489).
- **Large-store performance:** in a generated test store with many stopped seats, saved snapshots and 2,357 malformed watchdog jobs, the rig summary took a few hundred milliseconds longer than in 0.7.29 when CPU was limited. With another slow request running, `rig ps` took about 150–230 milliseconds longer. Both versions repeatedly retried those invalid jobs. The size of these differences with valid watchdog jobs has not been measured.
- **Context pressure:** on Claude Code 2.1.336 and later with a smaller auto-compact window, the context-pressure health finding may not reach 95% before Claude compacts on its own.
- **Permission-mode preview:** if `rig seat set-runtime --dry-run` says it can't verify a Claude Code permission mode, the real switch still checks it before launching.
- **Carried from 0.7.29:** the other known issues listed for 0.7.29 still apply, such as when your agent offers the chat plugin, kept-down seats after a restore, sending to another machine and `rig seat set-launch-wrapper`. This release changes two of them: relaunching after a fresh launch (above), and hosts that pull their tasks, where `rig host edit` and a `rig queue create` that lost its answer now say what to check. See the [0.7.29 notes](https://github.com/mvschwarz/openrig/blob/v0.7.29/docs/reference/whats-new.md).

### For the agent doing the upgrade

Run the upgrade in the environment that owns the daemon, keeping the same `OPENRIG_HOME` (legacy `RIGGED_HOME`) if it's set. If the daemon was started with `--db`, or with `OPENRIG_DB` (legacy `RIGGED_DB`) set differently from this shell, replace the `DB=` line below with that database path. Then pass the same `--db "$DB"` to every `rig daemon start`, including recovery: `rig config get db.path` reads this shell's configuration, not the running daemon's.

```sh
DB="$(rig config get db.path)" &&
STOP="$(rig daemon stop)" && printf '%s\n' "$STOP" &&
{ printf '%s\n' "$STOP" | grep -qx 'Daemon stopped' || { echo "The stop wasn't confirmed clean; see below before continuing." >&2; false; }; } &&
BACKUP="$DB.before-0.7.30-$(date -u +%Y%m%dT%H%M%SZ)" &&
{ [ ! -e "$BACKUP" ] || { echo "$BACKUP already exists; keep it and run again." >&2; false; }; } &&
cp "$DB" "$BACKUP" &&
{ [ ! -e "$DB-wal" ] || cp "$DB-wal" "$BACKUP-wal"; } &&
npm install -g @openrig/cli@0.7.30 &&
rig daemon start --db "$DB"
```

A failure stops the commands after it, so fix it before continuing. Back up and install only after `rig daemon stop` prints `Daemon stopped`. If it reports no recorded target or doesn't confirm the stop, make sure the daemon is running on its original home and database, then run the whole block again. `daemon-shutdown.json`, `daemon.log` and `rig context get help` explain an unconfirmed stop.

If systemd or launchd runs the daemon, stop and start it through that manager instead, so a `Restart=always` or `KeepAlive` setting doesn't start the old daemon again, and don't run `rig daemon start` beside it.
1. First check that stopping the unit keeps the seats running: systemd `KillMode=process`, or launchd `AbandonProcessGroup` set to true. Without that, stopping it ends every seat.
2. Stop the unit and confirm its daemon has exited, then back up the database it opens and its `-wal` file if there is one. Check the unit's start command, service account, working directory and environment, not your interactive shell. For `rig daemon start`, use its `--db` path if supplied; otherwise use the path reported by `rig config get db.path` under those same settings. If the unit starts the daemon directly, use its non-empty `OPENRIG_DB`, then legacy `RIGGED_DB`; if neither names a path, use `openrig.sqlite` in that daemon's OpenRig home. Resolve any relative path from the unit's working directory.
3. Run `npm install -g @openrig/cli@0.7.30`, and start the unit again.

A daemon from 0.7.26 or earlier that a manager runs doesn't record itself, so `rig daemon stop` may refuse with `Daemon state is missing`. The `openrig-upgrade` skill walks these steps. The bundled `openrig` plugin is 0.7.30, and `openrig-core` is 0.1.47.

### Credits

Thanks to ANIRUDDHA ADAK (aniruddhaadak80), Claudius (cmgramse), Danny Keane, Devulapalli Naga Sri Vaishnavi, Hyein Cho (hyein-cbio), James B. Shields (Aummadour), Kevin (kevinb361), Leon.C (zichen0116), Mike Schwarz and Roberto Campos. Thanks also to Edward Bowie (Kayhusk), Thomas Mustard (tjmustard) and TlME, whose reports led to changes here.

## [0.7.29]

OpenRig 0.7.29 is a patch for people who run a team of coding agents. It keeps working on three things 0.7.28 left unfinished: a first useful result in the conversation you're working in, a daemon that answers while your team works, and stalled work reaching someone who can move it. In the change's own comparison, without a CPU limit, a busy daemon answered quick reads sooner while it archived old queue history. A parked task's timer can also be cleared without ending its wait, and a seat that should stay down after a restore says so, with its reason. None of the three is finished: Known issues says what can still fall short. Behaviour that changed and Known issues matter most to an agent on an install that was just upgraded to 0.7.29.

### Before you upgrade

Upgrading stops the daemon, backs up its database, installs the patch and starts the daemon again. Your agents keep running, so don't use `rig down` for it. The exact commands are under "For the agent doing the upgrade" below. The first start applies eight database migrations. They add tables, rebuild an existing table while preserving its rows, and mark every seat that has already had a session as started, so existing seats behave as before. Going back to 0.7.28 on a migrated database isn't established, so keep the backup. If you move a host's whole queue to another machine, upgrade the destination first: an archive that holds a live task and a record that a task with the same id was deleted now uses a format an older importer refuses. ([#4363](https://github.com/mvschwarz/openrig/pull/4363))

### What gets better

**A daemon that answers while your team works.** The queue's retention archive now works in short steps with a pause between them, so a daemon draining a large backlog of old queue history answers quick reads sooner. In the change's own comparison, on a daemon started over a large test history, the median health-check wait while archiving ran fell from about 35 ms to about 8 ms, and the median `rig ps` wait from about 155 ms to about 95 ms. Under a tight CPU limit there was no clear gain. Our test comparing 0.7.29 with 0.7.28 under load couldn't tell whether this release is faster or slower, because the background load differed between the runs. ([#4413](https://github.com/mvschwarz/openrig/pull/4413))

**Stalled work reaching someone who can move it.** `rig queue clear-timer <task>` clears a parked task's own wake timer while the task stays parked, so a task waiting days on an outside event stops waking its owner without losing its blocker or history. Work that comes from a connected OpenRig through `rig network` now keeps waiting on its first question when a second question to its requester is refused, and goes back as it was when a question is refused outright. It also tells the seat which id the requester knows it by, and closes with a note instead of reading "Not picked up yet". `rig network peers` shows why a peer is unavailable. In Slack, a question that comes back to you unanswered after a timer becomes a short reminder in the original thread (see Behaviour that changed). ([#4353](https://github.com/mvschwarz/openrig/pull/4353), [#4376](https://github.com/mvschwarz/openrig/pull/4376), [#4392](https://github.com/mvschwarz/openrig/pull/4392), [#4396](https://github.com/mvschwarz/openrig/pull/4396), [#4388](https://github.com/mvschwarz/openrig/pull/4388), [#4411](https://github.com/mvschwarz/openrig/pull/4411))

**A first useful result in the conversation you're working in.** The `rigs` skill now tells your agent to offer the openrig plugin, which brings your team's replies into the conversation you're working in, at one defined point (after your other setup questions, in a message of its own), and after you say yes, to keep the install within reach until it's done. Known issues says how that went in our tests. Setup and the skill name each change OpenRig makes to Codex's shared config before Codex seats first start. On a Codex seat, when OpenRig's own earlier message is left unsent in the input box, OpenRig now submits it on its own before typing the next one, as it already did on Claude Code seats, so the two arrive as separate turns. A launch whose typed command the pane's shell never ran now says so and quotes the pane's last lines. ([#4298](https://github.com/mvschwarz/openrig/pull/4298), [#4348](https://github.com/mvschwarz/openrig/pull/4348), [#4354](https://github.com/mvschwarz/openrig/pull/4354), [#4350](https://github.com/mvschwarz/openrig/pull/4350))

**Restore and launch.** You can stop a seat before it ever starts. Restore, `rig up`, `rig start` and `keep_alive` then leave it down until you start it with `rig launch <rig> <seat>`. After a restore, a seat that stays down is shown as kept down, with its reason, by restore's check, preview and status, by `rig start`'s summary and in the TUI's rig and host views. That covers a seat-pool agent the pool drained, and a seat stopped before its first start. A managed restore can read the context packs and project file its own guidance names without stopping at a Read prompt. A detached community-harness seat restarts with its saved harness, and a launch with no runtime adapter rolls back instead of leaving a bare shell. ([#4334](https://github.com/mvschwarz/openrig/pull/4334), [#4333](https://github.com/mvschwarz/openrig/pull/4333), [#4425](https://github.com/mvschwarz/openrig/pull/4425), [#4374](https://github.com/mvschwarz/openrig/pull/4374), [#4391](https://github.com/mvschwarz/openrig/pull/4391), [#4408](https://github.com/mvschwarz/openrig/pull/4408))

**Also new.**
- `rig seat restart <seat> --keep-conversation` now restarts a Claude Code seat in place, on the version its installation selects, keeping its conversation. `--plan` shows what it would do.
- `rig exec history` lists a rig's `rig exec` runs, and `rig exec run <task> --from-run <runId>` takes another turn in a finished run's recorded session.
- `rig seat set-launch-wrapper <seat> --argv-file <path> --reason <text>` sets an existing seat's launch wrapper for its next launch, and `--clear` removes it.
- `rig resource link` keeps a rig's catalog of outside links against a task or workflow.
- `rig queue list --updated-since <time>` filters by update time.
- `rig seat status` shows the compactions reported for each agent that has held the seat, the current one first.
- Programs that use the daemon's HTTP API can send to a seat on another registered machine, read its reply, and read that machine's queue. This works only with a host registered over HTTP. It adds no screen and no interactive terminal, and changes no default.

([#4258](https://github.com/mvschwarz/openrig/pull/4258), [#4351](https://github.com/mvschwarz/openrig/pull/4351), [#3851](https://github.com/mvschwarz/openrig/pull/3851), [#4297](https://github.com/mvschwarz/openrig/pull/4297), [#4311](https://github.com/mvschwarz/openrig/pull/4311), [#4230](https://github.com/mvschwarz/openrig/pull/4230), [#4397](https://github.com/mvschwarz/openrig/pull/4397), [#4389](https://github.com/mvschwarz/openrig/pull/4389))

There are also fixes across the TUI, `rig walk`, `rig exec`, `rig resource list`, workflow traces, remote `rig auth`, usage readings, plugin lookups and transcript reads, and clearer docs. Every pull request in this release is listed in the [comparison with 0.7.28](https://github.com/mvschwarz/openrig/compare/v0.7.28...v0.7.29).

### Behaviour that changed

- `rig seat restart --keep-conversation` now restarts Claude Code seats, which 0.7.28 refused. Under the default team permission policy, `rig seat restart --plan` counts as a read. ([#4258](https://github.com/mvschwarz/openrig/pull/4258))
- `rig seat stop` on a seat that has never started now records the stop instead of returning `no_session`, and the seat stays down until you launch it. ([#4334](https://github.com/mvschwarz/openrig/pull/4334))
- Every managed Claude Code launch can now read these without a prompt:
  - the Markdown in OpenRig's shipped context packs, your context root and the workspace's `.openrig/context-packs`;
  - the workspace's `project.yaml` files.

  Your own deny and ask rules still take precedence. A seat that's already running gets this at its next launch. ([#4374](https://github.com/mvschwarz/openrig/pull/4374))
- When OpenRig's own earlier message is still unsent in a Claude Code or Codex seat's input box, and pressing Enter again doesn't submit it, the next send isn't typed onto it. Instead it returns `target_needs_input` with `sent: false`. ([#4354](https://github.com/mvschwarz/openrig/pull/4354))
- On a Codex seat where you turned off one of OpenRig's activity hooks, the matching relay in the openrig-core plugin is now turned off too, starting at the upgrade. ([#4355](https://github.com/mvschwarz/openrig/pull/4355))
- Slack ([#4411](https://github.com/mvschwarz/openrig/pull/4411)):
  - When a timer brings the same unanswered question back to the same person, Slack gets a short reminder in the original thread, and the earlier message reads "Asked again".
  - The first repeat of a question posted before the upgrade still comes in full.
  - At the upgrade, older messages with that history are edited once, without a notification.
  - If an agent closes an eligible question or update before Slack posts it, Slack can still show a closed notice. It names who closed it, shows the recorded resolution, and says no answer is needed. This covers closes from the last hour, and a notice already answered or delivered isn't posted again.
  - A settled message can show its recorded resolution.
- Draining old queue history takes longer, and a large backlog can continue on later daily sweeps. ([#4413](https://github.com/mvschwarz/openrig/pull/4413))
- A transcript's tail and search results are redacted like the full transcript: text shaped like a credential comes back as `[REDACTED]`. ([#4373](https://github.com/mvschwarz/openrig/pull/4373))
- The daemon no longer requests a plugin download when it starts. Local plugin copies and skill installs are unchanged. ([#4348](https://github.com/mvschwarz/openrig/pull/4348))
- Model checks ([#4010](https://github.com/mvschwarz/openrig/pull/4010)):
  - A Claude Code seat pinned to `default` or `opusplan` shows its model as unchecked instead of diverged.
  - A seat pinned to `best` is checked like one pinned to `opus`.
- A seat's tmux session keeps its latest launch's `OPENRIG_SEAT_LAUNCH_DIR`, `OPENRIG_SEAT_PROJECT_DIR` and `OPENRIG_NODE`, so new panes stop inheriting an earlier launch's folder. ([#4274](https://github.com/mvschwarz/openrig/pull/4274))
- Under the default team permission policy, a team's Claude Code seats can run `rig seat set-launch-wrapper` without asking you, as they can other `rig` commands. A wrapper runs at that seat's next launch. ([#3851](https://github.com/mvschwarz/openrig/pull/3851))
- The daemon's own entry point answers `--help` and `--version` without starting, and warns about other arguments. ([#4338](https://github.com/mvschwarz/openrig/pull/4338))

### Known issues

- **The chat plugin:** across five test conversations with a Claude agent (mostly Claude Haiku) and a simulated person, the agent offered the plugin in three, and never at the defined point in a message of its own: once late, in its end-of-work summary, once alongside another setup question, and once ahead of its point. In the other two, the person declined before any offer, or no offer was made. The plugin was installed in two conversations, and in one of them the team's questions then arrived through it. With Codex as the agent, the offer wasn't made in any of three test conversations; once the plugin was installed, a separate test showed it bringing the team's question and result into a Codex conversation. Each conversation ran once. If the plugin isn't active, your agent needs to check for the team's replies. In a Codex conversation without an active plugin, the team's questions reach you only while your agent is working on a turn, so a later question waits for your next message.
- **Codex hook trust:** 0.7.29 keeps 0.7.28's single Codex trust entry per OpenRig activity hook, keyed by the config file's resolved path, or its plain path when it can't be resolved.
  - Upgrading from 0.7.28 with the same paths and folder layout adds no other spellings of that entry. Other parts of the upgrade can still write to Codex's config.
  - If you turned an OpenRig hook off under a different spelling of its path, that setting stays in your file but OpenRig doesn't use it when it writes that trust entry, and Codex may ask you to review the hooks again.
  - Turning off OpenRig's activity hooks doesn't stop OpenRig from trusting its team plugin's hooks when it installs, upgrades or starts that plugin. To prevent that, run `rig config set runtime.codex.hooks_enabled false`, which doesn't remove trust already given.
- **Kept-down seats after a restore:** this was checked on one test team for each case, including a rig whose pool agents were all drained. We did not exercise the start action of `rig start`, a cold start, or `keep_alive` for these cases. The TUI's local-host table and the web view's restore button haven't been checked. A pool agent that isn't drained can still need a decision about resuming its conversation or starting fresh. Read the reason shown before choosing how to start it.
- **Sending to another machine** uses the credential registered for that host. A machine whose terminal needs a different credential can't be sent to or captured this way, though its saved transcript tail can still be read. The tail comes from the saved transcript, so it may not show the newest output, and searching it stays local. In our tests the agents on the other machine were stand-ins, not real models.
- **Relaunching a seat after a fresh launch:** a seat that was started fresh, then stopped and launched again, can come back in the conversation the fresh launch replaced, while reporting that it resumed. Your latest exchange is then missing from what the seat continues with. We measured this with a Codex seat, once on 0.7.29 and once on 0.7.28, so it isn't new in this release. In that test the newer conversation's record remained.
- **`rig seat set-launch-wrapper`** hasn't been run with a real wrapper at launch in our tests, so try it on a test seat first.
- **Hosts that pull their tasks:**
  - When `rig host edit` ends pull delivery to a host, it doesn't say how many tasks still wait for it or how to restore delivery.
  - When a `rig queue create` to another host loses its answer, check that host before you retry, because a retry may not be recognized as the same task.
- **Carried from 0.7.28:** the other known issues listed for 0.7.28, such as Codex config files that are symbolic links and hosts running a mix of versions (upgrade the host the others report to first), still apply. This release changes two of them. Keep their workarounds:
  - A message to a seat can sit unsent in its input box. OpenRig now submits its own earlier message before typing the next one on Codex seats too, and when Enter still doesn't submit it, the next send returns `target_needs_input` instead of typing onto it. Our tests confirmed this on Codex seats, with a stand-in agent and one run per case: OpenRig's earlier message and the next one arrived as separate inputs, and when Enter didn't submit, the next send returned `target_needs_input` and left a draft in the box untouched. On Claude Code seats our tests measured the same results as on 0.7.28. If a send says it's unconfirmed, look with `rig capture <seat>` and press Enter in that pane.
  - A managed restore can stop at a Read prompt when the seat opens a file its restore grants don't cover. The grants now include the context packs and project file the restore's own guidance names, from a seat's next launch. Our tests of 0.7.29 haven't confirmed this change yet. If a restore still stops at a Read prompt, answer it.

  See the [0.7.28 notes](https://github.com/mvschwarz/openrig/blob/v0.7.28/docs/reference/whats-new.md).

### For the agent doing the upgrade

Run the upgrade in the environment that owns the daemon, keeping the same `OPENRIG_HOME` (legacy `RIGGED_HOME`) if it's set. If the daemon was started with `--db`, or with `OPENRIG_DB` (legacy `RIGGED_DB`) set differently from this shell, replace the `DB=` line below with that database path. Then pass the same `--db "$DB"` to every `rig daemon start`, including recovery: `rig config get db.path` reads this shell's configuration, not the running daemon's.

```sh
DB="$(rig config get db.path)" &&
STOP="$(rig daemon stop)" && printf '%s\n' "$STOP" &&
{ printf '%s\n' "$STOP" | grep -qx 'Daemon stopped' || { echo "The stop wasn't confirmed clean; see below before continuing." >&2; false; }; } &&
BACKUP="$DB.before-0.7.29-$(date -u +%Y%m%dT%H%M%SZ)" &&
{ [ ! -e "$BACKUP" ] || { echo "$BACKUP already exists; keep it and run again." >&2; false; }; } &&
cp "$DB" "$BACKUP" &&
{ [ ! -e "$DB-wal" ] || cp "$DB-wal" "$BACKUP-wal"; } &&
npm install -g @openrig/cli@0.7.29 &&
rig daemon start --db "$DB"
```

A failure stops the commands after it, so fix it before continuing. Back up and install only after `rig daemon stop` prints `Daemon stopped`. If it reports no recorded target or doesn't confirm the stop, make sure the daemon is running on its original home and database, then run the whole block again. `daemon-shutdown.json`, `daemon.log` and `rig context get help` explain an unconfirmed stop.

If systemd or launchd runs the daemon, stop and start it through that manager instead, so a `Restart=always` or `KeepAlive` setting doesn't start the old daemon again, and don't run `rig daemon start` beside it.
1. First check that stopping the unit keeps the seats running: systemd `KillMode=process`, or launchd `AbandonProcessGroup` set to true. Without that, stopping it ends every seat.
2. Back up the database its environment names (`OPENRIG_DB`, default `$OPENRIG_HOME/openrig.sqlite`), and its `-wal` file if there is one.
3. Run `npm install -g @openrig/cli@0.7.29`, and start the unit again.

A daemon from 0.7.26 or earlier that a manager runs doesn't record itself, so `rig daemon stop` may refuse with `Daemon state is missing`. The `openrig-upgrade` skill walks these steps. The bundled `openrig` plugin is 0.7.29, and `openrig-core` is 0.1.47.

### Credits

Thanks to Danny Keane, Dery Ferdika, Devulapalli Naga Sri Vaishnavi, Edward Bowie (Kayhusk), James B. Shields (Aummadour), JUSHUANGHUI LI, Kevin (kevinb361), Leon.C (zichen0116), Mike Schwarz, Paul Eipper (lkraider), phoenixai (deveryman), PohpeDJH, Roberto Campos, TheoCui (TheoCui-Saulcy), Zach Rodgers and ziadeh. Thanks also to Mark Thompson (sh4i-yurei) and Matthew Tapper, whose reports led to fixes here.

## [0.7.28]

OpenRig 0.7.28 is a patch for people who run a team of coding agents. When you hand work to a team from the conversation you're working in, OpenRig now tells you when that work has no way back to you, and how to give it one. The CLI now sends a request again when its connection failed before the request could reach the daemon, such as a connection refused while the daemon restarts, and more stalled work reaches a seat that can act on it. None of this is finished: Known issues says what can still fall short. Behaviour that changed and Known issues matter most to an agent on an install that was just upgraded to 0.7.28.

### Before you upgrade

Upgrading stops the daemon, backs up its database, installs the patch and starts the daemon again. Your agents keep running, so don't use `rig down` for it. The exact commands are under "For the agent doing the upgrade" below. The first start applies eight database migrations. They add tables and columns, and rebuild the existing runtime-switch table in place; the queue-origin and pull-receipt tables are new in this release, so a 0.7.27 database gets them created, not rebuilt. Going back to 0.7.27 on a migrated database isn't established, so keep the backup. If you run a gateway relay bridge that accepts only a fixed list of keys, update it before the daemon: relay notifications and questions now also carry `qitemId` and `notificationKey`. ([#4262](https://github.com/mvschwarz/openrig/pull/4262))

### What gets better

**Handing work to a team.** A plain `rig send` to a team seat creates no task and no route back, so the seat can't send you its questions. Its result now says so, and gives the `rig queue create --destination <seat> --return-route auto` command that hands over the same goal with a route back. The note refuses nothing and adds no wake of its own; Known issues says what isn't established. After setup, the `rigs` skill's instructions now tell your coding agent to offer the openrig plugin, which brings the team's replies into the conversation you're working in, as a separate question, and to wait for your answer. In Claude Code 2.1.275 or later, installing it is one `/plugin install` command you approve. The same instructions tell your agent to promise automatic replies only when the app's wait or the plugin can actually bring them. An app started outside a terminal, such as Claude Desktop's Code tab, can now find an OpenRig that isn't on its PATH. ([#4254](https://github.com/mvschwarz/openrig/pull/4254), [#4261](https://github.com/mvschwarz/openrig/pull/4261), [#4242](https://github.com/mvschwarz/openrig/pull/4242), [#4259](https://github.com/mvschwarz/openrig/pull/4259), [#4282](https://github.com/mvschwarz/openrig/pull/4282), [#4207](https://github.com/mvschwarz/openrig/pull/4207), [#4217](https://github.com/mvschwarz/openrig/pull/4217))

**When the daemon is busy.** Regular database checkpoints move to a worker thread. The daemon can still checkpoint on its main thread when the database's write-ahead log reaches its size cap or the worker is unavailable, and heavy disk use can still delay requests. Database calls of 250 ms or more are logged by kind, without their SQL or values. The CLI retries a request that can't have reached the daemon (see Behaviour that changed). Several background checks read less, and `rig send`, `rig queue list` and `rig queue show` load less at start. ([#3958](https://github.com/mvschwarz/openrig/pull/3958), [#4018](https://github.com/mvschwarz/openrig/pull/4018), [#4178](https://github.com/mvschwarz/openrig/pull/4178), [#3516](https://github.com/mvschwarz/openrig/pull/3516), [#4279](https://github.com/mvschwarz/openrig/pull/4279), [#4089](https://github.com/mvschwarz/openrig/pull/4089), [#4211](https://github.com/mvschwarz/openrig/pull/4211))

**Getting stalled work to its owner.** A task stays claimed while its owner prepares for managed compaction, up to the existing 20-minute limit. Reminders and backlog notices no longer go to a seat that runs as a plain terminal, and a note you add to another seat's open task says that it doesn't wake that seat, and how to reach it. A Claude fork handover reports complete only once Claude shows its prompt. A seat declared `restore_policy: relaunch_fresh` stays fresh, and an in-place Codex restart keeps the same agent in the seat, and Codex's working folder. A message to a seat left in tmux copy mode goes through unless someone used that terminal in the last few seconds. ([#4267](https://github.com/mvschwarz/openrig/pull/4267), [#4215](https://github.com/mvschwarz/openrig/pull/4215), [#4216](https://github.com/mvschwarz/openrig/pull/4216), [#4221](https://github.com/mvschwarz/openrig/pull/4221), [#3751](https://github.com/mvschwarz/openrig/pull/3751), [#4234](https://github.com/mvschwarz/openrig/pull/4234), [#4268](https://github.com/mvschwarz/openrig/pull/4268), [#4264](https://github.com/mvschwarz/openrig/pull/4264), [#4276](https://github.com/mvschwarz/openrig/pull/4276))

**Also new.** `rig queue create --blocked-on <blocker> --wake-after <duration>` creates a task that already waits on a named blocker, with a timer that wakes it. `rig specs refresh` copies a spec added with `rig specs add` again from its source. A host no team daemon can reach, such as a laptop, can opt in to pull its queue tasks over SSH. `rig auth save` takes `--codex-home` and `--host`, to save a Codex login in a named home or on another registered machine. A RigSpec member can set `runtime: omp-tui` for an Oh My Pi seat you watch and steer in OMP's own screen. It's new in 0.7.28 and hasn't been tested with OMP itself yet, so try it on a test rig first. ([#3485](https://github.com/mvschwarz/openrig/pull/3485), [#4226](https://github.com/mvschwarz/openrig/pull/4226), [#4235](https://github.com/mvschwarz/openrig/pull/4235), [#4321](https://github.com/mvschwarz/openrig/pull/4321), [#4344](https://github.com/mvschwarz/openrig/pull/4344), [#3496](https://github.com/mvschwarz/openrig/pull/3496))

There are also fixes across the TUI, Herdr and Orca terminals, Slack threads, Claude model and usage checks, and help and setup guidance. The [changelog](https://github.com/mvschwarz/openrig/blob/v0.7.28/CHANGELOG.md#0728) lists every change with its pull request.

### Behaviour that changed

- The CLI retries a daemon request that can't have reached the daemon, and a read whose network route to the daemon was unreachable, by default: up to 6 attempts including the first, each after a random wait between zero and a limit that starts at 1 second and doubles up to 30 seconds, always inside the call's own time limit. A write that may have reached the daemon isn't sent again. A command that finds no daemon when it starts still says the daemon isn't running. Attempts and waits share the call's one time limit: once it runs out, the call stops instead of starting a new retry window. Turn it off with `rig config set transport.retry_enabled false`. ([#4178](https://github.com/mvschwarz/openrig/pull/4178))
- A config file that isn't valid JSON now makes every `rig` command that calls the daemon fail, even while the daemon is running, and the error names the file. Fix the JSON, or run `rig config reset`, which deletes the file so the settings in it return to their defaults. A config file that still sets the removed `context.packsRoot` (the CLI key `context.packs_root`), or an environment that sets `OPENRIG_CONTEXT_PACKS_ROOT`, fails the same way. Change `context.packsRoot` to `context.root` by editing the file yourself, since `rig config set` reads the file first and refuses, and rename the variable to `OPENRIG_CONTEXT_ROOT`; `rig config reset` doesn't unset an environment variable. ([#4178](https://github.com/mvschwarz/openrig/pull/4178))
- Managed Claude launches no longer write OpenRig's activity hooks and context collection into your project's `.claude/settings.local.json`, and a later launch removes the entries earlier ones wrote there. The context collector moves from `<project>/.openrig/context-collector.cjs` to OpenRig's own state folder: if a status-line wrapper of yours calls the old path, update it. ([#3916](https://github.com/mvschwarz/openrig/pull/3916), [#3893](https://github.com/mvschwarz/openrig/pull/3893))
- `rig auth save <profile> --host <id>` without `--codex-home` saves in that machine's default Codex home (its `CODEX_HOME`, else `~/.codex`), the one `rig auth status --host <id>` shows. An explicit `--codex-home` still wins, and `rig auth switch --host` still needs one. ([#4321](https://github.com/mvschwarz/openrig/pull/4321), [#4344](https://github.com/mvschwarz/openrig/pull/4344))
- `rig seat status` for an existing `runtime: omp` seat now shows OMP's own approval modes (`always-ask`, `yolo`) instead of `floor`, `full_bypass` or `acceptEdits`. What the seat is allowed to do is unchanged. If its spec sets an `effort`, OMP now launches with `--thinking` at that level, which 0.7.27 didn't send to OMP. ([#3496](https://github.com/mvschwarz/openrig/pull/3496))
- A Claude fork handover whose source conversation is missing now fails, where it reported success. ([#3751](https://github.com/mvschwarz/openrig/pull/3751))
- When your team asks several questions at once, the words you type answer one question, not the whole set. Words that can't be placed under a question go back to the asker. ([#4296](https://github.com/mvschwarz/openrig/pull/4296))
- A rig's account-assignment plan is ordered by seat address, so a plan shown by an earlier daemon may be refused at apply as changed. Review it again; nothing is switched then. ([#4214](https://github.com/mvschwarz/openrig/pull/4214))
- HTTP wait targets in a rig's services use Node's client instead of curl, so certificate trust and proxy settings follow Node's. ([#4283](https://github.com/mvschwarz/openrig/pull/4283))
- Retention archiving stops when the archive table lacks the `writer_runtime` column the live table has, and says to apply migrations first. `rig queue export` now reads a store that hasn't run the newest migrations, leaving out their new optional columns, and refuses only a store missing a required column, naming the store's latest migration and the missing columns. ([#4287](https://github.com/mvschwarz/openrig/pull/4287), [#4289](https://github.com/mvschwarz/openrig/pull/4289))
- The changelog lists the rest, including the new files OpenRig writes and a changed exit code.

### Known issues

- Setup may skip the optional chat-plugin offer, or leave the plugin installed but inactive in your conversation. If it isn't active, your agent needs to check for the team's replies. In a Codex conversation, setup didn't make the offer in our tests, and without an active plugin the team's questions reach you only while your agent is working on a turn: nothing wakes the conversation between turns, so a later question waits for your next message.
- A plain `rig send`'s new note reaches the CLI and MCP results, but the agents we tested chose a routed task without seeing it, so whether your agent follows it isn't established. A seat on another host still can't send its questions back to your conversation. An older CLI sending through `--host` still gets the local `rig queue create` example. ([#4254](https://github.com/mvschwarz/openrig/pull/4254), [#4261](https://github.com/mvschwarz/openrig/pull/4261))
- Delivery to the conversation you're working in still isn't guaranteed: a team seat can send its result to another seat instead, and a seat's permission prompt may not reach you when its work has no route back to you. In our tests, when a team's lead passed work to its seats with a plain `rig send`, their permission prompts reached OpenRig's operator agent instead of your conversation. If something seems late, ask your agent to list the tasks at its conversation's address.
- If your hosts will run a mix of 0.7.27 and 0.7.28, upgrade the host the others report to first. How a mix of versions reports finished and stalled work isn't established in either direction: in earlier testing, an older host that others report to flagged healthy work as stalled, and work finished on a newer host could still show as in progress there.
- A daemon whose disk is saturated by another process can still pause: regular checkpoints moved to a worker, but each write still waits on the disk. ([#3958](https://github.com/mvschwarz/openrig/pull/3958))
- A message typed to a Claude Code seat can occasionally sit unsent in its input box, and `rig send` then says it's unconfirmed. Look with `rig capture <seat>`, and press Enter in that pane.
- When a Codex seat's `config.toml` or `hooks.json` is a symbolic link, its hooks may need review again, and with a linked `config.toml` OpenRig can miss a setting that turns its hooks off. Review hook prompts yourself.
- A fresh handover to a community harness that declares `first_input` hasn't been run with Hermes itself, and a very large restore packet hasn't been measured; check the successor's pane after such a handover.
- In the Codex conversation you're working in, the plugin's chat-wake helpers can briefly overlap, so a task can rarely be submitted twice; helpers left from the earlier version can also overlap with new ones through the upgrade. ([#4155](https://github.com/mvschwarz/openrig/pull/4155))
- If you upgrade from 0.7.26 or earlier, a Claude seat already running gets the restore Read grants only when it's next launched, including a launch that keeps its conversation. Until then it can still stop at a Read prompt for its own files during a managed restore; answer the prompt. On any version, a managed restore can also stop at a Read prompt when the seat opens a file its restore grants don't cover, such as the installed CLI's `context-packs/world-public/start-here.md` after `rig context profile world-public --situation post-compaction`, or the workspace's `project.yaml`; answer it the same way.
- On a Codex seat, if the Enter OpenRig presses on a typed message is lost, the next message OpenRig types to that seat (a send or a task handoff) can be added to the stuck one and reach Codex as a single turn, instead of after it. Nothing is refused, and the delivery result does not confirm it. ([#14](https://github.com/mvschwarz/openrig/issues/14))
- After `rig up` restores a rig with a seat pool, agents the pool drained are correctly kept down, but the normal output doesn't name them, and `rig up --plan` can say they'll resume. `rig ps --nodes` still lists them, but not as drained.
- Turning off individual OpenRig activity hooks in a Codex home (`enabled = false`) doesn't stop OpenRig from trusting its team plugin's own hooks there when it installs, upgrades or starts that plugin. To keep OpenRig from adding that trust, turn off OpenRig's Codex hooks with `rig config set runtime.codex.hooks_enabled false`; that doesn't remove trust already given. In our tests, after choosing Trust all in Codex's hook review, the plugin's hooks ran; whether they run without that approval hasn't been tested.
- The [changelog](https://github.com/mvschwarz/openrig/blob/v0.7.28/CHANGELOG.md#0728) has the full list, including limits carried from earlier releases.

### For the agent doing the upgrade

Run the upgrade in the environment that owns the daemon, keeping the same `OPENRIG_HOME` (legacy `RIGGED_HOME`) if it's set. If the daemon was started with `--db`, or with `OPENRIG_DB` (legacy `RIGGED_DB`) set differently from this shell, replace the `DB=` line below with that database path, and pass the same `--db "$DB"` to every `rig daemon start`, including recovery: `rig config get db.path` reads this shell's configuration, not the running daemon's.

```sh
DB="$(rig config get db.path)" &&
STOP="$(rig daemon stop)" && printf '%s\n' "$STOP" &&
{ printf '%s\n' "$STOP" | grep -qx 'Daemon stopped' || { echo "The stop wasn't confirmed clean; see below before continuing." >&2; false; }; } &&
BACKUP="$DB.before-0.7.28-$(date -u +%Y%m%dT%H%M%SZ)" &&
{ [ ! -e "$BACKUP" ] || { echo "$BACKUP already exists; keep it and run again." >&2; false; }; } &&
cp "$DB" "$BACKUP" &&
{ [ ! -e "$DB-wal" ] || cp "$DB-wal" "$BACKUP-wal"; } &&
npm install -g @openrig/cli@0.7.28 &&
rig daemon start --db "$DB"
```

A failure stops the commands after it; fix it before continuing. Back up and install only after `rig daemon stop` prints `Daemon stopped`. If it reports no recorded target or doesn't confirm the stop, make sure the daemon is running on its original home and database, then run the whole block again; `daemon-shutdown.json`, `daemon.log` and `rig context get help` explain an unconfirmed stop.

If systemd or launchd runs the daemon, stop and start it through that manager instead, so a `Restart=always` or `KeepAlive` setting doesn't start the old daemon again, and don't run `rig daemon start` beside it. First check that stopping the unit keeps the seats running (systemd `KillMode=process`, or launchd `AbandonProcessGroup` set to true); without that, stopping it ends every seat. Back up the database its environment names (`OPENRIG_DB`, default `$OPENRIG_HOME/openrig.sqlite`) and its `-wal` file if there is one, run `npm install -g @openrig/cli@0.7.28`, and start the unit again. A daemon from 0.7.26 or earlier that a manager runs doesn't record itself, so `rig daemon stop` may refuse with `Daemon state is missing`. The `openrig-upgrade` skill walks these steps. The bundled `openrig` plugin is 0.7.28, and `openrig-core` is 0.1.44.

### Credits

Thanks to Aniruddha Adak, billbenetti, brunobenetti-seazone, cmgramse, Danny Keane, Dery Ferdika, Devulapalli Naga Sri Vaishnavi, Edward Bowie (Kayhusk), Evgeny Zotov, Faried Safeyeddine, Hyein Cho, James B. Shields (Aummadour), Jung Jin Hyuk (salbang), JUSHUANGHUI LI, Leon.C (zichen0116), Mike Schwarz, NIKHILA (Nikhila-Dhevi-R), Patrick Baron, phoenixai (deveryman), Roberto Campos, Shravan Sumanthanan, TlME, tomioe, Zach Rodgers, ziadeh and 弹铁蛋 (NieZhuZhu), and to Daniel Svennberg (dansv59), whose diagnosis led to a fix here.

## [0.7.27]

OpenRig 0.7.27 is a patch aimed at three things, building on 0.7.26: a person's first team getting to a useful result in their own Claude Code or Codex conversation, a busy daemon that keeps answering, and stalled work reaching an owner who can act on it first. Known issues says what can still fall short. Seat pools now run: if you gave any rig member a `pool` block, read "Before you upgrade" first.

### Before you upgrade

Run the upgrade in the environment that owns your daemon, keeping the same `OPENRIG_HOME` (legacy `RIGGED_HOME`) if you set it. Stop the daemon, back up its database, install the patch, then restart it. Your agents keep running; do not use `rig down` for this upgrade.

If the daemon was started with `--db`, or with `OPENRIG_DB` (legacy `RIGGED_DB`) set differently from this shell, replace the `DB=` line below with that actual database path. Pass the same `--db "$DB"` to every `rig daemon start`, including recovery; `rig config get db.path` reads this shell's configuration, not the running daemon's launch arguments or environment.

```sh
DB="$(rig config get db.path)" &&
STOP="$(rig daemon stop)" && printf '%s\n' "$STOP" &&
{ printf '%s\n' "$STOP" | grep -qx 'Daemon stopped' || { echo "The stop wasn't confirmed clean; see below before continuing." >&2; false; }; } &&
BACKUP="$DB.before-0.7.27-$(date -u +%Y%m%dT%H%M%SZ)" &&
{ [ ! -e "$BACKUP" ] || { echo "$BACKUP already exists; keep it and run again." >&2; false; }; } &&
cp "$DB" "$BACKUP" &&
{ [ ! -e "$DB-wal" ] || cp "$DB-wal" "$BACKUP-wal"; } &&
npm install -g @openrig/cli@0.7.27 &&
rig daemon start --db "$DB"
```

A failure stops the following commands; fix it before continuing. Back up and install only after `rig daemon stop` prints `Daemon stopped`. If it reports no recorded target or doesn't confirm the stop, make sure the daemon is running on its original home and database, then run the whole block again; `daemon-shutdown.json`, `daemon.log` and `rig context get help` explain an unconfirmed stop.

**If systemd or launchd runs your daemon** (a unit or agent that starts the daemon entry itself, not `rig daemon start`), stop and start it through that manager instead of the block above, so the manager knows it was stopped and a `Restart=always` or `KeepAlive` setting doesn't start the old daemon again. A 0.7.26 daemon run this way doesn't record itself. `rig daemon stop` can still stop it when the daemon answering at this shell's configured address writes this home's `daemon.log`, as the getting-started samples set up; otherwise it refuses with `Daemon state is missing` and sends no signal, or reports no recorded target when nothing answers there. First check that the unit keeps your seats running when it stops (systemd `KillMode=process`, or launchd `AbandonProcessGroup` set to true); without that, stopping it ends every seat. Then stop it (`systemctl --user stop openrig-daemon`, or `launchctl bootout gui/$(id -u)/local.openrig.daemon`, with your own unit's name), back up the database its environment names (`OPENRIG_DB`, default `$OPENRIG_HOME/openrig.sqlite`) and its `-wal` file if there is one, run `npm install -g @openrig/cli@0.7.27`, and start it again (`systemctl --user start openrig-daemon`, or `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.openrig.daemon.plist`, with your own unit's name and path; `bootout` removed the job, so launchd needs it loaded again). Don't run `rig daemon start` beside the unit: the unit's next start then finds its port held and exits with code 69. The `openrig-upgrade` skill walks these steps.

**Seat pools now run.** If you gave a rig member a `pool` block, which did nothing before, its pool starts at the first 0.7.27 daemon start: it moves waiting work to free pool agents, adds agents named `<member>-s<n>`, and stops idle ones, as the block says. To keep a pool off, stop its job after the upgrade with `rig watchdog stop <job-id>` (`rig watchdog list` shows each `seat-pool` job). A stopped job stays stopped across launches, re-applies and daemon starts, and can't be turned back on from the CLI. The pool acts from that first start, once a minute, so it can move work or add agents before you stop it. Rigs without a `pool` block don't change, and other opt-in features stay off unless you turn them on. ([#4152](https://github.com/mvschwarz/openrig/pull/4152))

This release adds one database migration, which applies at the first start: `204_queue_return_route_lookup` only adds an index, built once at that start. Keep the backup, because downgrading a migrated database is not established. Bundled `openrig` is 0.7.27; `openrig-core` is 0.1.43.

### Your first team, from your own conversation

When a seat creates a task for part of its work without naming a route, the task now takes the route of the work the seat has in progress, so that part's permission prompts and result come back to your conversation; a seat's own address is never inherited, and when a seat names itself as the route while holding your conversation's work, `rig queue create` says so in a note. A permission ask that reaches your conversation now guides your agent to decide an action that an instruction you already gave clearly covers, recording your earlier words and telling you afterwards, and to read "stop asking" for what you mean: decide routine work under your words, offer `rig seat set-permissions` for the seat's later launches, or pause the work. ([#4168](https://github.com/mvschwarz/openrig/pull/4168), [#4167](https://github.com/mvschwarz/openrig/pull/4167))

A message from your conversation's OpenRig address now ends with a reply line a seat can use, `rig queue create --destination <your address> … --verify`, instead of a `rig send` that can't reach a conversation, and a reply hint to a person also says how to ask them to decide. Work for a conversation that named itself as its route reads as waiting for that conversation (`awaiting-pickup:`), not as a broken address, and the stuck-work sweep waits for the conversation's own read instead of filing recovery work. Recovery work the sweep does file keeps the stalled work's route. ([#4141](https://github.com/mvschwarz/openrig/pull/4141), [#4174](https://github.com/mvschwarz/openrig/pull/4174), [#4171](https://github.com/mvschwarz/openrig/pull/4171), [#4163](https://github.com/mvschwarz/openrig/pull/4163), [#4145](https://github.com/mvschwarz/openrig/pull/4145))

When you answer one of your team's questions in your own conversation, the seat that asked now gets your answer: its work parked on that question is released, and otherwise your answer and your exact words come back to it as a new task, so it can carry on. Permission and pairing prompts work as before. ([#4212](https://github.com/mvschwarz/openrig/pull/4212))

A Codex seat stopped at Codex's command approval reads as a permission prompt in `rig ps --nodes` and `rig seat status`, a `rig send` to it is refused instead of landing in the approval, and when its work came from your conversation, each new approval reaches you as its own task. A seat that handed its routed work on in the last 60 minutes sends its prompts to that work's route. When a seat's permission prompt is answered in its own terminal while OpenRig is still recording it, or the record's response is lost, the openrig-core plugin withdraws the question from your conversation instead of leaving one the seat no longer has. ([#4122](https://github.com/mvschwarz/openrig/pull/4122), [#4147](https://github.com/mvschwarz/openrig/pull/4147), [#4153](https://github.com/mvschwarz/openrig/pull/4153))

The front door's instructions (`rig mcp serve --front-door`) now fit in the 4,096 characters Claude Code shows a model, with the check for waiting items first. Before you agree to a Claude Desktop scheduled check, your agent mentions that Desktop turns on phone notifications for scheduled tasks by default. In Claude Code, the openrig plugin reads Claude Desktop's MCP settings once, on a chat's first prompt; when Desktop also runs an OpenRig server, it tells your agent that the team's questions about work handed over through that server don't come back into the chat by themselves, and that work handed over with the plugin's own tools does bring them back. In your own Codex conversation, the plugin's chat wake recovers on your next message after a Codex server restart; there is no on-screen sign of recovery before that message. ([#4164](https://github.com/mvschwarz/openrig/pull/4164), [#4131](https://github.com/mvschwarz/openrig/pull/4131), [#4160](https://github.com/mvschwarz/openrig/pull/4160), [#4155](https://github.com/mvschwarz/openrig/pull/4155))

A message typed to a Claude Code seat counts as sent only when Claude reports taking it. If OpenRig's own text is still in the box, it presses Enter again, at most twice, and `rig send` says `Typed into <seat>, unconfirmed` when it can't confirm. On a Claude seat that uses the opt-in hook bridge, a message that waits during your turn is delivered at the turn's end even when the bridge's waiter reaches its own deadline mid-turn, instead of being typed into the running turn. The `rigs` skill is shorter and starts from its principles, an agent that just added it is told to read the file (Claude Code doesn't list a skills folder made after the session started), and `rig setup` ends with a reminder for the installing agent. ([#4121](https://github.com/mvschwarz/openrig/pull/4121), [#4185](https://github.com/mvschwarz/openrig/pull/4185), [#4123](https://github.com/mvschwarz/openrig/pull/4123))

### A busy daemon keeps answering

`rig ps` looks up each seat's address once per read, and each lookup is cheaper. The start-up and daily retention sweep archives in short steps, so the daemon answers other requests while it runs, and a queue event refreshes only the waits blocked on its own task. The context collector leaves an identical copy of its script alone instead of rewriting it on every check, so a repository that tracks it stays clean. Runners redial the daemon with a growing, randomised delay, and the daemon sends a keepalive on their idle streams. `rig ps --nodes` exits 3 when it couldn't read some rig's seats, and `--json` names the rigs it skipped. ([#4150](https://github.com/mvschwarz/openrig/pull/4150), [#4154](https://github.com/mvschwarz/openrig/pull/4154), [#4151](https://github.com/mvschwarz/openrig/pull/4151), [#4170](https://github.com/mvschwarz/openrig/pull/4170), [#4175](https://github.com/mvschwarz/openrig/pull/4175), [#4130](https://github.com/mvschwarz/openrig/pull/4130))

### Stalled work reaches its owner first

A stall finding on claimed work now goes to the work's owner first. If the owner doesn't answer within 30 minutes (or twice `queue.wake_retry_interval_seconds`, when that's longer), it moves once to the owner's orchestrator. The finding says that a note, park, handoff or close on the task answers it. A seat that keeps reading its own queue, when OpenRig can't see its activity, isn't raised as stalled while it does. Work sent to a seat stopped on purpose says it waits in that seat's queue, and recovery keeps the reason the seat was stopped. ([#4144](https://github.com/mvschwarz/openrig/pull/4144), [#4162](https://github.com/mvschwarz/openrig/pull/4162), [#4133](https://github.com/mvschwarz/openrig/pull/4133))

### Seats, the daemon and seat pools

A Claude seat continued with its conversation (a restart that keeps it, or a provider switch) gets OpenRig's restore Read grants too. A seat whose `claude` launcher adds `--setting-sources`, or `--disallowedTools` with plain tool names, keeps a verified identity. `rig fork` carries the source seat's effort, advisor, launch wrapper, process limits and environment, and for Claude its MCP and status-line settings. A community harness that takes its startup text as its first input gets every startup text file, up to 100 KiB. ([#4109](https://github.com/mvschwarz/openrig/pull/4109), [#4129](https://github.com/mvschwarz/openrig/pull/4129), [#4126](https://github.com/mvschwarz/openrig/pull/4126), [#4118](https://github.com/mvschwarz/openrig/pull/4118), [#3562](https://github.com/mvschwarz/openrig/pull/3562))

A daemon that systemd or launchd runs records itself, so `rig daemon stop`, `rig status` and `rig crash-cart` see it, and on a held port it exits 69 before opening its database; getting-started gives a sample unit and agent. `rig daemon start` and `rig daemon status` say which bearer checks the running daemon started with. `rig doctor` checks only the runtimes you chose with `rig setup --providers`, and with no choice recorded it skips a runtime that isn't installed when the other one is. ([#4114](https://github.com/mvschwarz/openrig/pull/4114), [#4183](https://github.com/mvschwarz/openrig/pull/4183), [#4182](https://github.com/mvschwarz/openrig/pull/4182))

Seat pools run, as "Before you upgrade" says. If a pool agent was still starting when you ran `rig down`, it's stopped once it's up, `rig up` waits for the pool's calls still in flight after a `rig down`, and a `rig up --existing` of the rig the daemon starts by itself joins the start-up restore that kept a drained pool agent down. ([#4152](https://github.com/mvschwarz/openrig/pull/4152), [#4095](https://github.com/mvschwarz/openrig/pull/4095), [#4140](https://github.com/mvschwarz/openrig/pull/4140), [#4159](https://github.com/mvschwarz/openrig/pull/4159), [#4176](https://github.com/mvschwarz/openrig/pull/4176))

Also: `rig status`, `rig daemon start` and `rig terminal` say to read a waiting seat with `rig capture` and, when its ask is in your queue, answer it with `rig seat decide-permission`; an MCP task create whose id already exists says nothing new was created; a watchdog job OpenRig can't use is logged once, with its repair, not on every pass; `rig ask --wake` reports a timed-out wake as a timeout and names the seat's own Claude home; `rig workflow project --next-owner` is honoured for steps that depend on others; the TUI's execution view shows a working slice as working, with what it waits on; agent images refuse a name that resolves to the library root itself, through a link or, on Windows, in another letter case; the bundle install record keeps every entry after a partial line; a Pi seat's usage reads unknown, not current, for an undated sample; `rig context source update` explains a branch with no upstream; `rig workflow run` and `watch` use the sandbox proxy; `rig workspace` errors print as JSON with `--json`; `rig file copy dir/.` copies the folder's contents; faster TUI rows and name completion; help and reference corrections; and steadier tests. ([#4177](https://github.com/mvschwarz/openrig/pull/4177), [#4131](https://github.com/mvschwarz/openrig/pull/4131), [#4138](https://github.com/mvschwarz/openrig/pull/4138), [#4128](https://github.com/mvschwarz/openrig/pull/4128), [#3875](https://github.com/mvschwarz/openrig/pull/3875), [#4124](https://github.com/mvschwarz/openrig/pull/4124), [#4143](https://github.com/mvschwarz/openrig/pull/4143), [#4179](https://github.com/mvschwarz/openrig/pull/4179), [#4180](https://github.com/mvschwarz/openrig/pull/4180), [#4189](https://github.com/mvschwarz/openrig/pull/4189), [#4190](https://github.com/mvschwarz/openrig/pull/4190), [#4188](https://github.com/mvschwarz/openrig/pull/4188), [#4193](https://github.com/mvschwarz/openrig/pull/4193), [#4192](https://github.com/mvschwarz/openrig/pull/4192), [#4191](https://github.com/mvschwarz/openrig/pull/4191), [#4038](https://github.com/mvschwarz/openrig/pull/4038), [#4125](https://github.com/mvschwarz/openrig/pull/4125), [#4161](https://github.com/mvschwarz/openrig/pull/4161), [#4157](https://github.com/mvschwarz/openrig/pull/4157), [#4132](https://github.com/mvschwarz/openrig/pull/4132), [#4134](https://github.com/mvschwarz/openrig/pull/4134), [#4135](https://github.com/mvschwarz/openrig/pull/4135), [#4137](https://github.com/mvschwarz/openrig/pull/4137), [#4136](https://github.com/mvschwarz/openrig/pull/4136), [#4139](https://github.com/mvschwarz/openrig/pull/4139), [#4146](https://github.com/mvschwarz/openrig/pull/4146), [#4149](https://github.com/mvschwarz/openrig/pull/4149), [#4156](https://github.com/mvschwarz/openrig/pull/4156), [#4148](https://github.com/mvschwarz/openrig/pull/4148), [#4142](https://github.com/mvschwarz/openrig/pull/4142), [#4169](https://github.com/mvschwarz/openrig/pull/4169), [#4186](https://github.com/mvschwarz/openrig/pull/4186))

### Behaviour that changed

- Seat pools run at the first start for any member with a `pool` block; see "Before you upgrade". ([#4152](https://github.com/mvschwarz/openrig/pull/4152))
- A stall finding on claimed work goes to its owner first, and working activity holds claimed work off "stalled" for at most four hours, where before it had no limit. ([#4144](https://github.com/mvschwarz/openrig/pull/4144))
- A task a seat creates without `--return-route`, while it holds work for several routes, takes the route of its in-progress work when that's one route, and it never takes the seat's own address. ([#4168](https://github.com/mvschwarz/openrig/pull/4168))
- On a Claude seat that uses the opt-in hook bridge, a message waiting when the bridge's waiter expires during your turn is held for the turn's end, up to 15 minutes from the turn's start, instead of typed soon after the expiry; see Known issues. ([#4185](https://github.com/mvschwarz/openrig/pull/4185))
- `rig ps --nodes` exits 3, not 0, when it couldn't read some rig's seats; with `--json` it then prints an object with `skippedRigs` instead of the bare list. ([#4130](https://github.com/mvschwarz/openrig/pull/4130))
- `rig send` prints `Typed into <seat>, unconfirmed: …` instead of `Sent to <seat>` when it can't confirm a Claude seat took the message (still exit 0), and OpenRig's own leftover text is submitted before your next message instead of joined to it. ([#4121](https://github.com/mvschwarz/openrig/pull/4121))
- A Codex command approval's reason reads `permission_prompt`, not `selection_prompt`, and a send to it is refused with `target_needs_input`. ([#4122](https://github.com/mvschwarz/openrig/pull/4122))
- The delivery record for work sent to a seat stopped on purpose, or to a conversation that named itself as its route, starts `awaiting-pickup:` instead of `unroutable:`. ([#4133](https://github.com/mvschwarz/openrig/pull/4133), [#4171](https://github.com/mvschwarz/openrig/pull/4171))
- `rig doctor` can exit 0 on a machine with one runtime, where it failed for the missing one; a version check that fails for another reason says `version check failed`. ([#4182](https://github.com/mvschwarz/openrig/pull/4182))
- `rig workflow project --next-owner`, where the step being closed has more than one successor without a gate, now fails with `next_owner_ambiguous` (exit 2) instead of ignoring the flag. ([#3875](https://github.com/mvschwarz/openrig/pull/3875))
- `rig file copy . <dest>` copies the current folder's contents, not a folder named after it. ([#4193](https://github.com/mvschwarz/openrig/pull/4193))
- `rig workspace validate --json` and `rig workspace doctor --json` print the daemon error as JSON on stdout; the exit code is still 1. ([#4188](https://github.com/mvschwarz/openrig/pull/4188))
- A community harness's first input stops at 100 KiB, counted in UTF-8 bytes with OpenRig's own identity text included: a startup file that would pass that, and every file after it, is left out whole with a warning, even the first file. ([#3562](https://github.com/mvschwarz/openrig/pull/3562))
- `rig fork` refuses, exiting 1, when it can't read the source seat's own launch settings, and names a process limit it couldn't carry. ([#4118](https://github.com/mvschwarz/openrig/pull/4118))
- The runner channel's idle stream carries `: keepalive` comment lines; a runner of your own should skip comment lines, as the runner contract says. ([#4175](https://github.com/mvschwarz/openrig/pull/4175))

### Known issues

- Setup may skip the optional chat-plugin offer, or leave the plugin installed but inactive in your conversation. If it isn't active, your agent needs to check for the team's replies.
- On a Claude seat that uses the opt-in hook bridge, after you interrupt a turn or an API error ends it, a message for that seat can wait the rest of the 15 minutes counted from that turn's start before it's typed. Your next prompt ends the wait sooner. Those 15 minutes make typing allowed; they aren't an exact delivery time. ([#4185](https://github.com/mvschwarz/openrig/pull/4185))
- In your own Codex conversation, the plugin's chat-wake helpers can briefly overlap, so a task can rarely be submitted twice; helpers left from 0.7.26 can also overlap with new ones through the upgrade. ([#4155](https://github.com/mvschwarz/openrig/pull/4155))
- On Windows, `rig doctor` still reads a runtime that isn't installed as a failed version check, unless your recorded choice leaves that runtime out; record it with `rig setup --providers`. ([#4182](https://github.com/mvschwarz/openrig/pull/4182))
- A Claude seat already running when you upgrade gets the restore Read grants only when it's next launched, including a launch that keeps its conversation. Until then it can still stop at a Read prompt for its own files during a managed restore; answer the prompt.
- If you upgrade from 0.7.24, each seat may get the "Team seats and edges recorded" notice once more at the first start after the upgrade. It's information only.
- If your team's hosts will run a mix of 0.7.26 and 0.7.27, upgrade the host the others report to (the hub) first. In testing, a 0.7.26 hub with a 0.7.27 member raised extra false stall findings for healthy work. In either mixed pairing, work completed at the member still appeared in progress at the hub when the test ended; the result was recorded at the member, but eventual hub settlement was not established.
- A message typed to a Claude Code seat can still occasionally sit unsent in its input box; `rig send` then says it's unconfirmed. Look with `rig capture <seat>` and press Enter in that pane. Codex seats aren't covered by the new confirmation, and after a daemon restart OpenRig no longer knows that leftover text is its own, so `transport.draft_delivery: refuse` holds later sends as if a person were drafting.
- A Codex seat whose permissions turn network off can't reach the OpenRig daemon from its sandbox, so each `rig` call that needs the daemon waits at a Codex approval. Each new approval now reaches your conversation when the seat's work came from it, but of several that Codex queues from one parallel step, only the first does. Answer them in that terminal (`rig ps --nodes` shows the waiting seat), or give the seat network access with its writes still limited to the project.
- A daemon that systemd or launchd runs and a `rig daemon start` beside it can't share the port: run one or the other. Under launchd, a start that exits 69 on a held port is tried again after the job's throttle interval.
- A new Claude Code seat without Claude's activity hooks can occasionally show ready before its startup prompt is submitted. If work doesn't start, submit the staged prompt in the seat's terminal.
- A Claude Code seat that runs several `rig` commands in one Bash call, or builds one from shell variables, can stop at an approval prompt; seats are reminded to run one plain `rig` command per call.
- Delivery to your own conversation, a team's questions included, still isn't guaranteed. A team seat can still send its result to another seat instead of your conversation. A seat's permission prompt reaches no one when its work has no route back to you: for example, a task a seat creates while it has work in progress for two conversations, or a prompt more than 60 minutes after the seat handed its work on. A task whose route a seat set to its own address sends its prompts to that seat, not to you. In your own Codex conversation, the openrig plugin's hooks must be loaded and trusted. If something seems late, ask your agent to list the tasks at its conversation's address and check the team's progress.
- In Claude Desktop's plain chat, the agent may not mention a team question that's waiting for you, though OpenRig's MCP server tells it to list its open items at the start of every turn; we don't know whether Desktop's chat passes those instructions to its model. Ask it to list your open items.
- If the openrig plugin says it found no `rig`, first find the OpenRig you already installed (for example, `command -v rig` in a terminal where `rig` works; `npm prefix -g` can name a different install), then set `OPENRIG_RIG_BIN` to that file's full path in the environment the app starts with (for Claude Code, the `env` block in `~/.claude/settings.json`). The plugin's notice gives `npm install -g` for a machine without OpenRig: don't install another copy because the app can't find it. In Claude Desktop's Code tab, the plugin's MCP connection can stay unavailable after you restart the app or open a new session; check that the plugin's tools are available before you expect tasks and replies to come in.
- A `rig send` while Claude's `AskUserQuestion` dialog is open can become its answer.
- After a daemon crash, a message the plugin's hook bridge handed back for typing can still read `sending`. It's never sent again; check with `rig capture <seat>` and send it again if it didn't arrive.
- In a seat pool, an agent whose session ended outside the pool (it exited, or someone killed it) still counts toward the pool's `max`; on a pool with `max: 1` nothing more is added. A stopped `seat-pool` job can't be turned back on from the CLI, and after an uncertain stop `rig up` can be refused with `rig_not_stopped`; run `rig down`, then `rig up` again.
- `rig stream show` can report an item's whole outcome as unavailable when only its reader actions couldn't be read in time; run it again.
- When a Codex seat's `config.toml` or `hooks.json` is a symbolic link, its hooks may need review again, and with a linked `config.toml` OpenRig can miss a setting that turns its hooks off. Review hook prompts yourself.
- A fresh handover to a community harness that declares `first_input` hasn't been run with Hermes itself, and a very large restore packet hasn't been measured; check the successor's pane after such a handover.
- A community harness seat whose agent exited to its shell still reads `run` as its lifecycle, and a send to it is refused. `rig ps --nodes` and `rig seat status` add `agent not verified` once its startup is over and OpenRig's identity check has seen the shell. `rig capture <seat>` shows the pane.
- Still true from earlier releases: the tmux outage record is in memory, so a restart during a loss records it again; only one earlier restore packet is kept aside while a new one builds; after `rig seat restart --keep-conversation` a Codex seat runs without OpenRig's startup guidance (the restart plan says so); and a percent `context-usage-threshold` doesn't fire for a Pi seat (use a token threshold).

### Credits

Thanks to Danny Keane, Dery Ferdika, Evgeny Zotov, JUSHUANGHUI LI, Mike Schwarz, Nash Aschenbath, NIKHIL (Nikhi00718), NIKHILA (Nikhila-Dhevi-R), Samuel Smith, Zach Rodgers and billbenetti, and to adam-nectar, bobbiejaxn, haichongfu and sh4i-yurei, whose reports and traces led to fixes here.

## [0.7.26]

OpenRig 0.7.26 is a patch with two aims: a person's first OpenRig team gets to its first useful result in their own Claude Code or Codex conversation, and a busy daemon keeps answering. The openrig plugin can bring team questions and results into your own Claude Code conversation; in Codex, your agent can read results sent to your conversation's address. Some questions and results still fail to reach you; see Known issues. A new Claude Code seat that runs Claude's activity hooks no longer reads ready while its startup prompt sits unsent, and the daemon no longer stays stalled while native runners read their receipts.

### Before you upgrade

Run the upgrade in the environment that owns your daemon, keeping the same `OPENRIG_HOME` (legacy `RIGGED_HOME`) if you set it. Stop the daemon, back up its database, install the patch, then restart it. Your agents keep running; do not use `rig down` for this upgrade.

If the daemon was started with `--db`, or with `OPENRIG_DB` (legacy `RIGGED_DB`) set differently from this shell, replace the `DB=` line below with that actual database path. Pass the same `--db "$DB"` to every `rig daemon start`, including recovery; `rig config get db.path` reads this shell's configuration, not the running daemon's launch arguments or environment.

```sh
DB="$(rig config get db.path)" &&
STOP="$(rig daemon stop)" && printf '%s\n' "$STOP" &&
{ printf '%s\n' "$STOP" | grep -qx 'Daemon stopped' || { echo "The stop wasn't confirmed clean; see below before continuing." >&2; false; }; } &&
BACKUP="$DB.before-0.7.26-$(date -u +%Y%m%dT%H%M%SZ)" &&
{ [ ! -e "$BACKUP" ] || { echo "$BACKUP already exists; keep it and run again." >&2; false; }; } &&
cp "$DB" "$BACKUP" &&
{ [ ! -e "$DB-wal" ] || cp "$DB-wal" "$BACKUP-wal"; } &&
npm install -g @openrig/cli@0.7.26 &&
rig daemon start --db "$DB"
```

A failure stops the following commands; fix it before continuing. Back up and install only after `rig daemon stop` prints `Daemon stopped`. If it reports no recorded target or doesn't confirm the stop, make sure the daemon is running on its original home and database, then run the whole block again; `daemon-shutdown.json`, `daemon.log` and `rig context get help` explain an unconfirmed stop.

This release adds two database migrations, which apply at the first start. Both only add: `202_network_requester_questions` adds three columns for network requests, and `203_outbox_runner_receipts_index` adds two indexes, built once at that start (well under a second on a large outbox). Keep the backup, because downgrading a migrated database is not established. Bundled `openrig` is 0.7.26; `openrig-core` is 0.1.42.

The default scoped launch no longer inherits the daemon's Slack tokens or its notification target. Host bearer variables named by a readable, parseable `hosts.yaml` are excluded too. Opting into `terminal.inherit_tmux_environment` skips that scoped environment, so credential variables already held by tmux can still reach a seat. If a seat runs cross-host `rig` commands (`--host`, `rig ps --nodes` across hosts, the plugin's MCP server) on a bearer variable it got from the daemon, point that host's entry in `hosts.yaml` at a `bearer_file` readable by the process sending the command, before you upgrade. Don't put the token itself in the seat's `env:`: spec values travel with exports and bundles. ([#4076](https://github.com/mvschwarz/openrig/pull/4076), [#4093](https://github.com/mvschwarz/openrig/pull/4093))

### Your first team, from your own conversation

The `rigs` skill walks a first user's journey in order. Its one background wait keeps running beside the plugin's hooks; after the person says yes, their Claude Code installs the plugin itself, and a Codex conversation is given `codex resume <id>` to trust its hooks. The team's lead hands work over as tasks, the operator asks you through your conversation's own route, and the team's guidance has a new task carry its own route instead of picking up another task's. ([#4098](https://github.com/mvschwarz/openrig/pull/4098), [#4108](https://github.com/mvschwarz/openrig/pull/4108))

`rig doctor` checks whether `rig` can be found the way apps started outside a terminal find it (a desktop app, for one) and gives the exact line to add to your shell profile; `rig setup` lists that warning at its end. Work sent to your conversation's own address reads as `conversation`, waiting for the conversation to read it, not "No live seat by this name". `rig setup --router-line yes|no` saves just that answer, and setup explains when its default bind adds this machine's Tailscale address. ([#4097](https://github.com/mvschwarz/openrig/pull/4097), [#4119](https://github.com/mvschwarz/openrig/pull/4119), [#4094](https://github.com/mvschwarz/openrig/pull/4094))

A new Claude Code seat that runs Claude's activity hooks counts its startup prompt as sent only when Claude reports taking it; otherwise it presses Enter again only while the exact prompt is still staged, or says the submission is unverified. ([#4096](https://github.com/mvschwarz/openrig/pull/4096), [#4100](https://github.com/mvschwarz/openrig/pull/4100))

### A busy daemon keeps answering

Native runners' receipt reads use an index, so the daemon keeps answering other requests while runners read them. A large backlog of receipts for running runners can still hold it for several seconds when it first arrives. A `--json` command whose request to the daemon fails says which failure it was. The watchdog and parked-owner passes, and the reads of many Codex homes, let other requests run in between; queue reads that need only a row's existence or state skip the waiting work, and the stuck-work sweep loads the people registry once per pass. `rig queue list` and `rig queue show` are faster again: most of 0.7.25's slowdown is gone, though some reads are still slightly slower than on 0.7.24. ([#4106](https://github.com/mvschwarz/openrig/pull/4106), [#4065](https://github.com/mvschwarz/openrig/pull/4065), [#4083](https://github.com/mvschwarz/openrig/pull/4083), [#4115](https://github.com/mvschwarz/openrig/pull/4115), [#4092](https://github.com/mvschwarz/openrig/pull/4092), [#4080](https://github.com/mvschwarz/openrig/pull/4080))

### Seats, permissions and restore

A Claude seat in a managed restore no longer stops at a Read prompt for its work and topology files (`SPEC.md`, `NOTES.md`, `PROGRESS.md`, `LEARNED.md`, its recap and restore maps) once it's launched on 0.7.26 (see Known issues for a seat already running), and the team permission hook no longer asks about read-only forms such as `rig compact --state`, `--plan` and `--dry-run`. A Claude seat's permission rules can include `ask` beside `allow` and `deny`, kept on every kind of launch; a relaunch that keeps the conversation sends the seat's recorded rules, and a rule you cleared stays cleared. `rig seat set-startup-text <seat>` shows, previews and changes one seat's saved startup text without relaunching it. ([#4104](https://github.com/mvschwarz/openrig/pull/4104), [#4073](https://github.com/mvschwarz/openrig/pull/4073), [#3848](https://github.com/mvschwarz/openrig/pull/3848))

A handoff to a seat where a person is typing no longer arrives about a minute after they press Enter, and a draft-aware Claude seat submits managed compaction requests instead of leaving them pasted. A compaction notice shows one attempt count. A Pi seat moved with `rig seat set-cwd` resumes the same conversation in its new folder. A community harness seat whose agent has exited reads `agent not verified` in `rig ps --nodes` and `rig seat status`. With automatic idle stop on, an open "Team seats and edges recorded" notice no longer holds a seat's idle timer. A seat's Herdr tile waits for its tmux session after a reboot, and `rig export` keeps a member's `compaction_strategy`, `mechanic` and `cold_start`. After `rig provider switch --token-file`, `tokenApplied` says whether the token was applied as Claude started (`null` when OpenRig can't tell), and the help says what each value means. ([#4041](https://github.com/mvschwarz/openrig/pull/4041), [#4086](https://github.com/mvschwarz/openrig/pull/4086), [#4103](https://github.com/mvschwarz/openrig/pull/4103), [#3902](https://github.com/mvschwarz/openrig/pull/3902), [#4067](https://github.com/mvschwarz/openrig/pull/4067), [#4078](https://github.com/mvschwarz/openrig/pull/4078), [#4088](https://github.com/mvschwarz/openrig/pull/4088), [#4116](https://github.com/mvschwarz/openrig/pull/4116), [#4107](https://github.com/mvschwarz/openrig/pull/4107), [#4105](https://github.com/mvschwarz/openrig/pull/4105), [#4120](https://github.com/mvschwarz/openrig/pull/4120))

### Daemon start, projects and accounts

If `rig daemon start` ran out of its readiness wait while the daemon was still starting, the next `rig daemon start` finishes that start instead of refusing. `rig crash-cart` keeps a live or uncertain start reading unverified, and `rig daemon status` agrees with it after a start a reboot interrupted. A member's `cwd` in a rig spec or bundle can name a registered project (`cwd: "${project:demo}/services/api"`). `rig auth sign-out` removes one person's Codex login files from one Codex home; it's local cleanup and doesn't revoke anything at OpenAI. ([#4081](https://github.com/mvschwarz/openrig/pull/4081), [#4090](https://github.com/mvschwarz/openrig/pull/4090), [#4077](https://github.com/mvschwarz/openrig/pull/4077), [#3954](https://github.com/mvschwarz/openrig/pull/3954), [#4091](https://github.com/mvschwarz/openrig/pull/4091))

Experimental and unsupported, as before: smaller `rig network` and seat-pool pieces; nothing arms a pool yet. ([#4066](https://github.com/mvschwarz/openrig/pull/4066), [#4068](https://github.com/mvschwarz/openrig/pull/4068), [#4079](https://github.com/mvschwarz/openrig/pull/4079), [#3963](https://github.com/mvschwarz/openrig/pull/3963), [#4069](https://github.com/mvschwarz/openrig/pull/4069), [#4070](https://github.com/mvschwarz/openrig/pull/4070), [#4071](https://github.com/mvschwarz/openrig/pull/4071))

Also: help and docs corrections, a package without Python caches that declares a dependency it was missing, and steadier tests. ([#4074](https://github.com/mvschwarz/openrig/pull/4074), [#4082](https://github.com/mvschwarz/openrig/pull/4082), [#4112](https://github.com/mvschwarz/openrig/pull/4112), [#4113](https://github.com/mvschwarz/openrig/pull/4113), [#4056](https://github.com/mvschwarz/openrig/pull/4056), [#3889](https://github.com/mvschwarz/openrig/pull/3889), [#4110](https://github.com/mvschwarz/openrig/pull/4110), [#4087](https://github.com/mvschwarz/openrig/pull/4087), [#3890](https://github.com/mvschwarz/openrig/pull/3890), [#3891](https://github.com/mvschwarz/openrig/pull/3891), [#4102](https://github.com/mvschwarz/openrig/pull/4102))

### Behaviour that changed

- The default scoped launch no longer inherits the daemon's Slack tokens, its notification target, or host bearer variables named by a readable, parseable `hosts.yaml`; see "Before you upgrade". ([#4076](https://github.com/mvschwarz/openrig/pull/4076))
- A `--json` command whose request to the daemon fails prints one coded error, `{"ok":false,"error":{…}}`. When the daemon is already known to be stopped, `rig ps --json` now prints that error on stdout, where it printed nothing; most other commands print the reason on stderr and exit 1. ([#4106](https://github.com/mvschwarz/openrig/pull/4106))
- An older OpenRig refuses to launch a seat whose rules include `ask`; before downgrading, record that seat's rules without `ask`. ([#4073](https://github.com/mvschwarz/openrig/pull/4073))
- Installing an agent image refuses a name that would put its folder outside the chosen library root. ([#4040](https://github.com/mvschwarz/openrig/pull/4040))
- With the web UI turned off, the daemon still accepts terminal WebSocket connections, under the usual terminal token and origin rules. ([#4075](https://github.com/mvschwarz/openrig/pull/4075))

Correction to 0.7.24's notes: after `rig provider switch --token-file`, OpenRig shows the token's label and whether it was applied. Claude doesn't report which account a token belongs to, so that account isn't verified.

### Known issues

- A Claude seat already running when you upgraded gets the new restore Read grants at its next ordinary launch. Until then, and after a restart that keeps its conversation or a provider switch, it can still stop at a Read prompt for its own files during a managed restore; answer the prompt.
- If you upgrade from 0.7.24, each seat may get the "Team seats and edges recorded" notice once more at the first start after the upgrade. It's information only.
- A message typed to a Claude Code seat can occasionally stay unsent in its input box while `rig send` reports it sent. With `transport.draft_delivery: refuse`, later messages to that seat are then refused as if a person were drafting there. Look with `rig capture <seat>` and press Enter in that pane.
- A Codex seat whose permissions turn network off can't reach the OpenRig daemon from its sandbox, so each `rig` call that needs the daemon waits at a Codex approval in that seat's terminal, and after the first, those approvals may not reach your conversation. Answer them in that terminal (`rig ps --nodes` shows the waiting seat), or give the seat network access with its writes still limited to the project.
- A daemon that systemd or launchd runs directly, rather than through `rig daemon start`, isn't seen by `rig daemon stop` or `rig crash-cart`, and a `rig daemon start` beside an enabled unit can fail on the port the unit holds. Run one or the other, not both.
- A new Claude Code seat without Claude's activity hooks can occasionally show ready before its startup prompt is submitted. If work doesn't start, submit the staged prompt in the seat's terminal.
- A Claude Code seat that runs several `rig` commands in one Bash call, or builds one from shell variables, can stop at an approval prompt; seats are reminded to run one plain `rig` command per call.
- Delivery to your own conversation, a team's questions included, isn't guaranteed. A team seat can send its result to the operator or another seat instead, including after a message tells it your conversation's address has no session. A seat's permission prompt can reach no one when its work has no return route to your conversation—for example, after work passes between team seats, after a seat hands its work on, or when OpenRig's stuck-work sweep assigns recovery work. This native permission-question route supports Claude Code team seats, not Codex team seats. In your own Codex conversation, the openrig plugin's hooks must be loaded and trusted. If something seems late, ask your agent to list the tasks at its conversation's address and check the team's progress.
- In Claude Desktop's plain chat, the agent may not mention a team question that's waiting for you. In one test, a question had been pending for about five minutes, and the reply to the person's next, unrelated message didn't bring it up, though OpenRig's MCP server tells the agent to list its open items at the start of every turn. We don't yet know whether Desktop's chat passes those instructions to the model.
- A `rig send` while Claude's `AskUserQuestion` dialog is open can become its answer.
- After a daemon crash, a message the plugin's hook bridge handed back for typing can still read `sending`. It's never sent again; check with `rig capture <seat>` and send it again if it didn't arrive.
- The tmux outage record is in memory, so a restart during a loss records it again.
- Only one earlier restore packet is kept aside while a new one builds.
- After `rig seat restart --keep-conversation`, a Codex seat runs without OpenRig's startup guidance; the restart plan says so.
- When a Codex seat's `config.toml` or `hooks.json` is a symbolic link, its hooks may need review again, and with a linked `config.toml` OpenRig can miss a setting that turns its hooks off. Review hook prompts yourself.
- A fresh handover to a community harness that declares `first_input` hasn't been run with Hermes itself, and a very large restore packet hasn't been measured; check the successor's pane after such a handover.
- A community harness seat whose agent exited to its shell still reads `run` as its lifecycle, and a send to it is refused. `rig ps --nodes` and `rig seat status` now add `agent not verified` once its startup is over and OpenRig's identity check has seen the shell. `rig capture <seat>` shows the pane.
- A percent `context-usage-threshold` doesn't fire for a Pi seat; use a token threshold.

### Credits

Thanks to Dery Ferdika, Evgeny Zotov, Faried Safeyeddine, Mike Schwarz, NIKHIL, Shravan Sumanthanan, billbenetti and dajiaohuang, and to bobbiejaxn for diagnosing the busy-daemon stall ([#4101](https://github.com/mvschwarz/openrig/issues/4101)).

## [0.7.25]

OpenRig 0.7.25 is a patch for people who work with their OpenRig team from a Claude Code or Codex conversation that is not an OpenRig seat. The team's questions reach that conversation more reliably, and results return automatically to Claude Code conversations using the OpenRig plugin. A message held while a person drafts in a seat is typed once their input is clear. Recovery also says more plainly what a seat needs.

### Before you upgrade

Run the upgrade in the environment that owns your daemon, keeping the same `OPENRIG_HOME` (legacy `RIGGED_HOME`) if you set it. Stop the daemon, back up its database, install the patch, then restart it. Your agents keep running; do not use `rig down` for this upgrade.

If the daemon was started with `--db`, or with `OPENRIG_DB` (legacy `RIGGED_DB`) set differently from this shell, replace the `DB=` line below with that actual database path. Pass the same `--db "$DB"` to every `rig daemon start`, including recovery; `rig config get db.path` reads this shell's configuration, not the running daemon's launch arguments or environment.

```sh
DB="$(rig config get db.path)" &&
STOP="$(rig daemon stop)" && printf '%s\n' "$STOP" &&
{ printf '%s\n' "$STOP" | grep -qx 'Daemon stopped' || { echo "The stop wasn't confirmed clean; see below before continuing." >&2; false; }; } &&
BACKUP="$DB.before-0.7.25-$(date -u +%Y%m%dT%H%M%SZ)" &&
{ [ ! -e "$BACKUP" ] || { echo "$BACKUP already exists; keep it and run again." >&2; false; }; } &&
cp "$DB" "$BACKUP" &&
{ [ ! -e "$DB-wal" ] || cp "$DB-wal" "$BACKUP-wal"; } &&
npm install -g @openrig/cli@0.7.25 &&
rig daemon start --db "$DB"
```

A failure stops the following commands; fix it before continuing. Back up and install only after `rig daemon stop` prints `Daemon stopped`. If it reports no recorded target or doesn't confirm the stop, make sure the daemon is running on its original home and database, then run the whole block again; `daemon-shutdown.json`, `daemon.log` and `rig context get help` explain an unconfirmed stop.

This release adds ten database migrations, which apply at the first start. Nine only add tables, columns or indexes: `187_provider_account_refs`, `188_provider_account_assignments`, `191_queue_transfer_activation`, `191_seat_reap_state`, `197_session_agent_activity_hooks`, `200_context_configured_budget`, `200_seat_cold_start_standby_stop`, `201_queue_transitions_archive_actor_index` and `201_roster_event_index`. The tenth, `200_sessions_earlier_handover_origin`, records sessions that a handover started before 0.7.9 as launched by OpenRig, so `rig seat stop` and `rig seat restart` work on them. Keep the backup, because downgrading a migrated database is not established. Bundled `openrig` is 0.7.25; `openrig-core` is 0.1.41. A Codex seat left running across the upgrade keeps its OpenRig hooks when the daemon updates `openrig-core` beneath it.

### Working with your team from your own conversation

Claude Code's waiter and the plugin's MCP server find `rig` on a login shell's PATH, and the no-`rig` notice says how to put `rig`'s folder on PATH in your login profile. A Codex conversation gets its wakes, and the wake keeps delivering after a large backlog and over a long session. A conversation whose MCP entry names no seat answers its team's questions as the address its own request was issued, and one whose entry names a seat still hears its own questions. A chat app using `rig mcp serve --front-door` checks the team every turn and says what a scheduled check needs. The stuck-work sweep no longer reports your conversation as an undelivered address, an answer to a question from a rig the daemon doesn't know closes it, and agents read the `rigs` skill in parts when a read comes back shortened. ([#4032](https://github.com/mvschwarz/openrig/pull/4032), [#4064](https://github.com/mvschwarz/openrig/pull/4064), [#4029](https://github.com/mvschwarz/openrig/pull/4029), [#3971](https://github.com/mvschwarz/openrig/pull/3971), [#4059](https://github.com/mvschwarz/openrig/pull/4059), [#3992](https://github.com/mvschwarz/openrig/pull/3992), [#4063](https://github.com/mvschwarz/openrig/pull/4063), [#3976](https://github.com/mvschwarz/openrig/pull/3976), [#3972](https://github.com/mvschwarz/openrig/pull/3972), [#4025](https://github.com/mvschwarz/openrig/pull/4025))

Permission questions: a later question stays open when an earlier identical call finishes, a receiving agent judges a person's conditional answer and asks back only when it can't tell, and `rig seat status` says who a Claude Code seat's own prompts are asked of. ([#3990](https://github.com/mvschwarz/openrig/pull/3990), [#3992](https://github.com/mvschwarz/openrig/pull/3992))

### Held messages and delivery

A message held because a person was drafting in a seat's input is typed once the input is clear: once, in order behind earlier held messages from the same sender. A delivery drain or a pending restore still holds it. A message only queued for the hook bridge survives a daemon restart and is delivered once. Sends recognize a wrapped Claude clear hint, and a held message's summary names an empty composer's paste hold. ([#3991](https://github.com/mvschwarz/openrig/pull/3991), [#3898](https://github.com/mvschwarz/openrig/pull/3898), [#3988](https://github.com/mvschwarz/openrig/pull/3988))

### Seats, restore and recovery

A Codex seat waiting at Codex's "Hooks need review" menu reads as needing input in `rig ps`, `rig seat status` and activity, and its alert gives the command to attach to its terminal; nothing is approved for you. A resumed Claude seat waiting for sign-in reads as needing sign-in, not as a failed resume, and a failed Claude resume suggests updating Claude Code before a fresh start. `rig seat restart --keep-conversation` no longer refuses because OpenRig's own guidance changed, and a Codex seat whose filesystem envelope grants the project can commit there.

Community presets can declare their own activity hooks (`activity_hooks`), a fresh handover to one that declares `first_input` passes its restore packet as the first input, Hermes gets its first startup turn through a query file, and a community seat's fresh launch finds its harness past a newer session that lost it. A never-launched Claude seat keeps its chosen account, a seat joined with `rig attach` reads as attached, managed Claude restores read packaged role guidance, a fork handover's Claude is proven ready by its own session, and compaction recovery notices reach an agent able to act, or say no one could. ([#4052](https://github.com/mvschwarz/openrig/pull/4052), [#4045](https://github.com/mvschwarz/openrig/pull/4045), [#4035](https://github.com/mvschwarz/openrig/pull/4035), [#4009](https://github.com/mvschwarz/openrig/pull/4009), [#4031](https://github.com/mvschwarz/openrig/pull/4031), [#3962](https://github.com/mvschwarz/openrig/pull/3962), [#4051](https://github.com/mvschwarz/openrig/pull/4051), [#4044](https://github.com/mvschwarz/openrig/pull/4044), [#4053](https://github.com/mvschwarz/openrig/pull/4053), [#4036](https://github.com/mvschwarz/openrig/pull/4036), [#4011](https://github.com/mvschwarz/openrig/pull/4011), [#4042](https://github.com/mvschwarz/openrig/pull/4042), [#3996](https://github.com/mvschwarz/openrig/pull/3996), [#3995](https://github.com/mvschwarz/openrig/pull/3995), [#4008](https://github.com/mvschwarz/openrig/pull/4008), [#4034](https://github.com/mvschwarz/openrig/pull/4034), [#4054](https://github.com/mvschwarz/openrig/pull/4054))

### Lighter daemon reads

`/api/health` reads only the context samples added since its last read. Execution-view projections yield between rows and use indexed lookups for recent meaningful transitions. The roster read behind snapshots is indexed. ([#3993](https://github.com/mvschwarz/openrig/pull/3993), [#4062](https://github.com/mvschwarz/openrig/pull/4062), [#4037](https://github.com/mvschwarz/openrig/pull/4037))

### Accounts, queue and views

`rig provider account add` names a Claude or Codex account by label, and `rig provider assign <rig>` moves a whole rig's seats of one provider to it through a plan you read first (`--apply --plan <digest>` carries it out); `rig queue transfer` activates staged transfers through the daemon. With `policies.seat_scale.enabled` on, a rig listed in `policies.seat_scale.opt_in_rigs`, and `policies.seat_scale.observe` off (it's on by default and only logs what it would stop), the daemon can stop a provably idle seat in that rig; it's off unless you enable it. A seat's usage shows beside its configured context budget, the TUI's Feed lets you dismiss an informational update, and `rig scope slice set` and `rig scope mission set` write the fields the execution view reads. `rig terminal open <view> --provider herdr-app` reaches a herdr-app window on another machine. Queue and view fixes: the held view leaves out finished rows, `rig queue handoff-and-complete` records a resolution, model catalogs and kernel status read truly, and reminders say what held them. ([#3679](https://github.com/mvschwarz/openrig/pull/3679), [#3917](https://github.com/mvschwarz/openrig/pull/3917), [#3836](https://github.com/mvschwarz/openrig/pull/3836), [#4017](https://github.com/mvschwarz/openrig/pull/4017), [#3994](https://github.com/mvschwarz/openrig/pull/3994), [#3984](https://github.com/mvschwarz/openrig/pull/3984), [#3956](https://github.com/mvschwarz/openrig/pull/3956), [#4014](https://github.com/mvschwarz/openrig/pull/4014), [#4013](https://github.com/mvschwarz/openrig/pull/4013), [#4015](https://github.com/mvschwarz/openrig/pull/4015), [#4012](https://github.com/mvschwarz/openrig/pull/4012), [#4004](https://github.com/mvschwarz/openrig/pull/4004), [#4048](https://github.com/mvschwarz/openrig/pull/4048), [#4046](https://github.com/mvschwarz/openrig/pull/4046))

Experimental and unsupported, as before: the seat pool brings a drained agent back on its node from the right snapshot, but nothing arms a pool yet. ([#3949](https://github.com/mvschwarz/openrig/pull/3949))

Also: fixes to `rig daemon stop` and `rig daemon start --port 0`, `rig import` without a mode, checks a sandbox refused, older Git, and seat skills under another umask; migrations are found in their folder, and the docs cover 0.7.24's flags. ([#3957](https://github.com/mvschwarz/openrig/pull/3957), [#4027](https://github.com/mvschwarz/openrig/pull/4027), [#4021](https://github.com/mvschwarz/openrig/pull/4021), [#4028](https://github.com/mvschwarz/openrig/pull/4028), [#4049](https://github.com/mvschwarz/openrig/pull/4049), [#4058](https://github.com/mvschwarz/openrig/pull/4058), [#3845](https://github.com/mvschwarz/openrig/pull/3845), [#3985](https://github.com/mvschwarz/openrig/pull/3985), [#3986](https://github.com/mvschwarz/openrig/pull/3986), [#4043](https://github.com/mvschwarz/openrig/pull/4043), [#3979](https://github.com/mvschwarz/openrig/pull/3979), [#4022](https://github.com/mvschwarz/openrig/pull/4022))

### Behaviour that changed

- A team Claude Code seat's own permission prompt no longer falls back to the default person. It asks the person chosen for the seat (`rig seat set-permissions-to`), else the conversation that handed the seat its running work; with neither, no one is asked, and the prompt stays in the seat's terminal with its usual alert. A runner's permission request still goes to the default person. ([#3992](https://github.com/mvschwarz/openrig/pull/3992))
- A receiving agent named in `agents.operator_session` settles the permission requests you answered without a terminal prompt for each, as before 0.7.24. ([#3983](https://github.com/mvschwarz/openrig/pull/3983))
- The notice a new agent gets when its team is recorded waits in its queue without waking the agent or reaching its terminal, and `rig ps`, the seat pool and the parked-owner check don't count it as work. ([#4023](https://github.com/mvschwarz/openrig/pull/4023))
- The parked-owner check reminds the same owner at most once an hour by default; the interval is configurable. ([#4033](https://github.com/mvschwarz/openrig/pull/4033))

### Known issues

- An ordinary message the plugin's hook bridge handed back for typing can still read `sending` after a daemon crash. It's never sent again; if it didn't arrive, check the seat with `rig capture <seat>` and send it again.
- A fresh handover to a community harness that declares `first_input` hasn't been run with Hermes itself, and a very large restore packet hasn't been measured.
- A community harness seat whose agent exited to its shell can still read `run` in `rig ps`, while a send to it is refused. `rig capture <seat>` shows the pane.
- A Claude Code seat that runs several `rig` commands in one Bash call, or builds one from shell variables, can stop at an approval prompt. One plain `rig` command per call avoids it.
- After `rig seat restart --keep-conversation`, a Codex seat runs without OpenRig's startup guidance; the restart plan says so.
- A team seat can send its final result to the operator instead of your conversation; if a result seems late, ask your agent to check the team's progress.
- Automatic delivery of the team's work into your own Codex conversation needs OpenRig's plugin hooks loaded and trusted in that conversation. If something doesn't arrive, ask your agent to list the tasks at its conversation's address.
- A `rig send` while Claude's `AskUserQuestion` dialog is open can become its answer.
- When a Codex seat's `config.toml` or `hooks.json` is a symbolic link, hook trust is recorded under the link's target, so hooks may need review again. With a linked `config.toml`, OpenRig can miss a setting that turns its hooks off and set them up anyway. Review hook prompts yourself.
- The tmux outage record is in memory, so a restart during a loss records it again.
- Only one earlier restore packet is kept aside while a new one builds.
- A percent `context-usage-threshold` doesn't fire for a Pi seat; use a token threshold.
- A return route doesn't guarantee a question's arrival.
- When automatic idle stopping is enabled for a rig (`policies.seat_scale`), an open "Team seats and edges recorded" notice counts as pending work, so that seat's idle timer does not start until the notice is closed.
- In a synthetic comparison with 0.7.24, eight queue list/show CLI reads were 16-26% slower, adding about 51-94 ms per call. The measured daemon reads, two view commands and start-to-ready timings did not show the same slowdown. The slowdown is in the CLI's start-up for rig queue commands, not in the daemon.
- If you upgrade from 0.7.24, each seat may get the "Team seats and edges recorded" notice once more at the first start after the upgrade. It's information only.
- A new Claude Code seat can occasionally show ready before its startup prompt is submitted. If work does not start, open the seat's terminal and submit the staged startup prompt; draft-aware delivery may hold messages until the input clears.

### Credits

Thanks to Danny Keane, Dery Ferdika, Edward Bowie, Evgeny Zotov, Mike Schwarz, Roberto Campos, billbenetti, w4rc0n and ziadeh.

## [0.7.24]

OpenRig 0.7.24 is a patch for people who work with their OpenRig team from a Claude Code or Codex conversation that is not an OpenRig seat. The team's questions can now come back to that conversation by themselves, and a team seat's Claude Code permission prompt can be answered from there. The TUI's Topology view opens on a busy daemon, and the notice a new agent gets when its team is recorded reads as information, not work.

### Before you upgrade

Run the upgrade in the environment that owns your daemon, keeping the same `OPENRIG_HOME` (legacy `RIGGED_HOME`) if you set it. Stop the daemon, back up its database, install the patch, then restart it. Your agents keep running; do not use `rig down` for this upgrade.

If the daemon was started with `--db`, or with `OPENRIG_DB` (legacy `RIGGED_DB`) set differently from this shell, replace the `DB=` line below with that actual database path. Pass the same `--db "$DB"` to every `rig daemon start`, including recovery; `rig config get db.path` reads this shell's configuration, not the running daemon's launch arguments or environment.

```sh
DB="$(rig config get db.path)" &&
STOP="$(rig daemon stop)" && printf '%s\n' "$STOP" &&
{ printf '%s\n' "$STOP" | grep -qx 'Daemon stopped' || { echo "The stop wasn't confirmed clean; see below before continuing." >&2; false; }; } &&
BACKUP="$DB.before-0.7.24-$(date -u +%Y%m%dT%H%M%SZ)" &&
{ [ ! -e "$BACKUP" ] || { echo "$BACKUP already exists; keep it and run again." >&2; false; }; } &&
cp "$DB" "$BACKUP" &&
{ [ ! -e "$DB-wal" ] || cp "$DB-wal" "$BACKUP-wal"; } &&
npm install -g @openrig/cli@0.7.24 &&
rig daemon start --db "$DB"
```

A failure stops the following commands; fix it before continuing. Back up and install only after `rig daemon stop` prints `Daemon stopped`. If it reports no recorded target or doesn't confirm the stop, make sure the daemon is running on its original home and database, then run the whole block again; `daemon-shutdown.json`, `daemon.log` and `rig context get help` explain an unconfirmed stop.

This release adds four database migrations, which apply at the first start. Three are additive: `195_workflow_start_operations`, `196_queue_item_evidence_ref_roots` and `199_queue_items_native_permission_index`. The fourth, `179_community_harness_runtime_switches`, rebuilds the `seat_runtime_switches` table so it can hold a community harness's name, and keeps its rows. Keep the backup, because downgrading a migrated database is not established. Bundled `openrig` is 0.7.24; `openrig-core` is 0.1.40. A Codex seat left running across the upgrade may need a restart afterwards; see Known issues.

### Working with your team from your own conversation

With the openrig plugin installed in your own Claude Code or Codex (not a seat), work you hand over with its own return address (`--return-route auto`, or the MCP server's `returnRoute`) gives the team's questions, seat prompts and results a route back to that conversation, with their sender. Claude Code is woken when a turn ends; Codex gets a message queued for the thread. In Codex, hand work over with `rig queue create --return-route auto` in the shell: the MCP server's `returnRoute` doesn't reach Codex yet. A team seat's Claude Code permission prompt becomes a question there, and your answer reaches that exact prompt as Allow once or Deny, never a lasting permission change. Without an answer, Claude Code's own prompt carries on. The plugin's MCP server also keeps serving when the app starts before the daemon. ([#3964](https://github.com/mvschwarz/openrig/pull/3964), [#3969](https://github.com/mvschwarz/openrig/pull/3969), [#3920](https://github.com/mvschwarz/openrig/pull/3920))

### Topology, the TUI and the web UI

On a long-lived install, the TUI's Topology view opens even while the daemon is busy, and anything still loading shows as pending, never as empty. A wake pass on a daemon with many live seats now makes one query instead of one per seat, which the change's own measurement puts at removing stalls of seconds at about a hundred seats; it hasn't yet been confirmed over a long live run. In the web UI, seat cards show the model on its own line and name community runtimes, the hover toolbar copies a seat's full session name, and a feed card's seat tag opens the right seat. ([#3965](https://github.com/mvschwarz/openrig/pull/3965), [#3864](https://github.com/mvschwarz/openrig/pull/3864), [#3413](https://github.com/mvschwarz/openrig/pull/3413), [#3442](https://github.com/mvschwarz/openrig/pull/3442), [#3977](https://github.com/mvschwarz/openrig/pull/3977))

### New teams and the roster notice

When OpenRig records a new team's seats and edges, each agent that started gets one notice asking it to run `rig whoami` again. The notice says plainly that it's information, with nothing to claim, write or follow up, so agents don't take it as work, and the stuck-work sweep doesn't chase it. Refocus sets it aside when it settles a seat's mission. ([#3849](https://github.com/mvschwarz/openrig/pull/3849), [#3973](https://github.com/mvschwarz/openrig/pull/3973), [#3948](https://github.com/mvschwarz/openrig/pull/3948))

### Codex, Claude and community seats

`rig up`, `rig grow` and `rig seat set-permissions` warn when a Codex seat's sandbox can't reach `rig` or the OpenRig home, and say what breaks; nothing is refused. Sends reach a Claude seat whose input sits above a Remote Control status row. A restore applies the MCP and settings fragments a Claude seat's spec marks `on_restore: follow_source` before Claude resumes, and a fresh launch of an existing Claude seat reads today's selection of both kinds. On a handover, an agent exits through its own shutdown, so its SessionEnd hooks run. A seat can switch to an installed community harness and back: each switch starts a new conversation with a handover, and the harness's conversation is recorded so a later resume can reopen it. Its handover keeps its harness, and a daemon route reports its declared model and effort catalog. The Cursor example preset passes the seat's model. A resumed Claude seat no longer reads as partially restored when an identity sweep overlaps its check, and a stuck `git` can't hold up a seat's skills. ([#3923](https://github.com/mvschwarz/openrig/pull/3923), [#3925](https://github.com/mvschwarz/openrig/pull/3925), [#3710](https://github.com/mvschwarz/openrig/pull/3710), [#3921](https://github.com/mvschwarz/openrig/pull/3921), [#3860](https://github.com/mvschwarz/openrig/pull/3860), [#3955](https://github.com/mvschwarz/openrig/pull/3955), [#3959](https://github.com/mvschwarz/openrig/pull/3959), [#3597](https://github.com/mvschwarz/openrig/pull/3597), [#3960](https://github.com/mvschwarz/openrig/pull/3960), [#3897](https://github.com/mvschwarz/openrig/pull/3897))

### Restore and recovery

After a reboot, a seat with neither saved startup context nor a resume token waits for a decision (`awaitingDecision`) while the rest of its rig resumes, instead of the whole rig being left out. A seat whose tmux session is gone is no longer verified by a recycled pane, and a slow restore is no longer reported as back at its shell. When a seat's pane disappears, `rig ps` and `/healthz` show its background work as unknown, listing earlier-seen processes that still match. Refocus shows held and pending work as labelled context when nothing is in progress. ([#3863](https://github.com/mvschwarz/openrig/pull/3863), [#3843](https://github.com/mvschwarz/openrig/pull/3843), [#3859](https://github.com/mvschwarz/openrig/pull/3859), [#3821](https://github.com/mvschwarz/openrig/pull/3821))

### Queue and workflow

`rig workflow instantiate --operation-key <key>` records what a start created, so a retry recovers it and `rig workflow operation <key>` reads it back. `rig workflow watch` catches up on outcomes it missed while reconnecting, and workflow tables line up wide characters. A grouped wake names its blocker once, the stuck-work sweep stops filing findings to seats it can't reach, and `rig queue create` accepts an adopted seat's bare session name. `rig mcp token add --allow <object>:<actions>` issues an MCP token limited to the tools it names. ([#3847](https://github.com/mvschwarz/openrig/pull/3847), [#3940](https://github.com/mvschwarz/openrig/pull/3940), [#3854](https://github.com/mvschwarz/openrig/pull/3854), [#3899](https://github.com/mvschwarz/openrig/pull/3899), [#3531](https://github.com/mvschwarz/openrig/pull/3531), [#3804](https://github.com/mvschwarz/openrig/pull/3804), [#3922](https://github.com/mvschwarz/openrig/pull/3922))

Experimental and unsupported, as before: `rig network peers` and `rig network request` default to the calling seat and leave it out of its own peer list, and `rig whoami` names a seat's network binding. A hosted member's awaiting-pickup message says how often it has been checking in. The seat pool settles an add by its actual result and drains idle agents after a capture, but nothing arms a pool yet. ([#3961](https://github.com/mvschwarz/openrig/pull/3961), [#3929](https://github.com/mvschwarz/openrig/pull/3929), [#3931](https://github.com/mvschwarz/openrig/pull/3931), [#3906](https://github.com/mvschwarz/openrig/pull/3906), [#3942](https://github.com/mvschwarz/openrig/pull/3942), [#3819](https://github.com/mvschwarz/openrig/pull/3819))

### Terminal, Slack and tools

- Terminal: a Herdr tile gives its seat's size back however it closes, and focusing a tile fits its own seat to it. `rig terminal open <view> --provider orca` opens seats in an existing Orca workspace on macOS (experimental, opt-in). The daemon writes its Rex tile status as its own record, so an agent's own report in that pane stays. ([#3974](https://github.com/mvschwarz/openrig/pull/3974), [#3975](https://github.com/mvschwarz/openrig/pull/3975), [#3543](https://github.com/mvschwarz/openrig/pull/3543), [#3748](https://github.com/mvschwarz/openrig/pull/3748))
- Slack attaches a scoped grant's evidence file only from that grant's shared roots, and records where each inbound attachment came from beside it. ([#3952](https://github.com/mvschwarz/openrig/pull/3952), [#3914](https://github.com/mvschwarz/openrig/pull/3914))
- Docs: the ACP page shows how to add OpenRig as an agent in T3 Code and in Zed, and the packaged capability map teaches what 0.7.19 to 0.7.23 added. ([#3978](https://github.com/mvschwarz/openrig/pull/3978), [#3943](https://github.com/mvschwarz/openrig/pull/3943))
- Daemon routes read one host's attention (`?host=<id>`) and reader actions in pages, and a compaction trigger with `earlyAck: true` returns a Claude seat's admitted attempt ID. ([#3811](https://github.com/mvschwarz/openrig/pull/3811), [#3838](https://github.com/mvschwarz/openrig/pull/3838), [#3912](https://github.com/mvschwarz/openrig/pull/3912))
- Also: fixes for CRLF, commented-out and empty-header text in proof and scope files, a literal `|` or leading `:` in search terms and pack paths, impossible quiet-until dates, audit page order, health's ceremony checks, and `rig release surface-diff`. ([#3936](https://github.com/mvschwarz/openrig/pull/3936), [#3932](https://github.com/mvschwarz/openrig/pull/3932), [#3934](https://github.com/mvschwarz/openrig/pull/3934), [#3933](https://github.com/mvschwarz/openrig/pull/3933), [#3937](https://github.com/mvschwarz/openrig/pull/3937), [#3930](https://github.com/mvschwarz/openrig/pull/3930), [#3935](https://github.com/mvschwarz/openrig/pull/3935), [#3938](https://github.com/mvschwarz/openrig/pull/3938), [#3855](https://github.com/mvschwarz/openrig/pull/3855), [#3575](https://github.com/mvschwarz/openrig/pull/3575), [#3576](https://github.com/mvschwarz/openrig/pull/3576), [#3785](https://github.com/mvschwarz/openrig/pull/3785), [#3782](https://github.com/mvschwarz/openrig/pull/3782), [#3723](https://github.com/mvschwarz/openrig/pull/3723), [#3939](https://github.com/mvschwarz/openrig/pull/3939))

### Behaviour that changed

- A team Claude Code seat running `rig seat decide-permission` now asks its person first by default, as `rig seat set-permissions` does, so a seat can't approve its own waiting tool call. ([#3969](https://github.com/mvschwarz/openrig/pull/3969))
- A team Claude Code seat's permission prompt now also goes to a person through OpenRig, for up to a day: the person chosen for the seat (`rig seat set-permissions-to`), else the conversation that handed the seat its work, else the default person. A person sees it in the Feed and Steering, or through their connector. The prompt stays open in the seat's terminal meanwhile, and whichever answer comes first counts, as Allow once or Deny. Prompts that need the person's own input, such as `AskUserQuestion`, stay in the terminal. While the question is open, OpenRig holds its usual alert about the seat's waiting prompt; once it's decided, including by an agent acting on the person's words, the seat's next prompt alerts as usual. To keep a Claude Code seat's prompts in its terminal only, run `rig seat set-permissions-to <seat> --deny`; on a Claude Code seat that stops the question and refuses nothing. ([#3969](https://github.com/mvschwarz/openrig/pull/3969), [#4007](https://github.com/mvschwarz/openrig/pull/4007))
- `rig down` lets each agent exit through its own shutdown before it closes the terminals; `rig down --force` skips that. ([#3921](https://github.com/mvschwarz/openrig/pull/3921))
- `rig bundle create` no longer records the builder's host name and session in the bundle; `--include-builder-identity` records them. A private receipt is written beside the archive. ([#3950](https://github.com/mvschwarz/openrig/pull/3950))
- The full-transcript read and restore packets mask known credential shapes only (`rig transcript`, which reads the tail or searches, masks nothing, as before). Commit hashes and long paths stay visible, and an opaque secret with no known shape is no longer masked. ([#3837](https://github.com/mvschwarz/openrig/pull/3837))
- Staged launch files, Claude's restore packets and the CLI's compile cache move from the system temp folder to `$OPENRIG_HOME/run`. Old packets aren't swept. ([#3691](https://github.com/mvschwarz/openrig/pull/3691))
- With the daemon stopped, twenty more commands given `--json` print a JSON error on stdout instead of plain text on stderr, and still exit 1. ([#3853](https://github.com/mvschwarz/openrig/pull/3853))

### Known issues

- If a team Claude Code seat has overlapping permission requests for the same command, completion of the earlier call can withdraw the later question and incorrectly report that it was answered in the terminal. The later native prompt remains open; answer it in that seat's terminal. OpenRig's usual prompt alerts still apply.
- If you register yourself as OpenRig's default person, a seat's permission prompt on work that didn't come from your conversation, such as during its startup, goes to the Feed and Steering rather than to your conversation.
- A team seat can send its final result to the operator instead of your conversation; if a result seems late, ask your agent to check the team's progress.
- If you named a team Claude Code seat as `agents.operator_session`, that seat now gets a permission prompt when it settles a runner's permission request; answer it there. The default, the kernel operator, is unchanged.
- A Codex seat left running across the upgrade can have its OpenRig hooks turned off ("plugin contents changed; hook approval required") when the daemon updates `openrig-core` beneath it, so it misses refocus after compaction. `rig seat restart <seat> --keep-conversation` can refuse with `settings_drift` because the upgrade also changes the seat's instructions. In the tested two-seat Codex upgrade, `rig down <rig>` followed by `rig up <rig> --existing` restored the hooks and resumed both original conversations. This restarts the whole rig; finish its current work first.
- Bringing the team's work into your own Codex conversation hasn't been confirmed on a live Codex run yet. A backlog of several hundred tasks can fail to reach Codex on Linux, and a conversation open for over a week can stop being woken. If something doesn't arrive, ask your agent to list the tasks at its conversation's address.
- A team seat may say work it sent to your own conversation wasn't delivered when the plugin already brought it to you. If you've seen it, ignore that message.
- The Pi tool-selection recovery page links a community helper that's no longer available. Its other steps still apply.
- A `rig send` while Claude's `AskUserQuestion` dialog is open can become its answer.
- When a Codex seat's `config.toml` or `hooks.json` is a symbolic link, hook trust is recorded under the link's target, so hooks may need review again. With a linked `config.toml`, OpenRig can miss a setting that turns its hooks off and set them up anyway. Review hook prompts yourself.
- The tmux outage record is in memory, so a restart during a loss records it again.
- Only one earlier restore packet is kept aside while a new one builds.
- A percent `context-usage-threshold` doesn't fire for a Pi seat; use a token threshold.
- A return route doesn't guarantee a question's arrival.
- Nothing arms a seat pool yet: its storage, add and dispatch paths ship, but a `pool:` block starts no agents.

### Credits

Thanks to Danny, Duc, Edward Bowie, Hyein Cho, James B. Shields, James Poindexter, Jin Hyuk Jung (salbang), JUSHUANGHUI LI, Mike Schwarz, NIKHIL, NIKHILA, Roberto Campos, Samuel Smith, Vitalii, Wu Shuwen (dajiaohuang), Zach Rodgers, billbenetti, and w4rc0n. Their contributions also make the parallel test suites finish sooner and clean up after themselves.

## [0.7.23]

OpenRig 0.7.23 is a patch for teams that reach past one computer, and for recovery that says what it did. A seat connected to a hub can send requests to its peers there and get the answers back as local work. Codex seats explain sign-in and restart in place on a Mac. `rig start --last` names any rig it leaves out.

### Before you upgrade

Run the upgrade in the environment that owns your daemon, keeping the same `OPENRIG_HOME` (legacy `RIGGED_HOME`) if you set it. Stop the daemon, back up its database, install the patch, then restart it. Your agents keep running; do not use `rig down` for this upgrade.

If the daemon was started with `--db`, or with `OPENRIG_DB` (legacy `RIGGED_DB`) set differently from this shell, replace the `DB=` line below with that actual database path. Pass the same `--db "$DB"` to every `rig daemon start`, including recovery; `rig config get db.path` reads this shell's configuration, not the running daemon's launch arguments or environment.

```sh
DB="$(rig config get db.path)" &&
STOP="$(rig daemon stop)" && printf '%s\n' "$STOP" &&
{ printf '%s\n' "$STOP" | grep -qx 'Daemon stopped' || { echo "The stop wasn't confirmed clean; see below before continuing." >&2; false; }; } &&
BACKUP="$DB.before-0.7.23-$(date -u +%Y%m%dT%H%M%SZ)" &&
{ [ ! -e "$BACKUP" ] || { echo "$BACKUP already exists; keep it and run again." >&2; false; }; } &&
cp "$DB" "$BACKUP" &&
{ [ ! -e "$DB-wal" ] || cp "$DB-wal" "$BACKUP-wal"; } &&
npm install -g @openrig/cli@0.7.23 &&
rig daemon start --db "$DB"
```

A failure stops the following commands; fix it before continuing. Back up and install only after `rig daemon stop` prints `Daemon stopped`. If it reports no recorded target or doesn't confirm the stop, make sure the daemon is running on its original home and database, then run the whole block again; `daemon-shutdown.json`, `daemon.log` and `rig context get help` explain an unconfirmed stop.

This release adds twelve additive database migrations (`179_remote_control_observations` through `194_workflow_run_title`), which apply at the first start; coming from 0.7.19 or earlier, 0.7.20's three apply too. Keep the backup, because downgrading a migrated database is not established. Bundled `openrig` is 0.7.23; `openrig-core` is 0.1.37.

### Requests between connected teams

A seat connected to a hub can list its peers there with `rig network peers <binding-or-seat>`, and send one a request with `rig network request <binding-or-seat> <peer> --id <request-id> --body-file <path>`. The daemon reaches the hub as the seat's participant, so the agent never holds that token, and the answer comes back to a local queue item. A provider-managed binding can rotate its credential without changing identity and finish its removal after a local disconnect, retrying lost replies after a restart. Grant keys accept an opaque prefixed principal from the issuing service, and a new connection says when setup is still finishing. Like the rest of `rig network`, this is experimental and unsupported; use it at your own risk. ([#3686](https://github.com/mvschwarz/openrig/pull/3686), [#3816](https://github.com/mvschwarz/openrig/pull/3816), [#3740](https://github.com/mvschwarz/openrig/pull/3740), [#3725](https://github.com/mvschwarz/openrig/pull/3725), [#3754](https://github.com/mvschwarz/openrig/pull/3754))

### Codex and Claude seats

A Codex seat at the newer sign-in chooser reports that it needs signing in and tells the person to open its terminal. On a Mac, `rig seat restart <codex-seat> --keep-conversation` and `rig provider switch` now restart a Codex seat in place on its own conversation. A status line the person chose is read as the status line, a seat moved with `rig seat set-runtime` launches on its new runtime, and an idle Codex seat's permission alert reads its pane. ([#3808](https://github.com/mvschwarz/openrig/pull/3808), [#3840](https://github.com/mvschwarz/openrig/pull/3840), [#3803](https://github.com/mvschwarz/openrig/pull/3803), [#3807](https://github.com/mvschwarz/openrig/pull/3807), [#3713](https://github.com/mvschwarz/openrig/pull/3713))

For Claude, a foreground process alone no longer proves a resumed conversation, and the trust dialog is read from its first frame. A paste submits when a notice shares the paste-hint row, and a wrapped launch names a conflicting `claude` function or alias. Auth and billing stop failures raise attention with typed reasons, finished-turn prose above an idle prompt reads idle, and a seat's self-report follows it after `/rename`. ([#3712](https://github.com/mvschwarz/openrig/pull/3712), [#3518](https://github.com/mvschwarz/openrig/pull/3518), [#3724](https://github.com/mvschwarz/openrig/pull/3724), [#3747](https://github.com/mvschwarz/openrig/pull/3747), [#3596](https://github.com/mvschwarz/openrig/pull/3596), [#3545](https://github.com/mvschwarz/openrig/pull/3545), [#3605](https://github.com/mvschwarz/openrig/pull/3605))

### Restore and recovery

`rig start --last` names every rig it leaves out, and why. A restore that rolls a resume back tells the seat's owner, a recreated seat's checks and reports follow its live node, and a seat's continuity notice stays armed across `rig up --existing` and `rig seat launch --fresh`. Stopped seats survive unreadable tmux probes, a fresh launch reopens the terminal server over a stale socket, and the PreCompact hook builds a packet from the last 256 MB of a larger transcript and says what it covers. The docs show how to keep tmux experiments off the team's server and bring seats back if one ends it. ([#3823](https://github.com/mvschwarz/openrig/pull/3823), [#3714](https://github.com/mvschwarz/openrig/pull/3714), [#3813](https://github.com/mvschwarz/openrig/pull/3813), [#3706](https://github.com/mvschwarz/openrig/pull/3706), [#3588](https://github.com/mvschwarz/openrig/pull/3588), [#3715](https://github.com/mvschwarz/openrig/pull/3715), [#3471](https://github.com/mvschwarz/openrig/pull/3471), [#3798](https://github.com/mvschwarz/openrig/pull/3798), [#3786](https://github.com/mvschwarz/openrig/pull/3786), [#3589](https://github.com/mvschwarz/openrig/pull/3589), [#3718](https://github.com/mvschwarz/openrig/pull/3718), [#3832](https://github.com/mvschwarz/openrig/pull/3832), [#3796](https://github.com/mvschwarz/openrig/pull/3796))

### Queue and workflow

`rig queue relay-answer` lets an agent pass on a person's answer to the agent that asked; it's always shown as relayed. With `cold_start: true` on a pod or member, queued work for a dormant seat starts just that seat. Queue transfer exports `openrig.queue-transfer/v2` and stages an import for review. Run titles show on queue packets, workflow steps take an optional label, and same-role handoffs get advice and `next_owner: same_as_previous`. `rig queue list` says when it cut a page. A usage-limit blocker releases its dependents at its wake time, a draft-held wake retries when the seat goes idle, and refused creates are recorded in the event log. ([#3539](https://github.com/mvschwarz/openrig/pull/3539), [#3173](https://github.com/mvschwarz/openrig/pull/3173), [#3762](https://github.com/mvschwarz/openrig/pull/3762), [#3776](https://github.com/mvschwarz/openrig/pull/3776), [#3846](https://github.com/mvschwarz/openrig/pull/3846), [#3812](https://github.com/mvschwarz/openrig/pull/3812), [#3764](https://github.com/mvschwarz/openrig/pull/3764), [#3595](https://github.com/mvschwarz/openrig/pull/3595), [#3711](https://github.com/mvschwarz/openrig/pull/3711), [#3563](https://github.com/mvschwarz/openrig/pull/3563), [#3580](https://github.com/mvschwarz/openrig/pull/3580), [#3790](https://github.com/mvschwarz/openrig/pull/3790), [#3773](https://github.com/mvschwarz/openrig/pull/3773), [#3802](https://github.com/mvschwarz/openrig/pull/3802), [#3770](https://github.com/mvschwarz/openrig/pull/3770), [#3818](https://github.com/mvschwarz/openrig/pull/3818))

### Seat pools and opt-in controls

The seat pool's add, whole-rig hold and dispatch paths are in place, but nothing arms a pool yet (see Known issues). Opt-in `keep_alive` relaunches a seat that falls. Also opt-in: seat grouping beneath `openrigseats.slice`, a per-rig onboarding pack override, a trace of state-changing requests, and `daemon.start_readiness_wait_seconds`, with docs for running the daemon under a supervisor. ([#3810](https://github.com/mvschwarz/openrig/pull/3810), [#3771](https://github.com/mvschwarz/openrig/pull/3771), [#3494](https://github.com/mvschwarz/openrig/pull/3494), [#3495](https://github.com/mvschwarz/openrig/pull/3495), [#3424](https://github.com/mvschwarz/openrig/pull/3424), [#3568](https://github.com/mvschwarz/openrig/pull/3568), [#3789](https://github.com/mvschwarz/openrig/pull/3789), [#3720](https://github.com/mvschwarz/openrig/pull/3720), [#3660](https://github.com/mvschwarz/openrig/pull/3660), [#3661](https://github.com/mvschwarz/openrig/pull/3661))

### Terminal, TUI, Slack and tools

- Terminal: a browser viewer can learn the pane's size with `?geometry=1`, Herdr views open once and keep agents at their own size, and undelivered WebSocket input is reported. ([#3775](https://github.com/mvschwarz/openrig/pull/3775), [#3801](https://github.com/mvschwarz/openrig/pull/3801), [#3752](https://github.com/mvschwarz/openrig/pull/3752))
- TUI and Slack: a Feed row jumps to the seat that raised it, the reply composer follows the caret, and Slack links HTTPS evidence and bounds status text. ([#3769](https://github.com/mvschwarz/openrig/pull/3769), [#3763](https://github.com/mvschwarz/openrig/pull/3763), [#3684](https://github.com/mvschwarz/openrig/pull/3684), [b712401](https://github.com/mvschwarz/openrig/commit/b71240148d7f02024cf97dc3cd90f675ca5f9da0))
- MCP and ACP: endpoints carry instructions and static resources and resolve callers through an embedding authority, and explicit ACP agent commands run. ([#3805](https://github.com/mvschwarz/openrig/pull/3805), [#3787](https://github.com/mvschwarz/openrig/pull/3787), [#3806](https://github.com/mvschwarz/openrig/pull/3806), [eebad65](https://github.com/mvschwarz/openrig/commit/eebad654be63a2721bfa937b6e1494497bca02c8))
- Faster reads: a request's related rows, delegated-decision and lineage reads, the fleet rollup, slice listings and `rig ps` do less work. ([#3730](https://github.com/mvschwarz/openrig/pull/3730), [#3734](https://github.com/mvschwarz/openrig/pull/3734), [#3735](https://github.com/mvschwarz/openrig/pull/3735), [#3736](https://github.com/mvschwarz/openrig/pull/3736), [#3700](https://github.com/mvschwarz/openrig/pull/3700), [#3733](https://github.com/mvschwarz/openrig/pull/3733))
- Install and data: a fresh install pins a compatible `@hono/node-ws`, the CLI reports the Node 22.14 minimum consistently, migrations record what they applied, transcripts and the event stream recover from partial lines and rollbacks, the VPS bootstrap verifies its installers, and a daemon start archives a reservation from this boot once its launcher and child are both gone. ([#3742](https://github.com/mvschwarz/openrig/pull/3742), [#3822](https://github.com/mvschwarz/openrig/pull/3822), [#3384](https://github.com/mvschwarz/openrig/pull/3384), [#3826](https://github.com/mvschwarz/openrig/pull/3826), [#3824](https://github.com/mvschwarz/openrig/pull/3824), [#3795](https://github.com/mvschwarz/openrig/pull/3795), [#3658](https://github.com/mvschwarz/openrig/pull/3658))
- Also: `rig scope slice create --execution-depends-on` writes the build-order edges readiness reads, held messages retire without a seat identity, terminal mission views resolve through the project catalog, progress files ignore commented-out headings, and the docs clarify daemon bearer-token boundaries. ([#3618](https://github.com/mvschwarz/openrig/pull/3618), [#3729](https://github.com/mvschwarz/openrig/pull/3729), [#3613](https://github.com/mvschwarz/openrig/pull/3613), [#3522](https://github.com/mvschwarz/openrig/pull/3522), [#3745](https://github.com/mvschwarz/openrig/pull/3745))

### Behaviour that changed

- `rig start --last` lists the rigs it leaves out (`leftOut` in `--json`) with each one's reason; left-out rigs don't change its exit code. ([#3823](https://github.com/mvschwarz/openrig/pull/3823))
- Adding a person whose id a seat already uses prints a warning; the person is still added. ([#3690](https://github.com/mvschwarz/openrig/pull/3690))

### Known issues

- After a reboot, a rig with a seat that has neither saved startup context nor a resume token is left out of `rig start --last`; the output names it and why.
- A seat whose tmux session is gone can read as running if its pane id is reused, and a slow restore of a seat's original conversation can report the wrong outcome. Check the seat's screen with `rig capture`.
- A `rig send` while Claude's `AskUserQuestion` dialog is open can become its answer.
- The fixes for a paste left unsubmitted when a Claude notice shares the row under the input ([#3724](https://github.com/mvschwarz/openrig/pull/3724)) and for an idle Codex seat reading as waiting on a permission ([#3713](https://github.com/mvschwarz/openrig/pull/3713)) haven't been confirmed on an installed release yet. If you still see either, check the seat's screen with `rig capture`.
- When a Codex seat's `config.toml` or `hooks.json` is a symbolic link, hook trust is recorded under the link's target, so hooks may need review again. With a linked `config.toml`, OpenRig can miss a setting that turns its hooks off and set them up anyway. Review hook prompts yourself.
- The tmux outage record is in memory, so a restart during a loss records it again.
- Only one earlier restore packet is kept aside while a new one builds.
- A percent `context-usage-threshold` doesn't fire for a Pi seat; use a token threshold.
- A return route doesn't guarantee a question's arrival.
- Nothing arms a seat pool yet: its storage, add and dispatch paths ship, but a `pool:` block starts no agents.

### Credits

Thanks to Dery Ferdika, Devulapalli Naga Sri Vaishnavi, Edward Bowie, Evgeny Zotov, Leon.C, Mike Schwarz, NIKHILA, Roberto Campos, Wu Shuwen (dajiaohuang), billbenetti, bobbiejaxn, and w4rc0n. Their contributions also run the Linux seat-environment check on every merge to main and pin the two redaction pattern lists to each other.

## [0.7.22]

OpenRig 0.7.22 is a patch for a useful first result, responsive coordination and state that tells the truth: a person's agent can wait for its task's answer, several slow daemon reads do less work, and more status reads unknown instead of guessing.

### Before you upgrade

Run the upgrade in the environment that owns your daemon, keeping the same `OPENRIG_HOME` (legacy `RIGGED_HOME`) if you set it. Stop the daemon, back up its database, install the patch, then restart it. Your agents keep running; do not use `rig down` for this upgrade.

If the daemon was started with `--db`, or with `OPENRIG_DB` (legacy `RIGGED_DB`) set differently from this shell, replace the `DB=` line below with that actual database path. Pass the same `--db "$DB"` to every `rig daemon start`, including recovery; `rig config get db.path` reads this shell's configuration, not the running daemon's launch arguments or environment.

```sh
DB="$(rig config get db.path)" &&
STOP="$(rig daemon stop)" && printf '%s\n' "$STOP" &&
{ printf '%s\n' "$STOP" | grep -qx 'Daemon stopped' || { echo "The stop wasn't confirmed clean; see below before continuing." >&2; false; }; } &&
BACKUP="$DB.before-0.7.22-$(date -u +%Y%m%dT%H%M%SZ)" &&
{ [ ! -e "$BACKUP" ] || { echo "$BACKUP already exists; keep it and run again." >&2; false; }; } &&
cp "$DB" "$BACKUP" &&
{ [ ! -e "$DB-wal" ] || cp "$DB-wal" "$BACKUP-wal"; } &&
npm install -g @openrig/cli@0.7.22 &&
rig daemon start --db "$DB"
```

A failure stops the following commands; fix it before continuing. Back up and install only after `rig daemon stop` prints the line `Daemon stopped`: that is the stop outcome that confirms a clean shutdown. Its other success line, “No daemon target recorded; listener refused. Nothing to stop; prior drain not certified.”, means this stop has no recorded target. It does not prove that no daemon exists or that the last one shut down cleanly. A `Daemon stopped` from `rig daemon status` does not confirm a clean shutdown either.

If the stop failed or had no recorded target, make sure the daemon is running on its original home and database (start it with `rig daemon start --db "$DB"` if `rig daemon status` does not say it is running), then run the whole block again. If the stop is still unconfirmed, use `daemon-shutdown.json` and `daemon.log` in your OpenRig home, together with `rig context get help`, to resolve the reported problem before retrying. Do not continue to the backup or install on an unconfirmed stop.

A clean stop after restarting confirms only the new daemon’s shutdown, not whether earlier unfinished actions completed. Each stop replaces `daemon-shutdown.json`; look in `daemon.log` for earlier shutdown failures.

This release adds no database migration. Coming from 0.7.19 or earlier, 0.7.20's three additive migrations (`176_node_statusline_throttle`, `177_workflow_bound_pod` and `178_seat_pool`) apply at the first start; keep the backup, because downgrading a migrated database is not established. Bundled `openrig` is 0.7.22; `openrig-core` is 0.1.36.

### A person's agent and first answers

The `rigs` skill tells a person's agent to wait in the background for its task and hand on the goal row itself, and a new task without a return route inherits the route of the one routed task its creator holds. This ships guidance and a route, not a measured change in agent behaviour. `rig_queue_show` takes an optional `waitSeconds`. `rig mcp token add … --person <entity_id>` lets a token-file grant answer that person's questions through the existing optional MCP connection. ([#3656](https://github.com/mvschwarz/openrig/pull/3656), [#3655](https://github.com/mvschwarz/openrig/pull/3655), [#3526](https://github.com/mvschwarz/openrig/pull/3526), [#3527](https://github.com/mvschwarz/openrig/pull/3527))

`rig_team` shows network participants as remote, the project list includes declared rigs, and an ESM host can import `@openrig/cli/mcp.js`. ([#3672](https://github.com/mvschwarz/openrig/pull/3672), [#3671](https://github.com/mvschwarz/openrig/pull/3671), [#3682](https://github.com/mvschwarz/openrig/pull/3682))

### Responsive coordination

Queue list pages name handed-off rows' successors in one batched read, the stuck sweep reads successors from a bounded range, `/api/ps` folds only the rigs it returns, and completing a mission skips rebuilding the slice listing. These narrow particular slow reads; they aren't a release-wide speed-up. The slow-operation log names eight full queue scans still on the main thread; that shows where reads block and doesn't fix them. ([#3666](https://github.com/mvschwarz/openrig/pull/3666), [#3689](https://github.com/mvschwarz/openrig/pull/3689), [#3646](https://github.com/mvschwarz/openrig/pull/3646), [#3356](https://github.com/mvschwarz/openrig/pull/3356), [#3687](https://github.com/mvschwarz/openrig/pull/3687))

`rig up --timeout <seconds>` sets the CLI's wait and a remote timeout reads unknown; the daemon's own start budget is unchanged. `rig start --concurrency N` runs up to N restores at once (default one). `daemon.identity_poll_interval_ms` sets the identity check's cadence. ([#3608](https://github.com/mvschwarz/openrig/pull/3608), [#3336](https://github.com/mvschwarz/openrig/pull/3336), [#3648](https://github.com/mvschwarz/openrig/pull/3648))

### State that tells the truth

A seat at its usage limit reads unknown with its reported reset, never working; this reports the limit and doesn't recover the account. Readiness counts active work, TUI lines with no source read not applicable, and an unchanged judge list keeps judgments current. ([#3510](https://github.com/mvschwarz/openrig/pull/3510), [#3620](https://github.com/mvschwarz/openrig/pull/3620), [#3624](https://github.com/mvschwarz/openrig/pull/3624), [#3629](https://github.com/mvschwarz/openrig/pull/3629))

`rig stream show` names an item's intake row, `rig up` names seats that failed to launch, and a daemon that can't bind exits with one `OPENRIG_LISTEN_FAILED` line (code 69). `rig send` notes a seat's waiting permission or MCP elicitation request without holding the send. Watchdog status, handover recaps and package installs report more exactly. ([#3639](https://github.com/mvschwarz/openrig/pull/3639), [#3477](https://github.com/mvschwarz/openrig/pull/3477), [#3612](https://github.com/mvschwarz/openrig/pull/3612), [#3659](https://github.com/mvschwarz/openrig/pull/3659), [#3657](https://github.com/mvschwarz/openrig/pull/3657), [#3570](https://github.com/mvschwarz/openrig/pull/3570), [#3653](https://github.com/mvschwarz/openrig/pull/3653), [#3676](https://github.com/mvschwarz/openrig/pull/3676), [#3692](https://github.com/mvschwarz/openrig/pull/3692))

### Recovery and seats

A restore packet that outlives the PreCompact hook's wait is built in the background; meanwhile the earlier packet is kept aside, not delivered. Transcripts past 512 MB get a packet. Restore notices for a parentless seat go to the person. An open permission alert can try waking its owner again when it observes a new prompt. This change is source-tested; installed prompt-episode behavior has not been verified. ([#3709](https://github.com/mvschwarz/openrig/pull/3709), [#3582](https://github.com/mvschwarz/openrig/pull/3582), [#3640](https://github.com/mvschwarz/openrig/pull/3640), [#3650](https://github.com/mvschwarz/openrig/pull/3650), [#3678](https://github.com/mvschwarz/openrig/pull/3678), [#3680](https://github.com/mvschwarz/openrig/pull/3680), [#3611](https://github.com/mvschwarz/openrig/pull/3611))

A Codex restart preview no longer writes `config.toml`, and Codex's activity hook survives a Node install move. Pi and OMP seats read recovered only when their checks agree and raise attention on a refused prompt. Large Claude settings use a private settings file, and snapshots find a rig by name. ([#3707](https://github.com/mvschwarz/openrig/pull/3707), [#3610](https://github.com/mvschwarz/openrig/pull/3610), [#3564](https://github.com/mvschwarz/openrig/pull/3564), [#3603](https://github.com/mvschwarz/openrig/pull/3603), [#3630](https://github.com/mvschwarz/openrig/pull/3630), [#3622](https://github.com/mvschwarz/openrig/pull/3622), [#3532](https://github.com/mvschwarz/openrig/pull/3532), [#2892](https://github.com/mvschwarz/openrig/pull/2892), [#3566](https://github.com/mvschwarz/openrig/pull/3566), [#3476](https://github.com/mvschwarz/openrig/pull/3476))

### Queue, Slack, terminal and tools

- Queue: `rig queue update --expect-state` checks state inside the update (older daemons ignore it); workflow abort, sweeps, wakes and reminders handle more edge cases. ([#3567](https://github.com/mvschwarz/openrig/pull/3567), [#3662](https://github.com/mvschwarz/openrig/pull/3662), [#3609](https://github.com/mvschwarz/openrig/pull/3609), [#3541](https://github.com/mvschwarz/openrig/pull/3541), [#3623](https://github.com/mvschwarz/openrig/pull/3623), [#3651](https://github.com/mvschwarz/openrig/pull/3651), [#3647](https://github.com/mvschwarz/openrig/pull/3647), [#3481](https://github.com/mvschwarz/openrig/pull/3481), [#3594](https://github.com/mvschwarz/openrig/pull/3594), [#3174](https://github.com/mvschwarz/openrig/pull/3174))
- Slack: direct-ask closes record who answered, settled cards show labels as written, and repeated notices edit one post. ([#3644](https://github.com/mvschwarz/openrig/pull/3644), [#3577](https://github.com/mvschwarz/openrig/pull/3577), [#3397](https://github.com/mvschwarz/openrig/pull/3397))
- Terminal: Source tests cover ignoring stale tmux-probe results after newer state arrives; installed outage and recovery behavior has not been verified. tmux 3.4 keeps OpenRig's panes, Herdr views recover after a restart, and the TUI seat page offers run ▸. ([#3493](https://github.com/mvschwarz/openrig/pull/3493), [#3514](https://github.com/mvschwarz/openrig/pull/3514), [#3371](https://github.com/mvschwarz/openrig/pull/3371), [#3501](https://github.com/mvschwarz/openrig/pull/3501), [#3641](https://github.com/mvschwarz/openrig/pull/3641), [#3380](https://github.com/mvschwarz/openrig/pull/3380))
- Tools and docs: sandbox proxies are honoured, frontmatter, Git context and bundle links handle edge cases, `tar` is past an advisory range, and the reference gains four topics. ([#3557](https://github.com/mvschwarz/openrig/pull/3557), [#3294](https://github.com/mvschwarz/openrig/pull/3294), [#3695](https://github.com/mvschwarz/openrig/pull/3695), [#3696](https://github.com/mvschwarz/openrig/pull/3696), [#3694](https://github.com/mvschwarz/openrig/pull/3694), [#3381](https://github.com/mvschwarz/openrig/pull/3381), [#3607](https://github.com/mvschwarz/openrig/pull/3607), [#3626](https://github.com/mvschwarz/openrig/pull/3626), [#3627](https://github.com/mvschwarz/openrig/pull/3627), [#3619](https://github.com/mvschwarz/openrig/pull/3619))

### Seat pools

The seat pool still has no on-switch. A stored launch warns once about an unusable `pool:` block, the planner reports `max_reached` though nothing calls it, and the docs name which commands leave pool agents out. ([#3559](https://github.com/mvschwarz/openrig/pull/3559), [#3652](https://github.com/mvschwarz/openrig/pull/3652), [#3632](https://github.com/mvschwarz/openrig/pull/3632))

### Known limits

- A restore or `rig start` can label a Claude seat `resumed` before its conversation is confirmed, and a send can land on Claude's trust dialog. Check the seat's screen; a fix has merged for a later release.
- A `rig send` while Claude's `AskUserQuestion` dialog is open can become its answer (seen on Claude Code 2.1.322 and 2.1.323).
- A paste can stay unsubmitted when a Claude notice shares the paste-hint row, and an idle Codex seat can keep reading as waiting on a permission. Fixes have merged for a later release; check the screen.
- When a Codex seat's `config.toml` or `hooks.json` is a symbolic link, hook trust is recorded under the link's target, as in 0.7.21, so hooks may need review again. With a linked `config.toml`, OpenRig can miss a setting that turns its hooks off and set them up anyway. Review hook prompts yourself.
- The tmux outage record is in memory, so a restart during a loss records it again.
- Only one earlier restore packet is kept aside while a new one builds, and two close builds can briefly leave the older marker; the newer packet is delivered.
- A percent `context-usage-threshold` doesn't fire for a Pi seat; use a token threshold.
- From 0.7.19 or earlier, the seat pool's storage applies though nothing arms a pool.
- A return route doesn't guarantee a question's arrival.
- A fresh npm install can print a peer-dependency warning for @hono/node-ws and leave npm ls reporting an invalid dependency graph. The default daemon start and terminal WebSocket round trip worked in the tested installation.

### Credits

Thanks to Aschenbath, Dery Ferdika, Edward Bowie, Evgeny Zotov, JUSHUANGHUI LI, James B. Shields, Mike Schwarz, NIKHILA, Roberto Campos, Wu Shuwen, billbenetti, and ziadeh. Their contributions also keep test daemons off the default port and let a contributor's checkout install under npm 12.

## [0.7.21]

OpenRig 0.7.21 is a patch of ordinary team fixes. An agent can find a team's declared entry point when the team has no single lead. The daemon narrows one source of stalls when reading a mission's execution view. A seat pool's agents stay out of exports, and a bad pool block is named where you will see it. A Pi seat's posted usage feeds the context lane. It also fixes a run of smaller daemon, CLI, terminal, scope and skill problems.

### Before you upgrade

Run the upgrade in the environment that owns your daemon, keeping the same `OPENRIG_HOME` (legacy `RIGGED_HOME`) if you set it. Stop the daemon, back up its database, install the patch, then restart it. Your agents keep running; do not use `rig down` for this upgrade.

If the daemon was started with `--db`, or with `OPENRIG_DB` (legacy `RIGGED_DB`) set differently from this shell, replace the `DB=` line below with that actual database path. Pass the same `--db "$DB"` to every `rig daemon start`, including recovery; `rig config get db.path` reads this shell's configuration, not the running daemon's launch arguments or environment.

```sh
DB="$(rig config get db.path)" &&
STOP="$(rig daemon stop)" && printf '%s\n' "$STOP" &&
{ printf '%s\n' "$STOP" | grep -qx 'Daemon stopped' || { echo "The stop wasn't confirmed clean; see below before continuing." >&2; false; }; } &&
BACKUP="$DB.before-0.7.21-$(date -u +%Y%m%dT%H%M%SZ)" &&
{ [ ! -e "$BACKUP" ] || { echo "$BACKUP already exists; keep it and run again." >&2; false; }; } &&
cp "$DB" "$BACKUP" &&
{ [ ! -e "$DB-wal" ] || cp "$DB-wal" "$BACKUP-wal"; } &&
npm install -g @openrig/cli@0.7.21 &&
rig daemon start --db "$DB"
```

A failure stops the following commands; fix it before continuing. Back up and install only after `rig daemon stop` prints the line `Daemon stopped`: that is the stop outcome that confirms a clean shutdown. Its other success line, “No daemon target recorded; listener refused. Nothing to stop; prior drain not certified.”, means this stop has no recorded target. It does not prove that no daemon exists or that the last one shut down cleanly. A `Daemon stopped` from `rig daemon status` does not confirm a clean shutdown either.

If the stop failed or had no recorded target, make sure the daemon is running on its original home and database (start it with `rig daemon start --db "$DB"` if `rig daemon status` does not say it is running), then run the whole block again. If the stop is still unconfirmed, use `daemon-shutdown.json` and `daemon.log` in your OpenRig home, together with `rig context get help`, to resolve the reported problem before retrying. Do not continue to the backup or install on an unconfirmed stop.

A clean stop after restarting confirms only the new daemon’s shutdown, not whether earlier unfinished actions completed. Each stop replaces `daemon-shutdown.json`; look in `daemon.log` for earlier shutdown failures.

This release adds no database migration. Coming from 0.7.19 or earlier, 0.7.20's three additive migrations (`176_node_statusline_throttle`, `177_workflow_bound_pod` and `178_seat_pool`) apply at the first start; keep the backup, because downgrading a migrated database is not established. Bundled `openrig` is 0.7.21; `openrig-core` is 0.1.35.

### Teams and a person's agent

A roster entry can declare `lead_of`, a team name. When the daemon names no single lead for a rig (no `delegates_to` root, several, or one without a session) and exactly one entry in the rig declares a team, `rig_team` reports that entry as the rig's lead, marked declared, with its team and a note that it is that team's entry point and doesn't manage the network or its other participants. Two or more declarations give no lead, and the note names them; the same seat and team declared in two rosters counts once, and one seat declaring two teams counts as two. This tells an agent where to hand a team's work; nothing routes work automatically. ([#3593](https://github.com/mvschwarz/openrig/pull/3593), [#3606](https://github.com/mvschwarz/openrig/pull/3606))

When `rig attach --self` receives an HTTP error from the daemon, the CLI's text output keeps the error and adds one line naming the unjoined route: `rig queue create --destination <seat> --return-route auto --summary "<the goal>" --body-file <file>`. With `--json`, it prints the daemon's result instead, without that added line. The `rigs` skill says to take that route when the attach fails, names the fewer-prompts route in its top rules, and says what to do when the person's own app refuses a relay: tell them what was refused and why, let them choose, and don't retry another way. This release ships that guidance; it doesn't claim a measured change in how agents behave. ([#3569](https://github.com/mvschwarz/openrig/pull/3569), [#3574](https://github.com/mvschwarz/openrig/pull/3574))

`rig gateway human add` for a person with no connector binding says that they are reached only in the TUI's Feed and Steering until a binding is added, and names the command that adds one. ([#3590](https://github.com/mvschwarz/openrig/pull/3590))

### Queue work

A stuck-sweep finding says it is a diagnostic about its row, not a second assignment: act on the row, and the sweep closes the finding once the row is no longer stuck. The `queue-handoff` skill says tags can be added to a row later with `rig queue tag`, and that a receiver adds its own team's scope tags to a row it owns. ([#3591](https://github.com/mvschwarz/openrig/pull/3591), [#3581](https://github.com/mvschwarz/openrig/pull/3581), [#3599](https://github.com/mvschwarz/openrig/pull/3599))

An explicitly held seat that has never launched, with no assigned work, session, error or recorded launch or restore, reads as planned capacity: it stays visibly held, but no longer marks an otherwise running rig degraded or adds an attention item. A problem written only into such a seat's hold reason no longer adds attention. ([#3538](https://github.com/mvschwarz/openrig/pull/3538))

### Daemon

On a file-backed WAL database, when the main connection is not already in a transaction, a mission's execution view reads its candidates in size-adjusted windows, yielding between them and checking whether the caller has disconnected. The queue is scanned once instead of twice; the stuck sweep's candidate read uses the same conditional pacing. The time target is a soft bound: opening the database, native I/O or processing a large row can still block. Other database modes and calls inside a transaction retain the synchronous read. This narrows one source of daemon stalls; it isn't a cure for every stall or a release-wide speed-up. ([#3558](https://github.com/mvschwarz/openrig/pull/3558))

The daemon's writable SQLite connection keeps temporary storage in memory, so a sandbox whose temp directory refuses writes no longer fails nested writes inside a transaction. Large temporary structures may use more memory. ([#3486](https://github.com/mvschwarz/openrig/pull/3486))

A Pi seat that posts usage facts feeds the context lane: `rig usage top`, `rig ps` and a token `context-usage-threshold` watchdog see it as they see Claude and Codex seats. A relaunched Pi seat reads unknown until its new session's first post. ([#3244](https://github.com/mvschwarz/openrig/pull/3244))

### Seat pools

`rig spec export` leaves a seat pool's agents out and writes the model member with its pool block; an edge that touches a pool agent is left out and named in a "Not carried" line. `rig bundle create` no longer refuses a pooled rig for drift without `--allow-drift`; real drift still refuses. A bad `pool:` block shows its advisory in the warnings you see on preflight, import, launch, `rig expand` and the other paths, and a pod bundle drops a malformed block with a warning instead of failing. The seat pool stays off: nothing arms or dispatches a pool. ([#3546](https://github.com/mvschwarz/openrig/pull/3546), [#3547](https://github.com/mvschwarz/openrig/pull/3547))

### Terminal, scope and reference

Herdr tiles opened by OpenRig 0.7.5 through 0.7.9 keep a fixed size. Opening a Herdr view no longer reuses such a workspace as current, and names the command that closes one. ([#3560](https://github.com/mvschwarz/openrig/pull/3560))

A project nested in another project's workspace can set `scope.idPrefix` in its `project.yaml` (two or three uppercase letters) so its mission and slice ids stop repeating the enclosing project's; unset keeps `OPR`. Creating a mission with an id the enclosing project already uses names the mission that holds it. ([#3583](https://github.com/mvschwarz/openrig/pull/3583))

The reference lists 0.7.20's new flags and shows `rig seat set-statusline-throttle` with its required `--reason`. Project-selection hints name only options their command accepts. "Writing a daemon client" gains a companion-app recipe over the existing Core app job. ([#3550](https://github.com/mvschwarz/openrig/pull/3550), [#3552](https://github.com/mvschwarz/openrig/pull/3552), [#3592](https://github.com/mvschwarz/openrig/pull/3592))

### Known limits

- Successive permission prompts at one seat can stay on one open alert without a fresh wake for each new prompt. A fix is in review. Check a seat that has stopped at a permission prompt before assuming its alert is current.
- While a tmux server is gone, a stale probe observation can still release or reapply the delivery hold. Later observations correct it, with no guaranteed recovery time. The outage record is in memory, so a daemon restarted during a loss records it again.
- A restore or `rig start` can label a Claude seat `resumed` before its conversation is confirmed, including when Claude reports that no conversation was found. A send can still land on Claude's workspace trust dialog. Check the seat's screen after a restore or start before relying on it.
- A `rig send` message sent while Claude's `AskUserQuestion` dialog is open can become the answer to that question. This was observed on Claude Code 2.1.322 and 2.1.323 with OpenRig 0.7.19 and 0.7.20; nothing in this release changes it.
- When a Codex seat's `config.toml` or `hooks.json` is a symbolic link, OpenRig records its hook trust under the link's target, as in 0.7.20, so such a seat may be asked to review hooks again. With a linked `config.toml`, OpenRig can also miss a setting stored for it that turns OpenRig's hooks off, and set those hooks up anyway. Review any hook prompt yourself; don't treat this upgrade as prior consent.
- A percent `context-usage-threshold` doesn't fire for a Pi seat; use a token threshold.
- The seat pool's storage applies on upgrade even though nothing arms a pool.
- A return route records where questions should go; it doesn't guarantee arrival. Choice prompts and other hosts keep their own paths.

### Credits

Thanks to Evgeny Zotov, Mike Schwarz, Roberto Campos, Wu Shuwen, and billbenetti. Their contributions also improve the tmux-server tests' fixture root and the grouped native-input waits in tests.

## [0.7.20]

OpenRig 0.7.20 tells a person's own agent the consent rules first and where a handed-over task's result is, holds automatic delivery while a seat's tmux server is gone, and, when a parked row's wake is refused at a Claude seat's usage limit, retries it at the stated reset. It also lets a workflow instance stay on one pod, adds an opt-in Claude status-line throttle, and fixes a run of smaller CLI, TUI, scope and workflow problems.

### Before you upgrade

Run the upgrade in the environment that owns your daemon, keeping the same `OPENRIG_HOME` (legacy `RIGGED_HOME`) if you set it. Stop the daemon, back up its database, install the patch, then restart it. Your agents keep running; do not use `rig down` for this upgrade.

If the daemon was started with `--db`, or with `OPENRIG_DB` (legacy `RIGGED_DB`) set differently from this shell, replace the `DB=` line below with that actual database path. Pass the same `--db "$DB"` to every `rig daemon start`, including recovery; `rig config get db.path` reads this shell's configuration, not the running daemon's launch arguments or environment.

```sh
DB="$(rig config get db.path)" &&
STOP="$(rig daemon stop)" && printf '%s\n' "$STOP" &&
{ printf '%s\n' "$STOP" | grep -qx 'Daemon stopped' || { echo "The stop wasn't confirmed clean; see below before continuing." >&2; false; }; } &&
BACKUP="$DB.before-0.7.20-$(date -u +%Y%m%dT%H%M%SZ)" &&
{ [ ! -e "$BACKUP" ] || { echo "$BACKUP already exists; keep it and run again." >&2; false; }; } &&
cp "$DB" "$BACKUP" &&
{ [ ! -e "$DB-wal" ] || cp "$DB-wal" "$BACKUP-wal"; } &&
npm install -g @openrig/cli@0.7.20 &&
rig daemon start --db "$DB"
```

A failure stops the following commands; fix it before continuing. Back up and install only after `rig daemon stop` prints the line `Daemon stopped`: that is the stop outcome that confirms a clean shutdown. Its other success line, “No daemon target recorded; listener refused. Nothing to stop; prior drain not certified.”, means this stop has no recorded target. It does not prove that no daemon exists or that the last one shut down cleanly. A `Daemon stopped` from `rig daemon status` does not confirm a clean shutdown either.

If the stop failed or had no recorded target, make sure the daemon is running on its original home and database (start it with `rig daemon start --db "$DB"` if `rig daemon status` does not say it is running), then run the whole block again. If the stop is still unconfirmed, use `daemon-shutdown.json` and `daemon.log` in your OpenRig home, together with `rig context get help`, to resolve the reported problem before retrying. Do not continue to the backup or install on an unconfirmed stop.

A clean stop after restarting confirms only the new daemon’s shutdown, not whether earlier unfinished actions completed. Each stop replaces `daemon-shutdown.json`; look in `daemon.log` for earlier shutdown failures.

Three additive migrations apply at the first start: `176_node_statusline_throttle` (the status-line throttle setting), `177_workflow_bound_pod` (a workflow instance's pod) and `178_seat_pool` (the seat pool's storage). Migration 178 applies whether or not you declare a pool. Keep the backup: downgrading the migrated database to 0.7.19 is not established. Bundled `openrig` is 0.7.20; `openrig-core` is 0.1.34.

### A person's own agent

The `rigs` skill opens with the consent rules an agent must hold from its first handoff, even if it reads nothing else, and points to step 2 for the full rules. It hands work over with a return route: most of the team's questions come back to the person's conversation, and the result is in the handed-over task's resolution, which the agent reads with `rig queue show <id> --full`. This release ships that guidance; it doesn't claim a measured change in how agents behave. `rig setup`'s next steps and the install reference say the same. ([#3500](https://github.com/mvschwarz/openrig/pull/3500))

The `openrig-user` skill says that Claude Desktop picks up the team's work with a scheduled task, in a fresh session, and that Monitor is for a session kept open. The `rigs` skill can be added to OMP (Oh My Pi), installing the shared skill only. ([#3503](https://github.com/mvschwarz/openrig/pull/3503), [#3509](https://github.com/mvschwarz/openrig/pull/3509))

### Recovery and delivery

When the tmux server a seat depends on goes away, the daemon records it once and holds automatic delivery to that server's seats. It probes read-only every 5 s, backing off to 60 s, without starting the server, and offers owed work again when the server answers. An explicit `rig send` is still attempted. `rig status`, `rig ps` and `rig doctor` report the outage. ([#3448](https://github.com/mvschwarz/openrig/pull/3448))

When a parked row's wake is refused at a Claude seat that has reached its usage limit, the wake's record says so and retries at the stated reset; Codex states no reset, so a Codex seat's wake keeps its ordinary retry. A Codex seat's generation record is read from its declared home. `rig seat status` reads a seat left at a bare shell as needing attention, as `rig ps` does. `rig daemon stop` acts on a start reservation's child only after confirming the reservation still names it. Queue-only manual compaction prepares under the lifecycle lease. The draft guard recognizes its own collapsed paste. ([#3508](https://github.com/mvschwarz/openrig/pull/3508), [#3507](https://github.com/mvschwarz/openrig/pull/3507), [#3515](https://github.com/mvschwarz/openrig/pull/3515), [#3447](https://github.com/mvschwarz/openrig/pull/3447), [#3465](https://github.com/mvschwarz/openrig/pull/3465))

These change how recovery and delivery decide. This release doesn't claim a measured recovery improvement on a running team.

### Workflows, scope and status

A workflow instance can be bound to a pod. A workflow packet's Continuation line names `--evidence-ref` when its step needs a receipt, as `rig workflow show` does, and `rig workflow route` and `rig workflow resume` point to that exact command. Scope and proof default to the calling rig's project. Current-state progress updates carry a timestamp. An empty plan lock written with CRLF line endings is refused. Block notes are kept beside continuations. ([#3161](https://github.com/mvschwarz/openrig/pull/3161), [#3533](https://github.com/mvschwarz/openrig/pull/3533), [#3151](https://github.com/mvschwarz/openrig/pull/3151), [#3156](https://github.com/mvschwarz/openrig/pull/3156), [#3517](https://github.com/mvschwarz/openrig/pull/3517), [#3499](https://github.com/mvschwarz/openrig/pull/3499))

One workflow's unreadable mission no longer hides the attention view's other outcomes. A renamed project keeps its rows by its declared former ids, and rows no project claims are counted. Changes to `files.allowlist` and `progress.scan_roots` through the daemon's settings API are recorded on the event stream on a best-effort basis after saving; direct `rig config set` and `rig config reset` writes are not covered. ([#3492](https://github.com/mvschwarz/openrig/pull/3492), [#3267](https://github.com/mvschwarz/openrig/pull/3267), [#3373](https://github.com/mvschwarz/openrig/pull/3373))

### Settings, seats and tools

An opt-in per-seat throttle limits how often the Claude status line is collected. `rig provider` bindings report what each seat is configured to use. `rig start` can select fresh seats. A settled Slack question card names the chosen option, redacted as the question card is. ([#3433](https://github.com/mvschwarz/openrig/pull/3433), [#3469](https://github.com/mvschwarz/openrig/pull/3469), [#3337](https://github.com/mvschwarz/openrig/pull/3337), [#3519](https://github.com/mvschwarz/openrig/pull/3519))

A model member can declare a seat-pool block, which is stored on its node, and a sizing planner exists for the pool. Nothing arms or dispatches a pool in this release: declaring one changes no seat's behaviour. ([#3480](https://github.com/mvschwarz/openrig/pull/3480), [#3478](https://github.com/mvschwarz/openrig/pull/3478))

The TUI degrades its control socket instead of ending the launcher, completes commands with leading whitespace, and measures health findings in terminal columns. The CLI aligns node rows by terminal column width, normalizes explicit daemon URLs, and brackets IPv6 targets in `rsync` operands. Mission and slice reads ask for the proof policy once per request, and slice-term matching runs in one pass; this release doesn't claim a measured speed-up. ([#3379](https://github.com/mvschwarz/openrig/pull/3379), [#3489](https://github.com/mvschwarz/openrig/pull/3489), [#3490](https://github.com/mvschwarz/openrig/pull/3490), [#3491](https://github.com/mvschwarz/openrig/pull/3491), [#3523](https://github.com/mvschwarz/openrig/pull/3523), [#3521](https://github.com/mvschwarz/openrig/pull/3521), [#3467](https://github.com/mvschwarz/openrig/pull/3467), [#3468](https://github.com/mvschwarz/openrig/pull/3468))

### Known limits

- While a tmux server is gone, a stale probe observation can still release or reapply the delivery hold. Later observations correct it, with no guaranteed recovery time. The outage record is in memory, so a daemon restarted during a loss records it again.
- A restore or `rig start` can label a Claude seat `resumed` before its conversation is confirmed, including when Claude reports that no conversation was found. A send can still land on Claude's workspace trust dialog. Check the seat's screen after a restore or start before relying on it.
- A `rig send` message sent while Claude's `AskUserQuestion` dialog is open can become the answer to that question. This was observed on Claude Code 2.1.322 and 2.1.323 with both OpenRig 0.7.19 and 0.7.20.
- Linked Codex configuration files keep version-specific hook-trust limits, as in 0.7.19. This release doesn't migrate existing noncanonical state or include the linked-path alias change. Review any hook prompt yourself; don't treat this upgrade as prior consent.
- The seat pool's migration and stored block apply on upgrade even though nothing arms a pool.
- A return route records where questions should go; it doesn't guarantee arrival. Choice prompts and other hosts keep their own paths.

### Credits

Thanks to Ary Rabelo, Dery Ferdika, Devulapalli Naga Sri Vaishnavi, Edward Bowie, Mike Schwarz, Roberto Campos, Samuel Smith, Wu Shuwen, and billbenetti. Their contributions also improve the daemon's memory-limit reasons, tests, CI on Ubuntu, the custom-view SQL contract, Claude readiness polling, startup probing, and documentation.

## [0.7.19]

OpenRig 0.7.19 improves how a team brings permission prompts to a person, reports interrupted recovery, and starts again after a failed launch. It also adds optional Claude hook delivery, per-seat Linux memory limits, and a versioned interface for apps answering human questions.

### Before you upgrade

Run the upgrade in the environment that owns your daemon, keeping the same `OPENRIG_HOME` (legacy `RIGGED_HOME`) if you set it. Stop the daemon, back up its database, install the patch, then restart it. Your agents keep running; do not use `rig down` for this upgrade.

If the daemon was started with `--db`, or with `OPENRIG_DB` (legacy `RIGGED_DB`) set differently from this shell, replace the `DB=` line below with that actual database path. Pass the same `--db "$DB"` to every `rig daemon start`, including recovery; `rig config get db.path` reads this shell's configuration, not the running daemon's launch arguments or environment.

```sh
DB="$(rig config get db.path)" &&
STOP="$(rig daemon stop)" && printf '%s\n' "$STOP" &&
{ printf '%s\n' "$STOP" | grep -qx 'Daemon stopped' || { echo "The stop wasn't confirmed clean; see below before continuing." >&2; false; }; } &&
BACKUP="$DB.before-0.7.19-$(date -u +%Y%m%dT%H%M%SZ)" &&
{ [ ! -e "$BACKUP" ] || { echo "$BACKUP already exists; keep it and run again." >&2; false; }; } &&
cp "$DB" "$BACKUP" &&
{ [ ! -e "$DB-wal" ] || cp "$DB-wal" "$BACKUP-wal"; } &&
npm install -g @openrig/cli@0.7.19 &&
rig daemon start --db "$DB"
```

A failure stops the following commands; fix it before continuing. Back up and install only after `rig daemon stop` prints the line `Daemon stopped`: that is the stop outcome that confirms a clean shutdown. Its other success line, “No daemon target recorded; listener refused. Nothing to stop; prior drain not certified.”, means this stop has no recorded target. It does not prove that no daemon exists or that the last one shut down cleanly. A `Daemon stopped` from `rig daemon status` does not confirm a clean shutdown either.

If the stop failed or had no recorded target, make sure the daemon is running on its original home and database (start it with `rig daemon start --db "$DB"` if `rig daemon status` does not say it is running), then run the whole block again. If the stop is still unconfirmed, use `daemon-shutdown.json` and `daemon.log` in your OpenRig home, together with `rig context get help`, to resolve the reported problem before retrying. Do not continue to the backup or install on an unconfirmed stop.

Three additive migrations record the hook bridge, each session's launched folder, and app access. Keep the backup: downgrading the migrated database to 0.7.18 is not established. Bundled `openrig` is 0.7.19; `openrig-core` is 0.1.33.

### Questions and consent

A permission prompt can reach the existing alert route even when its seat has no open work. A recovery waiting directly on that prompted seat or row no longer hides the prompt. Clears from an earlier occupant do not clear the current occupant's alert. ([#3425](https://github.com/mvschwarz/openrig/pull/3425), [#3446](https://github.com/mvschwarz/openrig/pull/3446))

The installer guidance keeps your conversation unless you choose the operator's pane, and teaches reloading a skill added during the session. The guidance says an answer covers that prompt, rather than permission to answer unrelated prompts later. ([#3423](https://github.com/mvschwarz/openrig/pull/3423), [#3431](https://github.com/mvschwarz/openrig/pull/3431), [#3454](https://github.com/mvschwarz/openrig/pull/3454))

### Recovery and delivery

Restore now reports skipped saved hooks and missing working folders as gaps. Restore's working-folder projection skips a folder confirmed absent; adapter home/state setup is separate. A fresh launch from a spec can still create its declared folder. Recreated seats' notices and receipts agree about which seat launched, and a delivered sequence can close its notice. Closure is best-effort if bookkeeping fails; a later sequence can still owe work. ([#3430](https://github.com/mvschwarz/openrig/pull/3430), [#3436](https://github.com/mvschwarz/openrig/pull/3436), [#3450](https://github.com/mvschwarz/openrig/pull/3450), [#3350](https://github.com/mvschwarz/openrig/pull/3350), [#3415](https://github.com/mvschwarz/openrig/pull/3415))

`launch --fresh` can replace the shell left by a failed start without `--stop`. Fresh launch can reopen a terminal server after a host restart when the old process is confirmed gone. A missing tmux server is reported as a detached session, with guidance to restore or relaunch the seat; unavailable readings remain uncertain. Duplicate automatic watchdog registration no longer aborts startup. ([#3392](https://github.com/mvschwarz/openrig/pull/3392), [#3435](https://github.com/mvschwarz/openrig/pull/3435), [#3429](https://github.com/mvschwarz/openrig/pull/3429), [#3443](https://github.com/mvschwarz/openrig/pull/3443))

For a seat you type in, `rig seat set-typing-guard <seat> --mode queue-only --reason <text>` keeps ordinary automatic notices out of its input. Watchdog reminders can be noted on a matching row or recorded in a new queue row without a nudge; parked-owner reminders remain retained. Interrupted reminders survive daemon restart. Other delivery modes keep their own behavior. ([#3418](https://github.com/mvschwarz/openrig/pull/3418), [#3461](https://github.com/mvschwarz/openrig/pull/3461))

Claude hook delivery is opt-in: `rig seat set-hook-bridge <seat> --enabled true --reason <text>`, then inspect `rig seat hook-bridge <seat>`. On supported Claude versions, launch or restore installs the bridge; it takes messages only after this occupant's waiter has armed. Until then, ordinary typed delivery applies. If an already-routed bridge becomes unavailable, fallback follows the existing delivery checks and names why. The help's 20 seconds is not an arrival deadline: queued work, waiter state and the existing delivery checks determine waiting and fallback. A hook handoff is not proof the agent read or acted on it. ([#3270](https://github.com/mvschwarz/openrig/pull/3270), [#3445](https://github.com/mvschwarz/openrig/pull/3445))

### Settings and connected tools

On Linux with systemd, `process_limits: { memory_max: "512M" }` requests a per-seat memory limit alongside `tasks_max`; swap is separate. `rig seat status` shows the observed limit and counters. A limit that cannot be verified is reported, not silently claimed effective. Recovery may attempt a launch without a process limit, with a warning; that attempt can fail. An uncertain or already-started command is not repeated merely to obtain the limit. ([#3417](https://github.com/mvschwarz/openrig/pull/3417))

Apps can use the versioned [human-answer interface](https://github.com/mvschwarz/openrig/blob/v0.7.19/docs/reference/core-app.md) to read questions, submit answers and recover receipts. Credentials identify an app and permitted actors; they are not private per-person logins. Other improvements bind external input to its run, add optional webhook signatures, and pass advisory participant fields through `rig_team`. ([#3426](https://github.com/mvschwarz/openrig/pull/3426), [#3420](https://github.com/mvschwarz/openrig/pull/3420), [#3364](https://github.com/mvschwarz/openrig/pull/3364), [#3396](https://github.com/mvschwarz/openrig/pull/3396), [#3410](https://github.com/mvschwarz/openrig/pull/3410))

Capable runners offer `rig seat cancel <seat> --run-id <run> --native-turn-id <turn> --request-id <id>` for the exact target from `rig seat status <seat> --json`. Inspect its `requested`, `cancelled`, `not-this-turn` or `not-supported` result. Neither permission withdrawal nor an accepted cancellation request proves the operation stopped; raw Claude/Codex TUI seats do not gain this runner capability. ([#3364](https://github.com/mvschwarz/openrig/pull/3364))

### Known limits

- A later unreadable tmux sample can show recorded running again after an earlier stopped reading. “Liveness unconfirmed” is not evidence of a live process; inspect the seat before relying on that label.
- Linked Codex configuration files retain version-specific hook-trust limits. This release does not migrate existing noncanonical state or include the linked-path alias change wholesale. Review any hook prompt yourself; do not treat this upgrade as prior consent.
- Queue-only reminders are not exactly-once: a lost note receipt can repeat a note. Check the row before acting twice.
- Downgrading past the Claude hook `exec` change can leave generated settings unrecognized by the older daemon. Keep your settings backup and inspect them before restarting an older release. ([#3427](https://github.com/mvschwarz/openrig/pull/3427))
- Manual compaction preparation can be held at queue-only. Inspect `rig compact <seat> --state` and `rig seat held-messages <seat>` before deliberately choosing an existing delivery route or level; changing the level does not replay retained messages.
- A return route records where questions should go; it does not guarantee arrival. Choice prompts, foreign or conflicting routes, existing delivery custody, and a relay that cannot be made keep their existing paths. Tasks at a conversation's address are read on its next turn. When checking open routed tasks, include blocked rows: `OPENRIG_SESSION_NAME='<recorded address>' rig queue list --owned --state pending,in-progress,blocked`.

### Credits

Thanks to Dery Ferdika, Devulapalli Naga Sri Vaishnavi, Edward Bowie, Evgeny Zotov, James B. Shields, Mike Schwarz, NIKHIL, Roberto Campos, Samuel, Samuel Smith, Wu Shuwen, billbenetti, and dependabot[bot]. Their contributions also improve terminal column sizing, JSON errors, transcript searches, workflow ownership, account-label display, scope links, cleanup and documentation.

## [0.7.18]

OpenRig 0.7.18 can send a team's seat prompts to the conversation you handed
the work over from, restore says more truthfully what it left running, and
three settings can be chosen per seat: native input, Claude's auto mode and, on
Linux, a task limit. Many fixes come from people using OpenRig.

### Before you upgrade

- **Stop the daemon, back up the database, install 0.7.18, then start the
  daemon.** Your agents keep running through a daemon restart; don't use
  `rig down`, which ends them. Each step runs only if the one before it
  succeeded. The backup goes to a new, dated file, with its `-wal` file beside
  it when there is one, so running the block again never overwrites an earlier
  backup. If you installed OpenRig another way, use that in place of the
  `npm install` line.

  Before running the block or any recovery command, use the same OpenRig home (`OPENRIG_HOME`, or legacy `RIGGED_HOME`) as the daemon you are upgrading.

  If that daemon was started with `--db`, or with `OPENRIG_DB` (legacy `RIGGED_DB`) set differently from this shell, replace the block's `DB=` line with its actual database path instead of using `rig config get db.path`, and pass that path with `--db` to every `rig daemon start` below, including recovery. The config command reads this shell's configuration, not the running daemon's launch settings.

  ```sh
  rig daemon stop &&
  DB="$(rig config get db.path)" &&
  BACKUP="$DB.before-0.7.18-$(date -u +%Y%m%dT%H%M%SZ)" &&
  { [ ! -e "$BACKUP" ] || { echo "$BACKUP already exists and is kept; run the block again." >&2; false; }; } &&
  cp "$DB" "$BACKUP" &&
  { [ ! -e "$DB-wal" ] || cp "$DB-wal" "$BACKUP-wal"; } &&
  echo "Database backed up to $BACKUP" &&
  npm install -g @openrig/cli@0.7.18 &&
  rig daemon start
  ```

  If a step fails, nothing after it runs: fix what it reports, then run the
  whole block again. If `rig daemon stop` fails and `rig daemon status` then
  says "Daemon stopped", run the block from the `DB=` line. If it says
  "Daemon PID is absent", run `rig daemon start`, then the whole block again.
  Keep the backup, and its `-wal` file, until 0.7.18 is running well.

- **Four migrations run before the daemon listens** (two numbered 171, then 172
  and 173), each adding columns or indexes. Going back to 0.7.17 after them
  isn't established; keep the backup. ([#3286](https://github.com/mvschwarz/openrig/pull/3286), [#3339](https://github.com/mvschwarz/openrig/pull/3339), [#3318](https://github.com/mvschwarz/openrig/pull/3318), [#3332](https://github.com/mvschwarz/openrig/pull/3332))
- **The plugins:** `openrig` carries 0.7.18, and openrig-core moves to 0.1.32
  because its skills and refocus hook changed.

### Your team's questions, in your own conversation

- **Hand a goal over with a return route:** `rig queue create --return-route
  auto` gives your conversation an address, and every handoff carries it
  (`--return-route self` from a session that joined the team). When routed work
  is held at a seat's prompt, or waits on it, a prompt that isn't a choice
  dialog is sent to that address as a task. Choice prompts, a prompt already
  with the gateway, and a route that can't be used (another host's, two that
  disagree, or a relay that couldn't be made) keep their existing path. The
  `rigs` skill teaches this; without `--return-route`, nothing changes. ([#3318](https://github.com/mvschwarz/openrig/pull/3318))
- **Guidance:** the kernel operator is instructed to answer a registered person
  where they wrote, without the terminal user's leave (guidance, not proof an
  answer is delivered), and `messaging-the-human` says how to close the ask an
  answer settles. ([#3370](https://github.com/mvschwarz/openrig/pull/3370), [#3305](https://github.com/mvschwarz/openrig/pull/3305))
- **Slack:** a button answer keeps each option's history and who gave it; a
  click that fails to record enters the existing retry path, which fills only a
  still-unanswered question. Settled cards drop the raw closure code ("Denied"
  for a refusal), and the opt-in `rig slack manifest --private-channel` sets up
  a private channel. An answer through MCP's `rig_question_answer` is accepted
  when the daemon requires an operator token. ([#3353](https://github.com/mvschwarz/openrig/pull/3353), [#3359](https://github.com/mvschwarz/openrig/pull/3359), [#3324](https://github.com/mvschwarz/openrig/pull/3324), [#3344](https://github.com/mvschwarz/openrig/pull/3344), [#3257](https://github.com/mvschwarz/openrig/pull/3257))

### Recovering the same work

- **A seat that restore leaves as a bare shell no longer counts as running** in
  `rig ps`, including a recreated seat, and a seat with a delegation parent or
  escalation destination gets that owner one queue item per restore listing
  each cause and the next step. Launching over a live session no longer says
  "Already running". ([#3185](https://github.com/mvschwarz/openrig/pull/3185), [#3216](https://github.com/mvschwarz/openrig/pull/3216), [#3366](https://github.com/mvschwarz/openrig/pull/3366), [#3215](https://github.com/mvschwarz/openrig/pull/3215))
- **Restoring after OpenRig's home moved:** `rig up --existing --cwd` honors
  `--cwd`, names a missing saved folder and leaves a folder with a declared
  project unscaffolded, and Claude seats keep OpenRig's core plugin. ([#3347](https://github.com/mvschwarz/openrig/pull/3347), [#3352](https://github.com/mvschwarz/openrig/pull/3352))
- **Restore and `restore-check` name agents that share a recorded
  conversation** and leave the choice to you; `--plan` shows each seat's
  restore permission and its source. ([#3250](https://github.com/mvschwarz/openrig/pull/3250), [#3186](https://github.com/mvschwarz/openrig/pull/3186))
- **`rig seat handover --recover`** reads an interrupted Claude handover more
  truthfully and accepts a successor alone in its session's current window. ([#3246](https://github.com/mvschwarz/openrig/pull/3246), [#3369](https://github.com/mvschwarz/openrig/pull/3369))
- **Also:** a later `rig down` no longer exits 2 over a released session's kept
  skills (a plain `down` of a stopped rig still exits 1); Codex 0.167.1 and
  0.167.2 seats read their real activity; an adopted, still-running seat's
  hooks read as its own; and refocus orients from the seat's selected project
  when no task is in progress. ([#3303](https://github.com/mvschwarz/openrig/pull/3303), [#3182](https://github.com/mvschwarz/openrig/pull/3182), [#3365](https://github.com/mvschwarz/openrig/pull/3365), [#3351](https://github.com/mvschwarz/openrig/pull/3351))

### Queue, delivery and settings

- **Per-seat choices, all opt-in:** native input instead of terminal typing
  (`rig seat set-input-route <seat> --route native --reason <text>`); Claude's
  `autoMode` block (`claude_auto_mode`, or `rig seat set-permissions
  --auto-mode`); and, on Linux with systemd, a requested task limit
  (`process_limits: { tasks_max: N }`). A fresh start whose limit isn't seen to
  take effect is refused; a recovery that can't apply it may try without the
  limit, with a warning; and an uncertain start is reported and not retried.
  An export names a stored limit it can't read instead of refusing the rig. ([#3339](https://github.com/mvschwarz/openrig/pull/3339), [#3286](https://github.com/mvschwarz/openrig/pull/3286), [#3332](https://github.com/mvschwarz/openrig/pull/3332), [#3390](https://github.com/mvschwarz/openrig/pull/3390))
- **`rig compact` on a Pi seat** requests Pi's own compaction, and `--state`
  reports the attempt. ([#3013](https://github.com/mvschwarz/openrig/pull/3013))
- **Queue and workflows:** `rig queue tag` adds tags to an existing row;
  `rig queue list` names a handed-off row's successors; a handoff advises on a
  mission or slice tag that resolves to nothing; a hold blocked on a custom-ID
  row records its wake; a wake that failed before any input gets one retry on
  the same seat; and `rig workflow route` adopts a second handoff to the same
  target. ([#3281](https://github.com/mvschwarz/openrig/pull/3281), [#3302](https://github.com/mvschwarz/openrig/pull/3302), [#3178](https://github.com/mvschwarz/openrig/pull/3178), [#3152](https://github.com/mvschwarz/openrig/pull/3152), [#3243](https://github.com/mvschwarz/openrig/pull/3243), [#3311](https://github.com/mvschwarz/openrig/pull/3311), [#3363](https://github.com/mvschwarz/openrig/pull/3363))
- **Terminals and assistants:** CLI terminal reads send the configured terminal
  bearer; a custom `TMUX_TMPDIR` is named in the attach command; with tmux 3.2
  or later, a herdr-app cell at herdr's default hidden size (200x120) no longer
  resizes the seat; tmux credential cleanup can't fall back to a server-wide
  value; `rig acp run`'s log keeps multibyte characters split across reads; and
  network assistants learn the retry rule and pickup timing. ([#3360](https://github.com/mvschwarz/openrig/pull/3360), [#3165](https://github.com/mvschwarz/openrig/pull/3165), [#3358](https://github.com/mvschwarz/openrig/pull/3358), [#3342](https://github.com/mvschwarz/openrig/pull/3342), [#3343](https://github.com/mvschwarz/openrig/pull/3343), [#3329](https://github.com/mvschwarz/openrig/pull/3329))
- **Also:** runner reports stay bound to their run, recent transitions honour a
  limit up to 1,000, and the stuck sweep makes fewer reads. This release makes
  no speed claim. ([#3150](https://github.com/mvschwarz/openrig/pull/3150), [#3211](https://github.com/mvschwarz/openrig/pull/3211), [#3301](https://github.com/mvschwarz/openrig/pull/3301), [#3340](https://github.com/mvschwarz/openrig/pull/3340))

### Behaviour that changed

- **Each restored seat's checkpoint is its own file,**
  `.rigged-checkpoint-<session>-<digest>.md`; anything that reads
  `.rigged-checkpoint.md` won't find it. ([#3347](https://github.com/mvschwarz/openrig/pull/3347))

### Known limits

- **Prompts in your own conversation wait for you:** a routed prompt arrives on
  that conversation's next turn, nothing wakes an idle one, and arrival isn't
  guaranteed. A prompt can still change between OpenRig reading it and sending
  your key. In two measured Claude first-user runs, one agent set no return route. The other completed reviewed, committed work with the route set, but read prompt relays only after the prompts had been answered and approved later prompts beyond the person's one-time consent. Neither run met all first-user criteria.
- **Adding `rigs` during a running Claude Code session:** If installation creates a top-level skills directory that was absent when the session started, Claude Code's [documentation](https://code.claude.com/docs/en/skills#edit-a-skill-during-a-session) says to use `/reload-skills` (available from Claude Code 2.1.152) to discover it. Starting a new session is an alternative. Neither recovery was exercised in this release's first-user test.
- **Restore:** a seat isn't told where its checkpoint file is, and a written
  checkpoint isn't proof it was read. After a `--cwd` restore, `rig down`
  doesn't clean OpenRig's Claude settings, hooks and collector from that
  folder. When a full restore recreates a seat, its result can still list it
  as not started, and the attempt's record can miss its actual outcome.
- **Native input route:** withdrawing a permission doesn't cancel a native
  seat's work in progress.
- **Queue help** says a human seat such as `human@host` asks no one; that holds
  only for an unregistered one.
- **Linked Codex config files:** when a Codex seat's `config.toml` or
  `hooks.json` is a symbolic link, OpenRig records its hook trust under the
  link's target, as in 0.7.14. A change to key it by the file's own name isn't
  in this release, and such a seat may be asked to review hooks again. With a
  linked `config.toml`, OpenRig can also miss a setting stored for it that
  turns OpenRig's hooks off, and set those hooks up anyway when it moves them
  into `hooks.json`. ([#3078](https://github.com/mvschwarz/openrig/issues/3078))
- OpenRig 0.7.17 rejects teams whose exported `rig.yaml` contains `claude_auto_mode` or `process_limits`. Upgrade the receiving install to 0.7.18, or remove those fields from a copy only if you intend to share without those per-seat settings.
- **From 0.7.17:** [its known limits](https://github.com/mvschwarz/openrig/releases/tag/v0.7.17)
  still apply, except the bare-shell count, the second `rig down`'s exit 2 and
  Codex 0.167.1 and 0.167.2's `unknown` ([#3185](https://github.com/mvschwarz/openrig/pull/3185), [#3303](https://github.com/mvschwarz/openrig/pull/3303), [#3182](https://github.com/mvschwarz/openrig/pull/3182)).

### Credits

Thanks to @Aummadour, @billbenetti, @cavalcanticampos, @dajiaohuang,
@DeryFerd, @EZotoff, @oodadoudou, @pr0xc3nt4ur1, @shravansumanthanan, @smota,
@Temikus and @w4rc0n for merged contributions. Thanks also for the reports
behind these fixes: @billbenetti ([#2725](https://github.com/mvschwarz/openrig/issues/2725), [#3218](https://github.com/mvschwarz/openrig/issues/3218), [#3316](https://github.com/mvschwarz/openrig/issues/3316)), @Kayhusk ([#3320](https://github.com/mvschwarz/openrig/issues/3320)),
@parkingmeter ([#1933](https://github.com/mvschwarz/openrig/issues/1933)), @z4cc ([#313](https://github.com/mvschwarz/openrig/issues/313)) and @ziadeh ([#2487](https://github.com/mvschwarz/openrig/issues/2487)).

## [0.7.17]

OpenRig 0.7.17 teaches a team to bring its questions to the Claude Code
conversation you started it from: the installer, the kernel operator and the
`rigs` skill are instructed to bring a seat's prompt back there, pass on only
what you answered, and read the newest review before saying the work is done.
In this release's first trial, that guidance didn't complete the journey (see
Known limits). Restore and `rig down` report more of what they actually did,
and there are fixes across delivery, workflows and connected assistants,
including contributions from people using OpenRig.

### Before you upgrade

- **Stop the daemon, back up the database, install 0.7.17, then start the
  daemon.** Your agents keep running through a daemon restart; don't use
  `rig down`, which ends them. Each step runs only if the one before it
  succeeded. The backup goes to a new, dated file, with its `-wal` file beside
  it when there is one, so running the block again never overwrites an earlier
  backup. If you installed OpenRig another way, use that in place of the
  `npm install` line.

  If you started the daemon with `--db`, set `DB` to that same path instead of using `rig config get db.path`, and pass that path with `--db` to each `rig daemon start` below, including recovery.

  ```sh
  rig daemon stop &&
  DB="$(rig config get db.path)" &&
  BACKUP="$DB.before-0.7.17-$(date -u +%Y%m%dT%H%M%SZ)" &&
  { [ ! -e "$BACKUP" ] || { echo "$BACKUP already exists and is kept; run the block again." >&2; false; }; } &&
  cp "$DB" "$BACKUP" &&
  { [ ! -e "$DB-wal" ] || cp "$DB-wal" "$BACKUP-wal"; } &&
  echo "Database backed up to $BACKUP" &&
  npm install -g @openrig/cli@0.7.17 &&
  rig daemon start
  ```

  If a step fails, nothing after it runs: fix what it reports, then run the
  whole block again. If `rig daemon stop` fails and `rig daemon status` then
  says "Daemon stopped", run the block from the `DB=` line. If it says
  "Daemon PID is absent", run `rig daemon start`, then the whole block again.
  Keep the backup, and its `-wal` file, until 0.7.17 is running well.

- **Two migrations run before the daemon listens** (168 and 170). Going back to
  0.7.16 after them isn't established; keep the backup. ([#3260](https://github.com/mvschwarz/openrig/pull/3260))
- **The plugins:** `openrig` carries 0.7.17; openrig-core stays 0.1.31.

### Your team's questions, in your own conversation

- **When you stay in your own Claude Code conversation,** the installer is
  instructed to hand your goal to the team as a task from it. The kernel operator is instructed to
  bring a seat's prompt there with its choices word for word, and to offer a
  seat's terminal only if you choose to watch or answer in the pane. If you
  chose the panes, nothing changes. ([#3288](https://github.com/mvschwarz/openrig/pull/3288), [#3306](https://github.com/mvschwarz/openrig/pull/3306))
- **Also:** the launch plan says a team seat with no permission policy gets the
  team default, and every seat's startup text is smaller, with the installing
  procedure loaded from the `rigs` skill when needed. ([#3289](https://github.com/mvschwarz/openrig/pull/3289), [#3238](https://github.com/mvschwarz/openrig/pull/3238))

### Recovering the same work

- **Restore says when it didn't restore everything:** a seat skipped because
  it isn't in the snapshot's roster, or left attached, makes the rig read
  `partially_restored`. An adopted seat keeps a usable recorded session name;
  otherwise restore names the old and new address. ([#3260](https://github.com/mvschwarz/openrig/pull/3260))
- **Two opt-in daemon routes:** resume one banked original conversation, and
  hold one rig's automatic delivery during maintenance until an explicit end.
  See `docs/reference/daemon-http-clients.md`. ([#3260](https://github.com/mvschwarz/openrig/pull/3260))
- **A restore that can't confirm it stopped a blank session** keeps that
  session's record and binding, reads `attention_required`, and says the session
  may still be running: check it with `rig capture` and stop it with
  `rig seat stop`. ([#3258](https://github.com/mvschwarz/openrig/pull/3258))
- **`rig down` releases a claimed tmux session** (self-attached inside tmux,
  adopted, bound or reconciled) instead of failing: it prints
  `Released, not stopped: <session>`, leaves the session running and exits 0. An
  external CLI attachment is unchanged on `down`, and `rig remove` of one no
  longer fails with `409 kill_failed`. ([#3263](https://github.com/mvschwarz/openrig/pull/3263), [#3272](https://github.com/mvschwarz/openrig/pull/3272))
- **Claude resume:** a pane that moves during resume-token capture leaves the
  token unknown. ([#3262](https://github.com/mvschwarz/openrig/pull/3262))

### Delivery, workflows and tools

- **Three daemon read paths changed:** the stuck sweep yields between windows of
  undelivered work, Codex thread lookup reuses new log rows on warm reads, with
  full cold and fallback reads, and a work node's `SPEC.md` is reread only when
  its file changed, within a two-second settle window, or when that can't be
  read. This release makes no speed claim. ([#3285](https://github.com/mvschwarz/openrig/pull/3285), [#3295](https://github.com/mvschwarz/openrig/pull/3295), [#3296](https://github.com/mvschwarz/openrig/pull/3296))
- **Draft-aware delivery** reads an empty input box under Claude Code 2.1.322 or
  2.1.323's wide paste hint and auto-update failure as empty (checked with
  Claude Code 2.1.322 and 2.1.323 in a test run). ([#3231](https://github.com/mvschwarz/openrig/pull/3231))
- **Claude's question dialog,** in the several-question, editor-shortcut and
  preview layouts OpenRig recognizes, refuses an ordinary send (shown by its
  tests; not yet checked with Claude Code itself). ([#3256](https://github.com/mvschwarz/openrig/pull/3256))
- **Clearer refusals** at a model picker (close it with Esc) and under managed
  `disableSideloadFlags`. ([#3207](https://github.com/mvschwarz/openrig/pull/3207), [#3247](https://github.com/mvschwarz/openrig/pull/3247))
- **A resumed Codex conversation** isn't told to sign in again because of an old
  token-refresh failure that newer output follows. ([#3248](https://github.com/mvschwarz/openrig/pull/3248))
- **`rig provider switch --token-file`** keeps the Claude token step for pane
  readings it used to drop, and after a failed correction only for a session
  proven to be this seat's. ([#3278](https://github.com/mvschwarz/openrig/pull/3278))
- **Work for a hosted member with no wake trigger** reads `awaiting-pickup:`
  instead of `unroutable:`: it waits in its queue until the member reads it. ([#3222](https://github.com/mvschwarz/openrig/pull/3222))
- **Workflows:** `rig workflow revise` can drop an obsolete required order from
  unstarted work, and a replayed route adoption without `--packet` writes
  nothing. ([#3276](https://github.com/mvschwarz/openrig/pull/3276), [#3266](https://github.com/mvschwarz/openrig/pull/3266))
- **Assistants and tools:** an external connection's `rig_queue_show` labels who
  acted apart from the reader; the TUI can read a remote rig's seats with
  `ui.topology_remote_seats` (off by default); a Pi or OMP runner pane names its
  model and state; `rig bundle check` reports schema-invalid configuration
  names; and the text output of `rig network status` hides a hub URL's query
  (`--json` is unchanged). ([#3234](https://github.com/mvschwarz/openrig/pull/3234), [#2922](https://github.com/mvschwarz/openrig/pull/2922), [#3212](https://github.com/mvschwarz/openrig/pull/3212), [#3160](https://github.com/mvschwarz/openrig/pull/3160), [#3207](https://github.com/mvschwarz/openrig/pull/3207))
- **Also:** account-rig erasure, OpenShell recreation after a socket change, and
  handoff reconciliation hints. ([#3190](https://github.com/mvschwarz/openrig/pull/3190), [#3291](https://github.com/mvschwarz/openrig/pull/3291), [#3217](https://github.com/mvschwarz/openrig/pull/3217))

### Behaviour that changed

- **An empty person registry reads `undeliverable:no-registered-human`.** ([#3288](https://github.com/mvschwarz/openrig/pull/3288))
- **`rig send --dangerously-interact` without `--type-without-checking`** stops
  on a person's text under Claude Code's wide footer row (shown by its tests;
  not yet checked with Claude Code itself). ([#3231](https://github.com/mvschwarz/openrig/pull/3231))

### Known limits

- **Questions in your own conversation wait for you:** nothing wakes an idle
  conversation, and a prompt that changes between OpenRig reading it and sending
  your key can take the key. In this release's first trial, with Claude Code
  and a simulated person, a reviewer's permission question never reached the
  person, the person's agent twice offered a bare terminal attachment as a way
  to answer a seat's prompt, and the work didn't reach a reviewed commit. No
  return address for the person's conversation had been established, and no
  escalation for the reviewer's question was recorded. This guidance doesn't
  reliably complete that journey, and a second trial wasn't run.
- **Restore:** `restore-check`'s recovery plan still counts seats restore leaves
  alone, and a seat left as a bare shell after "Harness not started" still
  counts as running in `rig ps`.
- **`rig down`:** a second `down` while a released session runs reports its kept
  skills as an error and exits 2. After `rig down --delete`, a later `down` of
  another rig in the same folder may remove OpenRig's shared guidance there.
- **A Codex seat resumed on Codex 0.167.1 or 0.167.2** can read `unknown` when
  its resume header or update notice names that version.
- **`rig scope` and `rig proof` can't be limited to a rig's own project.** ([#3026](https://github.com/mvschwarz/openrig/issues/3026))
- **Reading queue state with `rig queue list`:** the median time was about 22%
  (about 90 ms) slower than 0.7.16 in a matched test on a pre-release build. The
  cause wasn't found, and the final build wasn't re-measured.
- **Linked Codex config files:** when a Codex seat's `config.toml` or
  `hooks.json` is a symbolic link, OpenRig records its hook trust under the
  link's target, as in 0.7.14. A change to key it by the file's own name isn't
  in this release, and such a seat may be asked to review hooks again. With a
  linked `config.toml`, OpenRig can also miss a setting stored for it that
  turns OpenRig's hooks off, and set those hooks up anyway when it moves them
  into `hooks.json`. ([#3078](https://github.com/mvschwarz/openrig/issues/3078))
- **Approvals your agent recorded:** in one Claude setup, an agent recorded
  approvals it made itself as "Person approved"; check the conversation to see
  who decided.
- **Slack buttons:** in 0.7.16's tests, an answer given by button wasn't seen to
  reach OpenRig, and the cause isn't known. Type the reply instead.
- **From 0.7.16:** [its known limits](https://github.com/mvschwarz/openrig/releases/tag/v0.7.16)
  still apply unless this release changes them ([#3231](https://github.com/mvschwarz/openrig/pull/3231), [#3260](https://github.com/mvschwarz/openrig/pull/3260)).

### Credits

Thanks to @dajiaohuang, @EZotoff and @Kayhusk for merged contributions. Thanks
also for the reports behind these fixes: @DavKato ([#3245](https://github.com/mvschwarz/openrig/issues/3245)) and @Kayhusk
([#3228](https://github.com/mvschwarz/openrig/issues/3228)).

## [0.7.16]

OpenRig 0.7.16 is a patch for a person's first team and for recovering the same
work. A seat whose policy is the built-in `standard` or `open` keeps the team's
launch default, so choosing `standard` no longer brings more prompts than
choosing nothing. The `rigs` skill tells a person's own agent to bring a seat's
permission, trust and hook-review prompts to them as questions, then to run the
`rig seat continue` a seat shows after its startup prompt is answered. A failed
handover's running successor can be adopted, a seat's runtime home can be
recorded without a relaunch, an upgrade keeps OpenRig's packaged recovery
skills, and a send to a missing seat is kept and says so.
There are fixes across delivery, workflows and connected assistants, many
contributed by people using OpenRig.

### Before you upgrade

- **Stop the daemon, back up the database, install 0.7.16, then start the
  daemon.** Your agents keep running through a daemon restart; don't use
  `rig down`, which ends them.

  ```sh
  rig daemon stop
  cp "$(rig config get db.path)" "$(rig config get db.path).before-0.7.16"
  npm install -g @openrig/cli@0.7.16   # or your existing installation method
  rig daemon start
  ```

- **Two migrations run before the daemon listens.** Migration 167 adds
  `seat_handover_attempts` (for `rig seat handover --recover`), and migration
  169 adds `seat_runtime_home_records` (for `rig seat record-runtime-home`). Going back to
  0.7.15 after them isn't established; keep the backup. ([#3044](https://github.com/mvschwarz/openrig/pull/3044), [#3220](https://github.com/mvschwarz/openrig/pull/3220))
- **The plugins:** the `openrig` plugin carries the CLI's version, 0.7.16.
  openrig-core moves to 0.1.31, because its skills changed.

### A person's first team

- **A seat whose effective policy is the built-in `standard` or `open` keeps
  the team launch default**, as a seat with no policy does. Any recorded policy
  used to turn the team default off, so choosing `standard` brought more prompts
  than choosing nothing: ordinary `rig` reads, git reads and tests all asked.
  The member's policy decides over the rig's. An explicit seat permission
  choice, a Codex envelope or named Codex profile, a Claude seat's own rules,
  `none`, `locked`, custom, `auto` and `yolo`, and kernel, Pi and terminal seats
  keep their meaning. This keeps the team default; it doesn't apply the whole
  policy, and a seat that keeps it can still ask before the project's own
  commands (see Known limits). The Claude team default includes ask rules for lifecycle commands
  such as `rig up` and `rig down`. The Codex team default does not add
  equivalent per-command ask rules; native settings and explicit permission
  choices still apply. The launch plan now says whether a seat gets the team default's allowances,
  instead of a bare `launch_posture=floor`. OpenRig can't see rules applied in
  project or user native settings files; those seats keep the team default
  alongside them, and keeping it doesn't loosen those rules. ([#3230](https://github.com/mvschwarz/openrig/pull/3230))
- **The `rigs` skill tells a person's own agent to bring a seat's permission,
  trust or hook-review prompt to them as a question** by default, instead of
  answering it itself. It tells the agent to show the prompt, capture the seat
  again before sending, and send the digit or letter the screen shows for their
  choice, never their words, and to ask when the screen shows no key. A yes to
  one prompt isn't a yes to the next, a "don't ask again" choice is picked only
  when they picked it, and an instruction they gave outright lets the agent
  decide that kind of prompt within what they said. The agent is told never to
  record its own answer as the person's. The getting-started guide names each authentication, trust,
  hook-review or permission prompt as the person's to answer before that seat
  gets work. ([#3206](https://github.com/mvschwarz/openrig/pull/3206))
- **After the person answers a prompt a seat stopped at while starting,** the
  `rigs` skill tells their agent to check `rig ps --nodes` again and, when it
  shows `Startup details (<seat>)` ending in `rig seat continue <seat>`, to run
  that command, which delivers the seat's startup instructions in the same
  conversation. When the person's choice is Escape, it tells the agent to send
  the key itself (`rig send <seat>@<rig> $'\e' --dangerously-interact --reason "…"`),
  which is sent once, with no Enter added, and to repeat the prompt check while
  it waits for a seat's result. ([#3271](https://github.com/mvschwarz/openrig/pull/3271))
- OpenRig's MCP instructions tell the assistant to list the team and ask which
  assistant a person means when more than one could be, instead of picking one
  from its own history. `rig mcp serve --front-door` says a request is picked up on
  its own only by a running team seat. ([#3179](https://github.com/mvschwarz/openrig/pull/3179))
- A person's assistant on an external grant sees the team by the name the
  person knows it by, and its members by their roster `label`. The team's name
  comes from the rig's network roster or, when there's none, from the roster
  that declares the rig. A label over 200 characters, or with control
  characters, line or paragraph separators, bidirectional embeddings, overrides
  or isolates, certain invisible formatting characters, or angle brackets, is
  set aside with `label_problem`; the member and the roster still load. ([#3221](https://github.com/mvschwarz/openrig/pull/3221), [#3249](https://github.com/mvschwarz/openrig/pull/3249))
- The `rigs` skill's setup path teaches an assistant that installed OpenRig for
  a person, and that they keep talking to, to keep its own return address, so
  the team's questions come back to it and it answers them with the person's
  exact words. ([#3134](https://github.com/mvschwarz/openrig/pull/3134))

### Recovering the same work

- **An upgrade keeps OpenRig's packaged recovery skills.** After `rig down`, an
  upgrade and `rig up --existing`, a seat's own unedited copies of OpenRig's
  packaged skills, such as `claude-compaction-restore` and
  `seat-continuity-and-handover`, come back at the current packaged contents.
  Before, a packaged skill whose bytes changed in the upgrade wasn't put back:
  the restore named it missing, and the seat came back without it. When the
  upgrade came before `rig down`, the copy used to stay at the earlier version;
  it's brought up to date now. An edited copy (its bytes or a file mode), a
  file OpenRig didn't write and a copy recorded from another source stay as
  they are, and the restore names each. A skill the seat's profile selects
  itself keeps its own restore policy. Other plugins' skills aren't changed.
  It's tested at the unit and source level; see Known limits. ([#3279](https://github.com/mvschwarz/openrig/pull/3279))
- **`rig seat handover <seat> --recover`** adopts the running successor of a
  failed handover, instead of leaving the seat with its retiring occupant.
  Recovery is for Claude seats: it proves the successor's process and identity
  from the failed attempt's record, then records the conversation that process
  holds now as the seat's resume target. When that conversation can't be read,
  the conversation its launch named is recorded instead, with a warning that a
  `/clear` before the recovery would make it stale. Four results are new, all
  only on `--recover`: `no_handover_to_recover`, `handover_attempt_superseded`,
  `recover_runtime_unsupported` and `successor_identity_unproven`. Recovery
  from a real failed handover wasn't checked when this release was tested. ([#3044](https://github.com/mvschwarz/openrig/pull/3044))
- **`rig seat runtime-home <seat>`** shows the runtime home (Claude Code's
  config directory or a Codex home) the seat's next launch uses.
  **`rig seat record-runtime-home <seat> --home <abs> --expect-occupant <gen>
  --expect-original <id> --expect-revision <n> --reason "<why>"`** records the
  one its existing conversation lives under, with no successor, relaunch or
  manual database edit. Recording sets the home used by the seat's next launch.
  A later explicit home change is retained; restoring a selected conversation
  shows and applies the home selected for that original. A stale expectation returns
  `runtime_home_conflict` and applies nothing. The result reports whether the
  home is present and whether the original conversation is found there, and
  reports the running process as unverified. ([#3220](https://github.com/mvschwarz/openrig/pull/3220))
- After a host reboot or a tmux server restart, a `rig seat set-runtime`
  switch that was still before commit settles as `abandoned` once its deadline
  has passed, its staging session is gone and no observed pane shows the staged
  successor. Sends to the seat then go through again. Any sign of the successor
  keeps it pending, and the deadline is an estimate, not proof that nothing is
  in flight. It settles only at daemon start or on
  `rig seat set-runtime <seat> --recover`, and it wasn't tried across a real
  host reboot or tmux server restart. ([#3109](https://github.com/mvschwarz/openrig/pull/3109))
- A manual `rig compact` whose preparation stops at a prompt returns to its
  bounded wait instead of disarming, and sends `/compact` once the seat is idle.
  Nothing is answered for the person, and a typed draft still stops the
  attempt. `rig compact <seat> --state` shows the prompt; an expiry while it
  still shows names `preparation_needs_input`. A manual compaction also no
  longer needs a context-usage reading, so `rig compact <seat> --skip-map` now
  compacts a seat at Claude Code's "Context limit reached" screen even with no
  usage reading (checked once, in Claude Code's default mode). ([#3144](https://github.com/mvschwarz/openrig/pull/3144))
- When managed restore or preparation fails for a seat with no independent
  delegation parent, the recovery notice goes to the receiving agent or kernel
  operator, then to a registered person. Existing notices keep their ids and
  aren't rerouted. ([#3235](https://github.com/mvschwarz/openrig/pull/3235))
- An attached or adopted Claude seat can capture its current conversation's
  resume token from process metadata when no seat-named status-line file
  exists, and Claude's conversation title no longer has to equal the seat name.
  A missing bound pane or an ambiguous session leaves the token unknown. Plain
  external-CLI attachment without a tmux pane stays unverified, and restore
  still relaunches an adopted seat under a derived session name. ([#3242](https://github.com/mvschwarz/openrig/pull/3242))
- `rig launch <rig> --seats <seat>` no longer refuses because another seat in
  the rig is paused or being typed in; the other seats keep their pane, draft,
  guard mode and binding, and a paused target still refuses. `rig launch` also
  takes a seat's session name, including an adopted seat's raw tmux name or its
  `<name>@<rig>` form. A name matching several seats isn't launched. The
  single-seat form returns `seat_ambiguous` with candidates; under `--seats` it
  is listed in `ambiguousSeats` while other unambiguous selections proceed
  normally. If every selection is ambiguous, the reply is `seat_ambiguous`. ([#3184](https://github.com/mvschwarz/openrig/pull/3184))
- For the default `http://127.0.0.1:<port>` target, the TUI's daemon-only
  start (from its crash cart or start-and-return page) passes only the port, so
  it honours the daemon's configured bind, or its default loopback-plus-Tailscale
  bind when none is configured, instead of loopback alone. It no longer promises
  a kernel that isn't listed. ([#3181](https://github.com/mvschwarz/openrig/pull/3181), [#3227](https://github.com/mvschwarz/openrig/pull/3227))

### Delivery, the queue and status

- **A send or row to a missing destination is kept and says so.** A queue row
  whose rig or seat is absent keeps its exact address, with a destination
  advisory (`destination_status`, or `unmatched_destination_seat` for a missing
  seat in a known rig): missing, archived, hosted or unknown. A direct
  send that finds no receiver keeps the message in the sender's outbox; the CLI
  prints "Recorded, not delivered", `--verify` exits nonzero, and `rig walk`
  stops there. No forwarding, retry or reassignment is added. ([#3142](https://github.com/mvschwarz/openrig/pull/3142))
- An otherwise-admitted state-changing park or close stores its supplied
  non-blank `--summary` or `--evidence-ref`, instead of refusing the whole
  update with `summary_evidence_not_persistable`; note-append and re-estimate
  rules remain unchanged. A blank value isn't stored, and the
  receipt names any requested field the stored row doesn't carry. ([#3136](https://github.com/mvschwarz/openrig/pull/3136))
- A draft typed while a conditional Enter's own checks wait is no longer
  submitted with OpenRig's text: the guard refuses with `draft_input_changed`,
  sends no key and leaves the input as it is. The input read and the later key
  write are still separate steps; see Known limits. ([#3176](https://github.com/mvschwarz/openrig/pull/3176))
- A send to a busy Codex seat (seen with 0.167.1 and 0.167.2) whose input is
  empty is delivered once, instead of being pasted and left in the input,
  neither delivered nor held. OpenRig now reads Codex's "tab to queue" hint row,
  and a person's draft under that hint is still held. That's shown by the
  change's own tests; it wasn't checked with the real programs when this
  release was tested. ([#3232](https://github.com/mvschwarz/openrig/pull/3232))
- A notice from `human@host` no longer hints at replying there: the hint says
  that address names no person. ([#3132](https://github.com/mvschwarz/openrig/pull/3132))
- `rig ps` ends each summary line with the daemon it answered from
  (`· daemon <address>`); JSON output is unchanged. ([#3107](https://github.com/mvschwarz/openrig/pull/3107))
- A watchdog records the request's session header as its registering session
  when there is one. That's attribution, not an authenticated identity. ([#3194](https://github.com/mvschwarz/openrig/pull/3194))
- `rig edge add`'s cycle refusal no longer says restore refuses a cycle, and an
  open resumed ceremony episode keeps its name when what counts as coordination
  changes. ([#3163](https://github.com/mvschwarz/openrig/pull/3163), [#3192](https://github.com/mvschwarz/openrig/pull/3192))
- The queue's waiting reads reuse their prepared statements per connection.
  Results don't change, and this isn't claimed to fix a daemon freeze. ([#3214](https://github.com/mvschwarz/openrig/pull/3214))

### Workflows

- When a queue handoff closed a workflow's frontier packet,
  `rig workflow route` to the same target adopts the queue's single handoff
  successor, writing nothing to the queue, and `rig workflow project` records
  the agent's exit on the closed packet without changing its queue history. A
  route that can't adopt returns 409. A write-free replay needs the same
  original `--packet`; a canceled packet isn't treated as terminal; a lone
  handed-off graph packet projected as waiting still reports the graph as
  active; and route doesn't mark a parent workflow recovered. ([#3252](https://github.com/mvschwarz/openrig/pull/3252), [#3255](https://github.com/mvschwarz/openrig/pull/3255))
- `rig workflow list` filters by mission, project, rig, workflow, slice or tag;
  repeated tags combine with AND. ([#3170](https://github.com/mvschwarz/openrig/pull/3170))

### Connected assistants, Codex and tools

- MCP tools whose CLI verb takes `--host` accept a `host` for a registered http
  host: `rig_ps`, `rig_send`, `rig_capture`, and the queue create, show, list,
  update and handoff tools. Only an owner connection can name a remote host; a
  granted connection is refused, and an ssh host gets a teaching error. ([#3010](https://github.com/mvschwarz/openrig/pull/3010))
- `rig mcp token rotate <name>` gives a file-backed MCP grant a fresh token in
  place. Clients must switch: the old token stops matching at the next
  authentication, and there's no grace window. ([#3200](https://github.com/mvschwarz/openrig/pull/3200))
- **Per-seat Codex filesystem policies:** `codex_permissions` has an opt-in
  filesystem form with native read, write and deny rules for that seat's own
  invocation, carried through managed launch, resume, restore and rebuild. A
  concrete conflict in the seat's effective Codex configuration stops the launch
  and names a remedy; a configuration that can't be read keeps the authored
  invocation and reports "policy not verified". The configuration read and the
  start aren't atomic. Codex enforces the rules. A seat's resume command in
  `rig ps` and node detail carries the policy's flags, but not yet its model
  and effort. When this release was tested, enforcement wasn't checked with a
  real Codex seat, and neither were a manual resume with that command nor two
  seats keeping their policies apart. ([#3108](https://github.com/mvschwarz/openrig/pull/3108), [#3239](https://github.com/mvschwarz/openrig/pull/3239))
- The TUI's Projects view can show missions and slices across every registered
  host, each with a status (`ok`, `stale`, `unreachable`, `auth-failed`,
  `unsupported` or `unsupported-transport`). A failed read shows that host's
  last-known rows marked `stale`; that cache is in memory, so after a daemon
  restart a failed host shows no rows. ([#3191](https://github.com/mvschwarz/openrig/pull/3191))
- The `openrig` plugin's README gives GitHub Copilot CLI's install and seat
  steps; Copilot installs the plugin from the repository's main branch, unlike
  the other hosts' release installs. ([#3224](https://github.com/mvschwarz/openrig/pull/3224))
- `rig ps --nodes --json --fields activityState` returns each seat's activity
  object, and `daemon.seat_poll_interval_ms` reports that a change applies after
  a daemon restart. ([#3240](https://github.com/mvschwarz/openrig/pull/3240), [#3241](https://github.com/mvschwarz/openrig/pull/3241))
- `rig context get reference/product-journey-sdlc.md` resolves. ([#3208](https://github.com/mvschwarz/openrig/pull/3208))
- The `rigs` skill says how to follow a task handed on to another host
  (`rig queue show <id> --host <host>`), and that `rig queue list` shows 100
  rows by default. ([#3213](https://github.com/mvschwarz/openrig/pull/3213))
- `scripts/portability-report.mjs --strict` exits 1 when the report finds
  matches; without it nothing changes. ([#3202](https://github.com/mvschwarz/openrig/pull/3202), [#3226](https://github.com/mvschwarz/openrig/pull/3226))
- Docs and tests: [#3197](https://github.com/mvschwarz/openrig/pull/3197), [#3201](https://github.com/mvschwarz/openrig/pull/3201) and [#3203](https://github.com/mvschwarz/openrig/pull/3203).

### Behaviour that changed

- **`standard` and `open` seats keep the team default.** A seat whose
  effective policy is the built-in `standard` or `open` now launches with the
  team default's allowances, as a seat with no policy does. Before, any
  recorded policy turned the team default off. ([#3230](https://github.com/mvschwarz/openrig/pull/3230))
- **A state-changing park or close carrying `--summary` or `--evidence-ref` is
  applied** instead of refused. ([#3136](https://github.com/mvschwarz/openrig/pull/3136))
- **`rig ps` summary lines end with `· daemon <address>`.** ([#3107](https://github.com/mvschwarz/openrig/pull/3107))

### Known limits

- **Restore's overall result:** a rig can still read `fully_restored` while a
  seat restore didn't start (one claimed or added after its roster or snapshot
  was recorded), or a seat kept in its external CLI attachment, goes unnamed.
  A seat restore left as a bare shell after "Harness not started" still counts
  as running in `rig ps`. `restore-check` can also say "Restore tries …" for a
  self-attached member that restore leaves out; that member isn't restored.
- **Draft-aware delivery ([#3076](https://github.com/mvschwarz/openrig/issues/3076)):** typing after the guard's final check and before
  the paste can still leave the notice beside the person's draft. In the tested
  append-mode schedule Enter was refused and nothing was submitted or deleted;
  this is not a guarantee for every interleaving. Before a conditional Enter,
  text typed after OpenRig's input read can still be submitted with OpenRig's
  text; [#3176](https://github.com/mvschwarz/openrig/pull/3176) moved OpenRig's own checks before that read. Neither [#3097](https://github.com/mvschwarz/openrig/pull/3097)'s nor
  [#3176](https://github.com/mvschwarz/openrig/pull/3176)'s narrowing is checked with the real programs on this release.
- **Draft-aware delivery with a wide Claude Code footer:** with Claude Code's
  full-width auto-update-failure footer on screen (seen at 200x50), a seat in
  the opt-in draft-aware typing mode whose input is empty can hold an ordinary
  send instead of delivering it. The message is kept, not lost, and
  `rig seat held-messages` shows it.
- **Seats at the edit floor can stop for approval, OpenRig's own commands
  included.** A Claude seat running at the harness's edit floor can ask for
  approval before shell commands, including OpenRig's own read-only `rig`
  commands such as `rig whoami` and `rig queue show`. A seat with the built-in
  `standard` or `open` policy now keeps the team default; other recorded
  choices keep their meaning, and the launch plan says whether a seat gets the
  team default's allowances. A seat that keeps the team default can still ask
  before the project's own commands, such as running its tests or `git add`
  and `git commit`. Each prompt waits until someone approves it, in the seat or
  through your own agent, so a team can stall while nobody answers.
- **A question about a seat's prompt can wait with the kernel operator.** If
  you aren't registered as the team's person, OpenRig's question about a seat's
  prompt doesn't reach you; it waits with the kernel operator. The kernel
  operator's offer to register you mentions pairing, but seat questions need a
  registered person too. Registering wasn't tested as a fix for this. This is
  OpenRig's own question, separate from your agent reading a seat's screen and
  bringing its prompt to you.
- **Approvals your agent recorded:** In one Claude setup, your agent recorded
  approvals it made itself as "Person approved". Those entries alone do not
  establish your approval; check the conversation to see who actually decided.
- **A new Claude agent's startup text can stay unsent in its input box while
  the seat reads ready.** Press Enter in its terminal.
- **Managed compaction with Claude Code 2.1.322** (other versions weren't run;
  0.7.15 behaves the same):
  - If someone has typed text in a Claude seat's input box when managed
    compaction runs, OpenRig's `/compact` can be sent as part of that text
    instead of as a command. The seat isn't compacted, but
    `rig compact --state` reports the compaction, restore and audit as sent.
    Make sure the input box is empty before compacting, and check that the
    seat actually compacted.
  - With the draft-aware typing guard turned on, Claude Code 2.1.322 can leave
    managed compaction's long preparation prompt unsent (it shows as
    `[Pasted text #1]`), and the attempt stops as `preparation_incomplete`.
- **Packaged skills across an upgrade ([#3279](https://github.com/mvschwarz/openrig/pull/3279)):** a Claude seat that loads the
  vendored openrig-core plugin reads these skills from the plugin, so it keeps
  no seat copies to follow. A resumed Codex conversation isn't sent its skill
  catalog again until a fresh start; the files on disk are current. When an
  upgrade changes only one file's mode and another file's bytes, and
  `rig down` had already removed the first file, the copy is kept and named
  rather than followed. If saving a skill's new record fails, files whose
  source changed are named missing, as before, and a later restore tries
  again.
- **Linked Codex config files:** when a Codex seat's `config.toml` or
  `hooks.json` is a symbolic link, OpenRig records its hook trust under the
  link's target, as in 0.7.14. A change to key it by the file's own name isn't
  in this release, and such a seat may be asked to review hooks again. With a
  linked `config.toml`, OpenRig can also miss a setting stored for it that
  turns OpenRig's hooks off, and set those hooks up anyway when it moves them
  into `hooks.json`. ([#3078](https://github.com/mvschwarz/openrig/issues/3078))
- **Daemon memory:** 0.7.14's comparison under load established neither equal
  memory nor a regression against 0.7.13. This release makes no memory claim.
- **From 0.7.15:** [its known limits](https://github.com/mvschwarz/openrig/releases/tag/v0.7.15)
  still apply, except where this release changes them: [#3232](https://github.com/mvschwarz/openrig/pull/3232) repairs the
  input read behind the busy Codex seat case, [#3230](https://github.com/mvschwarz/openrig/pull/3230) changes which seats launch at the edit floor,
  and [#3176](https://github.com/mvschwarz/openrig/pull/3176) narrows the conditional Enter window described above. 0.7.15's
  other limits weren't re-checked for this release unless named here.

### Credits

Thanks to @DeryFerd, @billbenetti, @EZotoff, @Kayhusk, @dajiaohuang,
@cavalcanticampos and @w4rc0n for merged contributions. Thanks also for the
reports behind these fixes: @billbenetti ([#2985](https://github.com/mvschwarz/openrig/issues/2985), [#2728](https://github.com/mvschwarz/openrig/issues/2728)), @KM199
([#3103](https://github.com/mvschwarz/openrig/issues/3103)) and @Kayhusk ([#3193](https://github.com/mvschwarz/openrig/issues/3193)).

## [0.7.15]

OpenRig 0.7.15 is a patch for steadier, more truthfully reported teams. A busy
daemon does less repeated synchronous work on a few read paths and names more
of what it was doing when it stalls. `rig daemon start` waits longer for a slow
start, and restore tries a saved conversation when an eligible seat has no
saved startup context. There are fixes across delivery, Slack replies, Codex seats and
connected assistants, many contributed by people using OpenRig. See Known
limits for what this release doesn't fix.

### Before you upgrade

- **Stop the daemon, back up the database, install 0.7.15, then start the
  daemon.** Your agents keep running through a daemon restart; don't use
  `rig down`, which ends them.

  ```sh
  rig daemon stop
  cp "$(rig config get db.path)" "$(rig config get db.path).before-0.7.15"
  npm install -g @openrig/cli@0.7.15   # or your existing installation method
  rig daemon start
  ```

- **One migration runs before the daemon listens.** Migration 165 adds four
  columns and two indexes to `activity_grants`, binding a runner's activity
  credentials to its actual launch. Going back to 0.7.14 after it isn't
  established; keep the backup. ([#3060](https://github.com/mvschwarz/openrig/pull/3060))
- **A slow start:** `rig daemon start` now gives the daemon child it started a
  180-second readiness budget, instead of 20 s, and prints
  "Waiting for daemon child <PID> readiness (…s elapsed; 180s limit)" about
  every 20 s. A quick start still returns at once, and a child that exits ends
  the wait. Let the wait finish. The budget bounds scheduling: synchronous work
  can run past the budget. A child still not ready when that budget is
  exhausted is reported pending as before: "Daemon startup is pending after the readiness deadline".
  Readiness remains unconfirmed; the child keeps running and the startup
  reservation is retained. Inspect the address and log it prints, and don't
  start it again until its restart steps are done: stop the named child PID and
  wait for it to exit, inspect `daemon-start.lock`, and only when both recorded
  launcher and child PIDs are absent, archive the lock and run
  `rig daemon start`. `rig daemon stop` cannot stop that unpublished child. ([#3118](https://github.com/mvschwarz/openrig/pull/3118))
- **The plugins:** the `openrig` plugin carries the CLI's version, 0.7.15.
  openrig-core moves to 0.1.30, because its skills changed.

### Under load

- The wake ladder reads its prompt-refusal candidates from the open rows,
  instead of scanning the whole transition log on every tick. It returns the
  same rows. This removes one repeated scan; it isn't a measured fix for every
  stall. ([#3098](https://github.com/mvschwarz/openrig/pull/3098))
- The execution view's candidate read steps through the queue in windows and,
  on its cooperative path, yields to the event loop between them, so a mission
  filter that matches few rows no longer holds the loop for a whole history
  walk. One large row, or the history count, can still take time. Inside a
  transaction, on a memory or temporary database, or on a non-WAL file, the
  candidate read keeps its synchronous fallback. ([#3122](https://github.com/mvschwarz/openrig/pull/3122))
- Snapshot refreshes share process listings where each seat's order and the
  2 s freshness allow; each seat still gets its two ordered observations and
  its own fallback. The reduction is derived from the source, not measured. ([#3154](https://github.com/mvschwarz/openrig/pull/3154))
- The slow-operation log adds three queue sites and three selected steps of an
  ordinary nodes read: `nodes.inventory.build`,
  `nodes.inventory.activity_sync` and `nodes.inventory.terminal_work`. These
  nodes records are written after a slow call completes; a missing record does
  not rule out unfinished work or work outside those steps. This changes no
  behaviour. ([#3100](https://github.com/mvschwarz/openrig/pull/3100), [#3138](https://github.com/mvschwarz/openrig/pull/3138))

### Restore and seats

- For an eligible seat in a rig with pods that restore starts in its own pane,
  a resume token with no saved startup context now lets restore try the saved
  conversation with an empty plan. It records the `startup_context` gap. A
  successful resume with that gap makes the rig read `partially_restored`; a
  missing conversation or failed start keeps its own status. No saved startup
  plan is replayed or saved startup-context row written; the adapter's ordinary
  bootstrap and existing skill restoration still run. An external CLI
  attachment is kept, no-token seats still wait for a decision, and legacy
  seats are unchanged. `restore-check` reads an eligible seat with a token
  yellow; for one with no saved context and no eligible token, it points to the
  read-only `rig up <rig> --existing --plan` preview. ([#3177](https://github.com/mvschwarz/openrig/pull/3177))
- When `rig seat restart --keep-conversation` refuses a recoverable seat whose
  tmux session is gone, it names the way back: `rig launch '<rig>' '<node>'`
  (add `--plan` to preview). ([#3135](https://github.com/mvschwarz/openrig/pull/3135))
- `restore-check` and a full restore warn when a snapshot recorded a named
  Codex profile that the current seat has cleared; restore uses the current
  selection. Nothing is refused. ([#3155](https://github.com/mvschwarz/openrig/pull/3155))
- A context-usage watchdog reads its own seat's current occupant, not an
  archived generation's. A context watch whose seat can't be pinned, or has no
  recorded tenure, skips that tick with its reason instead of ending. ([#3027](https://github.com/mvschwarz/openrig/pull/3027), [#3139](https://github.com/mvschwarz/openrig/pull/3139))

### Delivery and people

- Right before an automatic paste into a seat with the draft-aware guard,
  OpenRig re-checks: it holds the paste after recent client activity, re-reads
  the input after a short wait, and holds when tmux can't be read. The message
  is held and retained; `rig seat held-messages` shows it. An ordinary guarded
  paste waits about 300 ms longer. This narrows [#3076](https://github.com/mvschwarz/openrig/issues/3076)'s window; it doesn't close it.
  This is shown by the change's own tests; it's not yet checked with the real
  programs on this release. ([#3097](https://github.com/mvschwarz/openrig/pull/3097))
- A terminal seat whose tmux session runs under another name gets the exact
  text of a send, and a queued wake no longer types OpenRig's From/To envelope
  into its shell. ([#3074](https://github.com/mvschwarz/openrig/pull/3074))
- When the arrival note is recorded before the answer is routed, an answer to
  a reply in an older Slack thread posts back into that thread, not as a new
  top-level message; see Known limits for when it posts top-level. Only the
  conversation's newest thread answers a parked question, as before. ([#3120](https://github.com/mvschwarz/openrig/pull/3120))
- Slack previews on posts to a person are a setting: `rig slack setup --unfurl on|off`,
  and `rig slack status` shows which is in effect from the connector's next
  rewire. The default is off; see "Behaviour that changed". ([#3157](https://github.com/mvschwarz/openrig/pull/3157))

### Connected assistants

- An assistant that passes its team's display name as `rig_team`'s `rigId` is
  told to leave `rigId` out to see its own team, and a hosted member with no
  wake trigger is told it picks up work when its person asks, or on a schedule
  they set. ([#3104](https://github.com/mvschwarz/openrig/pull/3104))
- An external grant that works its own inbox is told only about the tools it's
  offered. ([#3140](https://github.com/mvschwarz/openrig/pull/3140))
- The TUI keeps connected assistants' check-in lines when a rig's seat
  inventory can't be read, with the error beside them. ([#3105](https://github.com/mvschwarz/openrig/pull/3105))
- The `openrig` plugin needs Claude Code 2.1.119 or later. On earlier versions,
  with the plugin's OpenRig seat setting left blank, Claude Code drops its MCP
  server: the skill loads, but the agent has no OpenRig tools. ([#3137](https://github.com/mvschwarz/openrig/pull/3137))

### Codex, runners and harnesses

- **OpenRig renews its own changed Codex hook approvals.** When a new
  openrig-core changes one of OpenRig's six Codex hook declarations, the launch
  that installs it renews those approvals from OpenRig's own record instead of
  stopping at Codex's hook review. This runs at daemon start in the daemon's
  Codex home, when hooks are on and a Codex seat selected openrig-core, and at
  each such seat's launch in its own Codex home. It renews only when the
  installed plugin matches the shipped one and every current approval matches
  OpenRig's saved record. A person's own choice in any layer OpenRig reads
  keeps the review; profile files passed with `-p` aren't read. No real Codex
  seat ran in its tests. ([#3143](https://github.com/mvschwarz/openrig/pull/3143))
- A Codex seat's resume command in the node inventory and detail panel is
  built from what a real resume uses, with a label when the recorded launch
  differs. Workspace options that aren't recorded per launch can still read as
  a match. ([#3043](https://github.com/mvschwarz/openrig/pull/3043))
- Runner activity grants are bound to the actual launch, and the
  replacement's activation revokes its predecessor's grant. A grant made before
  this release stays tied to the seat's occupant until then. A grant that can't
  be bound never blocks a launch or restore. This attributes reports to
  the run OpenRig selected; it doesn't prove a runner's identity. ([#3060](https://github.com/mvschwarz/openrig/pull/3060))
- Terminal views find tmux again when its cached path is gone, instead of
  tiles exiting 126 until a daemon restart. ([#3129](https://github.com/mvschwarz/openrig/pull/3129))
- A `SKILL.md` with CRLF line endings is discovered and reaches a seat's
  managed plugin loadout. ([#3153](https://github.com/mvschwarz/openrig/pull/3153))
- `rig context work-install --mission <missing>` warns that the mission
  doesn't exist, and `missionRoot` reads null; the exit code is unchanged. ([#3141](https://github.com/mvschwarz/openrig/pull/3141))
- OpenRig's own transitions (`daemon@kernel` and `system:*`) no longer count
  toward ceremony amplification, and the post-restore audit message matches
  the restore skill. ([#3124](https://github.com/mvschwarz/openrig/pull/3124), [#3127](https://github.com/mvschwarz/openrig/pull/3127))

### Behaviour that changed

- **Slack previews:** posts to a person no longer show link and media previews
  by default. An existing install stops showing them after its next connector
  rewire or daemon restart. Run `rig slack setup --unfurl on` to turn them back
  on; earlier previews aren't removed. ([#3157](https://github.com/mvschwarz/openrig/pull/3157))
- **Restore of an eligible seat with a resume token and no startup context**
  now tries its saved conversation, and a successful resume reads
  `partially_restored`. It used to stop with "Harness not started: no startup
  context" and read the rig not restorable. ([#3177](https://github.com/mvschwarz/openrig/pull/3177))

### Known limits

- **Daemon start:** the longer readiness budget doesn't identify or cure the
  cause of a slow start, synchronous work can run past the budget, and a child
  still not ready when that budget is exhausted stays pending. ([#3118](https://github.com/mvschwarz/openrig/pull/3118))
- **Daemon memory:** 0.7.14's comparison under load established neither equal
  memory nor a regression against 0.7.13. This release makes no memory claim.
- **Restore's overall result:** a rig can still read `fully_restored` while a
  seat restore didn't start (one claimed or added after its roster or snapshot
  was recorded), or a seat kept in its external CLI attachment, goes unnamed.
  A seat restore left as a bare shell after "Harness not started" still counts
  as running in `rig ps`. `restore-check` can also say "Restore tries …" for a
  self-attached member that restore leaves out; that member isn't restored.
- **Draft-aware delivery ([#3076](https://github.com/mvschwarz/openrig/issues/3076)):** typing after the guard's final check and before
  the paste can still leave the notice beside the person's draft. In the tested
  append-mode schedule Enter was refused and nothing was submitted or deleted;
  this is not a guarantee for every interleaving. The prior conditional-send
  Enter-window case is unchanged: characters typed during OpenRig's last checks
  before Enter submitted with OpenRig's text.
- **Draft-aware delivery with a wide Claude Code footer:** with Claude Code's
  full-width auto-update-failure footer on screen (seen at 200x50), a seat in
  the opt-in draft-aware typing mode whose input is empty can hold an ordinary
  send instead of delivering it. The message is kept, not lost, and
  `rig seat held-messages` shows it. On 0.7.14, the clipped footer at 80x24
  didn't do this.
- **Draft-aware delivery to a busy Codex seat:** on Codex (seen with 0.167.1
  and 0.167.2), a send to a seat in the opt-in draft-aware typing mode while
  it's busy can be pasted into its input without Enter. The message isn't
  delivered, and it isn't kept for `rig seat held-messages`. A deliberate send
  reports failed, and its text stays in the seat's input box. This was seen on
  0.7.12 and 0.7.14, and there's no fix for it in this release.
- **Seats at the edit floor can stop for approval, OpenRig's own commands
  included.** A Claude seat running at the harness's edit floor can ask for
  approval before shell commands, including OpenRig's own read-only `rig`
  commands such as `rig whoami` and `rig queue show`. Choosing a built-in
  policy such as standard when your team is set up doesn't change that at
  launch: the plan shows `launch_posture=floor`. Each prompt waits until
  someone approves it, in the seat or through your own agent, so a team can
  stall while nobody answers.
- **Approvals your agent recorded:** In one Claude setup, your agent recorded
  approvals it made itself as "Person approved". Those entries alone do not
  establish your approval; check the conversation to see who actually decided.
- **A new Claude agent's startup text can stay unsent in its input box while
  the seat reads ready.** Press Enter in its terminal.
- **Linked Codex config files:** when a Codex seat's `config.toml` or
  `hooks.json` is a symbolic link, OpenRig records its hook trust under the
  link's target, as in 0.7.14. A change to key it by the file's own name isn't
  in this release, and such a seat may be asked to review hooks again. With a
  linked `config.toml`, OpenRig can also miss a setting stored for it that
  turns OpenRig's hooks off, and set those hooks up anyway when it moves them
  into `hooks.json`. ([#3078](https://github.com/mvschwarz/openrig/issues/3078))
- **Slack reply threads:** recording the arrival note is best effort: a failed
  write is not retried and that answer posts top-level. Creating the message
  and recording the arrival note are separate writes, so a notification can
  also be posted before the note is recorded, with the same top-level outcome.
  The person's message is kept. ([#3120](https://github.com/mvschwarz/openrig/pull/3120))
- **From 0.7.14:** [its known limits](https://github.com/mvschwarz/openrig/releases/tag/v0.7.14)
  still apply, except where this release changes them. [#3105](https://github.com/mvschwarz/openrig/pull/3105) fixes the
  TUI tables' dropped check-in line, and [#3097](https://github.com/mvschwarz/openrig/pull/3097) narrows the draft-aware paste
  window described above, as its own tests show. 0.7.14's other limits weren't
  re-checked for this release unless named here.

### Credits

Thanks to @dajiaohuang, @Kayhusk, @billbenetti, @Aummadour, @smota,
@vanducng, @zichen0116 and @Nikhila-Dhevi-R for merged contributions. Thanks
also for the reports behind these fixes: @Aummadour ([#2989](https://github.com/mvschwarz/openrig/issues/2989)), @vanducng
([#3128](https://github.com/mvschwarz/openrig/issues/3128)), @Alejandro-SJ ([#2990](https://github.com/mvschwarz/openrig/issues/2990)), @billbenetti ([#2976](https://github.com/mvschwarz/openrig/issues/2976)) and @Kayhusk
([#3131](https://github.com/mvschwarz/openrig/issues/3131)).

## [0.7.14]

OpenRig 0.7.14 is a patch for steadier circulation on a busy team. A burst of node
reads now takes turns. In the change's own tests, a health check or a queue read
then waited for one step of it instead of the whole burst; a comparison under
load didn't attribute that gain to this change. Bounded queue listings over a
long retained history use indexes instead of scanning it. An assistant connected to
your team can reach a seat by the name its team shows, connected assistants
appear in `rig ps` and the TUI, and setup guidance tells the agent to fit a
first team to your logins. There are fixes across delivery, seats and the TUI,
many contributed by people using OpenRig. See Known limits for what this
release doesn't fix.

### Before you upgrade

- **Stop the daemon, back up the database, install 0.7.14, then start the
  daemon.** Your agents keep running through a daemon restart; don't use
  `rig down`, which ends them.

  ```sh
  rig daemon stop
  cp "$(rig config get db.path)" "$(rig config get db.path).before-0.7.14"
  npm install -g @openrig/cli@0.7.14   # or your existing installation method
  rig daemon start
  ```

- **Three migrations run before the daemon listens.** Migration 163 adds the
  `network_installations` table and four columns to `network_bindings`.
  Migrations 164 and 166 build indexes. The author's measurement of 166 took
  3.47 s on 28,976 rows, not a real installation's size, so a large database can
  take longer. The write overhead, and going back to 0.7.13 after these three
  migrations, aren't established; keep the backup. ([#3007](https://github.com/mvschwarz/openrig/pull/3007), [#3008](https://github.com/mvschwarz/openrig/pull/3008), [#3090](https://github.com/mvschwarz/openrig/pull/3090))
- **If the start is reported pending:** the CLI waits 20 s, then may print
  "Daemon startup is pending after the readiness deadline". Readiness remains
  unconfirmed. It leaves the child running and the startup reservation
  retained, without recording the daemon. Inspect the address and log it
  prints. The child may later answer, and status can then report it running,
  but that does not finish this start's recording or release its reservation.
  Don't start it again until the steps below are done. The message's restart
  steps stop that child and clear the reservation: stop the named child PID and
  wait for it to exit, inspect `daemon-start.lock`, and only when both recorded
  launcher and child PIDs are absent, archive the lock and run
  `rig daemon start`. On a large database the new start can be reported pending
  again; reaching a recorded start this way hasn't been tested.
  `rig daemon stop` cannot stop that unpublished child.
- **The `openrig` plugin carries the CLI's version, 0.7.14; openrig-core stays
  0.1.29.**

### Under load

- Node reads (`rig ps --nodes`, the TUI, several agents at once) take turns,
  one step at a time. In the change's own tests, health checks and queue reads
  were no longer held behind a whole burst. A comparison under load didn't
  attribute a gain to this change: health checks and queue reads were faster
  for the release as a whole, `rig ps --nodes` showed no change, and sends were
  inconclusive. ([#3101](https://github.com/mvschwarz/openrig/pull/3101))
- Bounded queue listings over retained history use indexes for their ordering
  and for live and archived owner notifications. ([#3090](https://github.com/mvschwarz/openrig/pull/3090))
- Codex seats re-checked in one readiness poll share process listings where
  each seat's observation order and the 2 s freshness allow; each keeps its own
  later observation and its own fallback. ([#3061](https://github.com/mvschwarz/openrig/pull/3061))
- New tmux servers raise their soft open-file limit to 8,192 or the hard limit
  where they can, keeping an already higher limit. This makes descriptor
  exhaustion less likely as panes and viewers add up; servers already running
  keep their limits. ([#3070](https://github.com/mvschwarz/openrig/pull/3070))
- A delegation parent gets one standing notice per child seat for unclaimed
  rows, not one per row, and held work gets its notice back when its typing
  hold clears. ([#3049](https://github.com/mvschwarz/openrig/pull/3049), [#3082](https://github.com/mvschwarz/openrig/pull/3082))

### Your team and the people it works for

- An assistant connected over MCP reaches a seat by its plain name, stored
  under the seat's actual session; an unknown name, or one several seats match,
  says so. ([#3088](https://github.com/mvschwarz/openrig/pull/3088))
- Connected assistants appear, with their check-in, in `rig ps`, `rig_team` and
  the TUI's tables, and their person sees plain tool titles. ([#3057](https://github.com/mvschwarz/openrig/pull/3057), [#3058](https://github.com/mvschwarz/openrig/pull/3058), [#3092](https://github.com/mvschwarz/openrig/pull/3092))
- `rig doctor` and setup say a login is needed when a seat you start runs on
  that harness. The operator is taught to check each seat's runtime against
  your logins before launch, name any missing sign-in and let you choose.
  ([#3077](https://github.com/mvschwarz/openrig/pull/3077))
- When the readable person registry holds nobody, `rig daemon start` and
  `rig gateway participants` tell the setup agent to offer registration. The
  kernel operator is taught to include that offer in its greeting and register
  only on your yes. ([#3041](https://github.com/mvschwarz/openrig/pull/3041), [#3071](https://github.com/mvschwarz/openrig/pull/3071))
- A team your agent hands work to knows how to ask you a question, and your
  answer wakes it. A click on an ask with several questions records that
  choice; the ask stays open until the last one. ([#3059](https://github.com/mvschwarz/openrig/pull/3059), [#3045](https://github.com/mvschwarz/openrig/pull/3045))
- A pairing request's description of itself is quoted wherever it's shown. ([#3067](https://github.com/mvschwarz/openrig/pull/3067))
- `rig queue list` takes exact `--tag`, `--mission` and `--slice` filters, and
  several tags must all match. ([#3066](https://github.com/mvschwarz/openrig/pull/3066))
- A skill-only edition of the `openrig` plugin, for Claude's plugin directory,
  follows handed-on work and keeps its reply route. ([#3056](https://github.com/mvschwarz/openrig/pull/3056), [#3075](https://github.com/mvschwarz/openrig/pull/3075))

### Fixes

- An ordinary send is refused as needing input while an open Claude Code or
  Codex `/model` picker is positively identified; nothing is typed. Close the
  picker before trying to deliver the message. This is shown by the change's
  own tests; it hasn't yet been checked with the real Claude Code and Codex
  programs on this release. ([#3083](https://github.com/mvschwarz/openrig/pull/3083))
- On a resume of a Codex seat's own conversation in a rig with pods, including
  `rig up --existing`, OpenRig avoids adding missing guidance blocks to the
  repository's tracked `AGENTS.md` when Codex is 0.164.0 or later, no guidance
  file or developer instructions are configured, and the configuration and
  block sources can be read. ([#3039](https://github.com/mvschwarz/openrig/pull/3039))
- With `recovery.auto_drive_provider_prompts` on, Claude Code's gated-grants
  trust check is never answered for you, and the plain trust prompt is answered
  "Yes". ([#3073](https://github.com/mvschwarz/openrig/pull/3073))
- `rig terminal open --provider herdr` reuses a live Herdr workspace, and Rex
  tiles show the seat's agent and its activity. ([#3068](https://github.com/mvschwarz/openrig/pull/3068), [#2992](https://github.com/mvschwarz/openrig/pull/2992))
- `rig broadcast` prints a held recipient as retained, not sent. ([#3054](https://github.com/mvschwarz/openrig/pull/3054))
- Account erasure also removes OpenRig's own wakes and notices for that
  account's seats. ([#3089](https://github.com/mvschwarz/openrig/pull/3089))
- A snapshot without sessions returns its `invalid_snapshot_data` blocker
  instead of throwing a TypeError; the restore still stops there. A retried
  no-launch import recovers the original rig by its operation ID. ([#3069](https://github.com/mvschwarz/openrig/pull/3069), [#3042](https://github.com/mvschwarz/openrig/pull/3042))
- A rebuilt briefing limits optional superseded recap paths to the newest
  three by default when one folder covers that history; the current recap and
  all artifact records remain. Other layouts keep the full list, and
  `output.rebuild_recaps` set to 0 lists all paths. ([#3055](https://github.com/mvschwarz/openrig/pull/3055))
- `rig compact --state` names the input check that stopped a managed
  compaction, and the TUI's graph shows a seat the daemon reads as unknown as
  unknown. ([#3053](https://github.com/mvschwarz/openrig/pull/3053), [#3046](https://github.com/mvschwarz/openrig/pull/3046))
- Setting a context-pressure threshold explains when an environment override
  inverts the pair, and `rig workflow validate` warns that harness pins aren't
  checked against seats. ([#2567](https://github.com/mvschwarz/openrig/pull/2567), [#3102](https://github.com/mvschwarz/openrig/pull/3102))
- The config browser's entries say each setting's type, choices, range, format
  and write route. ([#3050](https://github.com/mvschwarz/openrig/pull/3050))

### Experimental

- `rig network` is experimental, unsupported and at your own risk. Its connector
  isn't inert: the daemon starts it, sweeps leftover credential folders and
  schedules local rounds even with no binding. ([#3007](https://github.com/mvschwarz/openrig/pull/3007), [#3084](https://github.com/mvschwarz/openrig/pull/3084))
- A grant service can hold back only new work under its fair-use limit, and an
  app can read what needs a person, and the answers to it, by link. ([#3048](https://github.com/mvschwarz/openrig/pull/3048), [#3008](https://github.com/mvschwarz/openrig/pull/3008))

### Behaviour that changed

- **Node reads:** a nodes response is no longer one snapshot across its steps,
  and in a burst each nodes response comes later: about 43 ms against 21 ms
  median in a 24-request burst. One very large rig is still one step. ([#3101](https://github.com/mvschwarz/openrig/pull/3101))
- **An assistant naming a seat now hears three errors:** `destination_ambiguous`
  (several seats match; the candidates are listed), `destination_not_found` (no
  seat it can reach has that name) and `destination_unchecked` (the team
  couldn't be read; try again). ([#3088](https://github.com/mvschwarz/openrig/pull/3088))

### Known limits

- **Queue listings:** the new indexes aren't a cure for every stall. Listings of
  active work showed no gain, one case was slower, and writes weren't measured. ([#3090](https://github.com/mvschwarz/openrig/pull/3090))
- **Daemon memory:** in a before-and-after comparison under load, the daemon's
  resident anonymous memory and its memory when idle afterwards had medians
  about 23-25 MiB higher on 0.7.14 than on 0.7.13, but the two versions' runs
  overlapped. Neither equal memory nor a regression is established.
- **Draft-aware delivery ([#3076](https://github.com/mvschwarz/openrig/issues/3076)):** an automatic OpenRig notice can still be left beside
  a draft started during delivery. In the reproduced paste-window cases the person's draft
  stayed intact and no Enter was sent, but OpenRig's text stayed in the input.
  Those cases don't cover a later window. On a conditional send, one that names
  the conversation it expects, an isolated test with a scripted terminal showed
  characters typed while OpenRig ran its last checks before Enter submitted
  together with OpenRig's text, and the send reported success. The same test
  reproduces it on 0.7.13. It hasn't been tested with a real client or model.
- **The TUI's tables** can drop a connected assistant's check-in line when its
  rig's seat inventory can't be read; `rig roster` still prints it. ([#3105](https://github.com/mvschwarz/openrig/pull/3105) isn't in this release)
- **Repository guidance on restore:** rigs without pods, old or unknown Codex
  versions, configured guidance and unreadable configuration keep the existing
  file path. Fresh, fork and handover launches are outside this resume fix.
  Existing managed blocks may still refresh, and the seat-skills line still
  belongs to the file writer; check `git status`. A block whose source can't be
  read is reported missing.
- **Linked Codex config files:** when a Codex seat's `config.toml` or
  `hooks.json` is a symbolic link, OpenRig records its hook trust under the
  link's target, as in 0.7.13. A change to key it by the file's own name isn't
  in this release, and such a seat may be asked to review hooks again. With a
  linked `config.toml`, OpenRig can also miss a setting stored for it that
  turns OpenRig's hooks off, and set those hooks up anyway when it moves them
  into `hooks.json`. ([#3078](https://github.com/mvschwarz/openrig/issues/3078))
- **From 0.7.13:** [its known limits](https://github.com/mvschwarz/openrig/releases/tag/v0.7.13)
  still apply, except where this release fixes them. The runtime fixes cover
  adding missing guidance on the eligible Codex resumes described above
  ([#3039](https://github.com/mvschwarz/openrig/pull/3039)) and the unquoted pairing description ([#3067](https://github.com/mvschwarz/openrig/pull/3067)). The fix for
  recognized model pickers ([#3083](https://github.com/mvschwarz/openrig/pull/3083)) is shown by the change's own tests and
  hasn't yet been checked with the real programs on this release.
  This release also changes the operator-first registration ([#3041](https://github.com/mvschwarz/openrig/pull/3041),
  [#3071](https://github.com/mvschwarz/openrig/pull/3071)) and pre-launch login guidance ([#3077](https://github.com/mvschwarz/openrig/pull/3077)). In a few test
  runs with real agents, the operator offered registration once in its
  greeting, on Claude Code and on Codex (one run each); a no registered nobody,
  and a yes registered the default person. The person saw the offer in 3 of 4
  runs; in the fourth, the setup agent didn't pass the operator's offer on.
  The login guidance worked in both runs tested, once from the setup agent and
  once from the operator. 0.7.13's other limits weren't re-checked for this
  release unless named here.

### Credits

Thanks to @Kayhusk, @billbenetti, @cavalcanticampos, @Aummadour, @Tankard,
@w4rc0n and @Totopo27 for merged contributions. Thanks also for the reports
behind these fixes: @Kayhusk ([#3035](https://github.com/mvschwarz/openrig/issues/3035)), @Tankard ([#2583](https://github.com/mvschwarz/openrig/issues/2583)),
@dajiaohuang ([#2529](https://github.com/mvschwarz/openrig/issues/2529)), @billbenetti ([#2728](https://github.com/mvschwarz/openrig/issues/2728)), @emilio-gagliardi ([#3087](https://github.com/mvschwarz/openrig/issues/3087)), @korallis
([#161](https://github.com/mvschwarz/openrig/issues/161)) and @w4rc0n ([#3017](https://github.com/mvschwarz/openrig/issues/3017)).

## [0.7.13]

OpenRig 0.7.13 is a patch for people running their own agent teams. When you answer a runner's permission request, you now get a
note back saying who decides it, and the runner wakes on the decision. The
agent that reads your answers is told what an answer typed at your machine
means and how to ask you back. `rig daemon start` tells the agent setting
OpenRig up to offer to register you when nobody is registered yet, and a Claude
seat whose usage-limit message states a reset time waits for it instead of being
retried. There are fixes across delivery,
handover and recovery, the TUI and speed, many contributed by people using
OpenRig. In our tests, a first Claude user (with Codex absent) and a first Codex
user each went from a fresh install to a built, independently reviewed and
committed change. Two repairs aren't in this release: see Known limits.

### Before you upgrade

- **Back up the database, install 0.7.13, then restart the daemon:** `rig daemon stop`,
  copy the database file (`rig config get db.path` prints its path), install
  OpenRig 0.7.13 using your existing installation method, then `rig daemon start`. Your agents keep running through a daemon restart; don't
  use `rig down`, which ends them. Three migrations run on the daemon's first start: 160 and 161 (for the experimental hub connector below)
  and 162 (indexes for session reads). Going back to 0.7.12 after them isn't
  established. ([#2993](https://github.com/mvschwarz/openrig/pull/2993), [#2997](https://github.com/mvschwarz/openrig/pull/2997))
- **openrig-core is 0.1.29, and the `openrig` plugin now carries the CLI's
  version, 0.7.13.** A Codex seat can ask for hook approval after the
  upgrade; see Codex hook review after an upgrade below. ([#3034](https://github.com/mvschwarz/openrig/pull/3034), [#3064](https://github.com/mvschwarz/openrig/pull/3064))

### Answering your team

- A runner's permission answer gets a note back to you: who decides it and in
  what state, or that it's kept and the tool hasn't run. A runner waiting on
  the decision gets it within about half a second. Read that note before answering again. If
  it says your answer couldn't be passed on, follow its retry instruction or use
  the `rig seat decide-permission` command it names.
  ([#3001](https://github.com/mvschwarz/openrig/pull/3001))
- The answer a receiving agent reads now says what an answer typed at this
  machine's terminal or TUI means, to act on a clear answer with the request's
  own decision command, and how to ask you back with a new ask when it isn't
  clear. When the default receiving agent asks you back, the question reaches
  your Feed, and your reply decides. Closing a runner's request without
  deciding permits nothing. ([#3030](https://github.com/mvschwarz/openrig/pull/3030))
- `rig daemon start` ends by telling the agent setting OpenRig up to offer to
  register you as the team's person, when the person registry can be read and
  holds nobody. The rigs skill's start step makes the same offer, and asking to
  be reachable registers you as the default person directly. In our
  fresh-install tests the setup agent passed the offer on in 5 of 6 installs,
  and a no registered nothing. Nobody is registered without your yes, and the
  exit code is unchanged.
  ([#3028](https://github.com/mvschwarz/openrig/pull/3028))
- In the change's own tests, before a first team launches, the kernel operator
  says which commands it will ask permission for and reuses a choice you've
  already made. Otherwise it makes one offer: allow just the command families
  your goal repeats, for this project only, applied on your yes. On a no, the
  team's default stays and the offer isn't repeated. It hasn't been shown to
  make a first team ask you fewer times. ([#3029](https://github.com/mvschwarz/openrig/pull/3029))
- A connected assistant (a hosted member; experimental and off by default) shows
  whether it's checking in, against a cadence its roster entry states
  (`check_in_minutes`, or `check_in_on_request: true`): checking in, overdue, no
  check-in yet, on request, or unknown. `rig roster show` and `find` print it as
  a Check-in line. It's a status only: work for a member that isn't checking in
  still queues and rings as before. ([#3023](https://github.com/mvschwarz/openrig/pull/3023))

### Seats, handover and recovery

- A Claude seat stopped by a usage limit whose message states a reset time (for
  example "resets Nov 10, 4pm") parks its pending work until then, instead of
  being retried every few minutes. ([#2917](https://github.com/mvschwarz/openrig/pull/2917))
- A handover whose successor was launched but not ready says it may be running,
  instead of "retry": look at the pane first. A handover also cleans up the
  retiring occupant's own claims and jobs. ([#3003](https://github.com/mvschwarz/openrig/pull/3003), [#3024](https://github.com/mvschwarz/openrig/pull/3024))
- After `rig unclaim`, the guidance for an adopted session says to end its
  process and its tmux session, and `rig seat stop`'s help matches. A fresh
  launch after `rig unclaim` ended the server's last session reopens the server.
  ([#2996](https://github.com/mvschwarz/openrig/pull/2996), [#3006](https://github.com/mvschwarz/openrig/pull/3006), [#3014](https://github.com/mvschwarz/openrig/pull/3014), [#3009](https://github.com/mvschwarz/openrig/pull/3009))
- A handover whose successor was launched into the seat's own tmux session
  can reclaim a claim left by a removed owner, or by an archived owner whose
  latest session for that node is superseded, detached or exited; a live owner
  still refuses.
  When a seat
  with no declared route can't be woken, the finding goes to the item's creator,
  skipping a creator that is a terminal seat. ([#2869](https://github.com/mvschwarz/openrig/pull/2869), [#2987](https://github.com/mvschwarz/openrig/pull/2987), [#2995](https://github.com/mvschwarz/openrig/pull/2995))

### Fixes

- **Delivery:** Claude's auto-update failure footers, including one clipped form,
  no longer hold a send to an idle Claude seat; an unrecognised wake result reads unknown, not
  delivered; an ordinary one-time park wake is kept and retried
  while its park is current and the failed attempt typed nothing into the seat
  (an attempt whose effect is unknown needs checking, and repeating waits and
  usage-limit expiry keep their own lifecycle); a `custody-verified:` note whose target is followed by a
  period, comma or other closing punctuation now verifies it; the Pi runner pane keeps the operator's
  draft out of the stream. ([#2948](https://github.com/mvschwarz/openrig/pull/2948), [#3016](https://github.com/mvschwarz/openrig/pull/3016), [#3011](https://github.com/mvschwarz/openrig/pull/3011), [#3038](https://github.com/mvschwarz/openrig/pull/3038), [#3004](https://github.com/mvschwarz/openrig/pull/3004), [#2842](https://github.com/mvschwarz/openrig/pull/2842))
- **Codex and Claude:** completed Codex 0.167 turns read idle, and unsupported
  versions stay unknown; a usage-limit banner with a curly apostrophe is
  detected; refocus bounds Codex context and records what it left out; an
  unreadable Claude status-line cache gets its own reason. ([#2954](https://github.com/mvschwarz/openrig/pull/2954), [#2879](https://github.com/mvschwarz/openrig/pull/2879), [#2951](https://github.com/mvschwarz/openrig/pull/2951), [#2880](https://github.com/mvschwarz/openrig/pull/2880))
- **TUI and CLI:** instance rows are grouped by rig; for a quiet seat the
  daemon explicitly reads as unknown, the list, explorer and agent-detail status
  rows show unknown, not idle (screen motion still shows active, a daemon that
  serves no activity keeps the screen fallback, and the topology graph is
  unchanged); Feed times use the configured time zone; the
  CLI doesn't call a daemon stopped when the shell can't see its process (a
  sandbox), and says not to start another; ssh options are separated from the
  target, and the generated attach command quotes the session name. ([#2857](https://github.com/mvschwarz/openrig/pull/2857), [#3012](https://github.com/mvschwarz/openrig/pull/3012), [#3022](https://github.com/mvschwarz/openrig/pull/3022), [#2913](https://github.com/mvschwarz/openrig/pull/2913), [#2973](https://github.com/mvschwarz/openrig/pull/2973), [#2971](https://github.com/mvschwarz/openrig/pull/2971))
- **Scope and workflows:** qualified slice reads and proof discovery are scoped
  by mission; workflow spec reads are recorded across restarts; the spec library skips
  synthetic alias entries. ([#2960](https://github.com/mvschwarz/openrig/pull/2960), [#2986](https://github.com/mvschwarz/openrig/pull/2986), [#2999](https://github.com/mvschwarz/openrig/pull/2999))
- **Guidance and plugins:** guidance cleanup in a repository's `AGENTS.md` or
  `CLAUDE.md` removes redundant recognized copies of an OpenRig-managed block,
  including after an editor rewrapped a marker, and keeps distinct edited
  copies. A saved write record lets OpenRig identify and keep your edits; on a
  fresh start, a differing block with no write record is refreshed to OpenRig's
  text and named, while an exact resume or restore keeps it; a bundled plugin's files,
  including a binary icon, are copied byte for byte; the plugins carry https
  repository URLs and a PNG icon for Claude's plugin directory, and the Codex
  manifests link the privacy policy and terms. ([#3020](https://github.com/mvschwarz/openrig/pull/3020), [#3025](https://github.com/mvschwarz/openrig/pull/3025), [#3021](https://github.com/mvschwarz/openrig/pull/3021), [#3064](https://github.com/mvschwarz/openrig/pull/3064))
- **Speed:** the daemon is much more responsive while it reads a project's
  proof, which now yields between missions; current-session reads for the node inventory
  use an index; the daemon's recorder and Linux clipboard discovery no longer
  wait on the main thread.
  ([#2970](https://github.com/mvschwarz/openrig/pull/2970), [#2997](https://github.com/mvschwarz/openrig/pull/2997), [#3019](https://github.com/mvschwarz/openrig/pull/3019))
- **Docs:** what `rig seat clear-attention`'s check proves, how managed
  compaction notices are routed, when the keyboard moves in herdr-app, a
  complete periodic-reminder registration, and starting one stopped kernel seat
  with `rig launch`. ([#2964](https://github.com/mvschwarz/openrig/pull/2964), [#2984](https://github.com/mvschwarz/openrig/pull/2984), [#2991](https://github.com/mvschwarz/openrig/pull/2991), [#3002](https://github.com/mvschwarz/openrig/pull/3002), [#3031](https://github.com/mvschwarz/openrig/pull/3031))

### Experimental

- **`rig network`** connects one local seat to a hub you already have.
  Experimental, unsupported and at your own risk. The connector uses the MCP
  SDK, which the installed package already included in 0.7.12. ([#2993](https://github.com/mvschwarz/openrig/pull/2993))

### Behaviour that changed

- **A runner's answer is confirmed to you.** Through 0.7.12 no note came back,
  and the runner waited for its next read. ([#3001](https://github.com/mvschwarz/openrig/pull/3001))
- **A usage-limited Claude seat waits for its stated reset**; don't release it
  by hand on a timer. **A failed handover may have left its successor
  running**; look at the pane before retrying. ([#2917](https://github.com/mvschwarz/openrig/pull/2917), [#3003](https://github.com/mvschwarz/openrig/pull/3003))
- **Passive SSH host status reads `unknown`.** Routine host listings no longer
  open a TCP connection to SSH hosts, because repeated probes closed without a
  handshake can make OpenSSH block real logins for a while. Hosts that used to
  read reachable now read unknown; `rig host doctor` still checks actively.
  ([#2979](https://github.com/mvschwarz/openrig/pull/2979))
- **`rig package install` leaves a guidance file alone when a recognized
  managed block has no complete marker pair,** lists it under "Left as it is:" and installs the rest, instead
  of appending a second copy. Launch and restore name such a file
  (`guidance_block_markers_damaged`). ([#3020](https://github.com/mvschwarz/openrig/pull/3020))

### Known limits

- **Not in this release:** a Codex snapshot restore or `rig up --existing` can
  write OpenRig's managed guidance into a tracked `AGENTS.md`, leaving the
  worktree modified; check `git status` after either operation.
- **Not in this release:** a person who talks to the kernel operator first, with
  no other agent setting OpenRig up, isn't offered registration. `rig up`,
  `rig start` and `rig context` start the daemon without printing the offer
  either. Register with `rig gateway human add`. While nobody is registered, a
  later `rig daemon start` offers again, even after a no; nothing is registered
  without your yes. ([#3028](https://github.com/mvschwarz/openrig/pull/3028), [#3041](https://github.com/mvschwarz/openrig/pull/3041) isn't in this release)
- **The hub connector isn't inert:** the daemon starts it, sweeps leftover
  credential folders and schedules local rounds even with no binding; only the
  pass to a hub is absent. Its migrations apply on upgrade. ([#2993](https://github.com/mvschwarz/openrig/pull/2993))
- **The recorder:** a queued begin record can be lost before the durable append,
  and a stalled worker has no acknowledgement timeout. ([#3019](https://github.com/mvschwarz/openrig/pull/3019))
- **Speed and memory:** On one performance host, whole `rig queue create`
  invocations had a median about 10.4% slower than 0.7.12 (about +29 ms). Send
  latency stayed within the comparison's unchanged range. The cause remains
  unidentified. The standard idle-memory comparison was inconclusive. A post-hoc
  analysis of the same six runs found 7.9–8.6 MiB (4.2–5.3%) higher daemon RSS
  across three matched idle windows, using the median of three arm medians per
  version. The cause and steady-state behavior remain unestablished.
- **Draft-aware delivery ([#3076](https://github.com/mvschwarz/openrig/issues/3076)):** an automatic OpenRig notice can be left beside a
  draft started during delivery. This also concerns notices admitted by
  openrig-urgent and urgent-only modes. In the reproduced 0.7.12 Claude Code and
  Codex cases, the person's draft remained intact and no Enter was sent, but
  OpenRig's text stayed in the input. The guard and paste path are unchanged in
  this cut; a native 0.7.13 reproduction has not run.
- **Native model pickers:** with a /model picker open, an ordinary send can act
  on the picker instead of delivering the message. In 0.7.12 tests it confirmed
  Claude Code's already-selected default and advanced Codex's model selection;
  neither message reached the model. Close or deliberately resolve the picker
  before ordinary delivery. The native 0.7.13 case has not run.
- **Codex hook review after an upgrade:** in one test whose Codex home already
  held earlier hook approvals, `rig up --existing` stopped for hook review in
  each Codex pane; approving the hooks resumed all three conversations. A
  separate test of the same upgrade on a fresh Codex home, on another host,
  restored without review. The cause of the difference is not established.
- **A first team with Codex installed but signed out:** a Claude user's starter
  team includes a Codex reviewer that waits for a Codex sign-in, and you aren't
  told beforehand. If Codex is installed, tell the person about the possible sign-in wait
  before the team starts; signing in first was not tested as a remedy.
- **A first team's permission asks:** a command joined with `&&`, `;` or a pipe
  still asks unless every part is allowed, and OpenRig's own lifecycle commands
  still ask on Claude seats. ([#3029](https://github.com/mvschwarz/openrig/pull/3029))
- **Usage-limit parking** was tested with the limit message from `claude -p`. If
  an interactive seat's limit report doesn't carry the message, the seat is
  retried as before. A reset in the past or more than 8 days away is ignored.
  ([#2917](https://github.com/mvschwarz/openrig/pull/2917))
- **Handover:** two other failures can still say "retry" while a successor may
  be running: a context delivery failure, and a Codex launch failure after an
  update prompt wasn't dismissed. Look at the pane first. ([#3003](https://github.com/mvschwarz/openrig/pull/3003))
- **Answers:** when a receiving agent asks you back, it can stop at Claude
  Code's own permission prompt, which you don't see. A receiving agent you
  choose can still decline to act on a clear answer. A pairing requester's
  description of itself is quoted for the receiving agent, but still shown
  unquoted in the request's summary and the notices about it. The TUI's
  one-line notice after you answer can clear within a frame. ([#3030](https://github.com/mvschwarz/openrig/pull/3030), [#3001](https://github.com/mvschwarz/openrig/pull/3001))
- **Proof reads** still pause briefly, and a whole read takes slightly longer.
  Yielding isn't a hard bound on latency or a single atomic snapshot of the
  proof. ([#2970](https://github.com/mvschwarz/openrig/pull/2970))
- **`rig down`** keeps no stored host or boot identity, doesn't guard against
  another program running as you, and a daemon restart between losing the tmux
  server and the stop wasn't exercised. ([#2962](https://github.com/mvschwarz/openrig/pull/2962))
- **Codex working counter:** a capture that doesn't name its pane keeps the old
  comparison, a restart that keeps both the pane and its process id isn't seen,
  and a leftover live frame can count once until it expires. ([#2980](https://github.com/mvschwarz/openrig/pull/2980))
- **Custom blocker IDs** explain the wait, but their progress gives no event
  wake; the timer remains. ([#2983](https://github.com/mvschwarz/openrig/pull/2983))
- **Delivery:** delivery evidence records what was known, not that the agent read
  the message, and events are best effort. A footer row OpenRig doesn't
  recognize can still hold a delivery ([#2925](https://github.com/mvschwarz/openrig/issues/2925)), and a held message's full envelope
  can stay held; clearing a draft doesn't deliver it ([#2515](https://github.com/mvschwarz/openrig/pull/2515)).
- **Runner permission answers** were run end to end with a real receiving agent
  and the example runner, whose requesting agent was a stand-in; a model-driven
  runner waiting on a person's answer hasn't been run. ([#2934](https://github.com/mvschwarz/openrig/pull/2934))
- **A receiving agent you choose** (`agents.operator_session`) that runs in an
  explicit or auto permission mode gets no OpenRig allowance for
  `rig host approve` or `rig host deny`, so Claude's review can refuse them.
- **An already-running tmux server** keeps its old environment, daemon
  credentials included, until it restarts. ([#2850](https://github.com/mvschwarz/openrig/pull/2850))
- **herdr-app views** are one-shot; following isn't claimed. **Pull relay** needs
  a connector that implements pull. ([#2744](https://github.com/mvschwarz/openrig/pull/2744), [#2844](https://github.com/mvschwarz/openrig/pull/2844))
- **From 0.7.12:** [its known limits](https://github.com/mvschwarz/openrig/releases/tag/v0.7.12)
  still apply, except that [#2970](https://github.com/mvschwarz/openrig/pull/2970) and [#2948](https://github.com/mvschwarz/openrig/pull/2948) are now in this release,
  runner answers are confirmed and reach a waiting runner at once ([#3001](https://github.com/mvschwarz/openrig/pull/3001)),
  and `rig seat stop` no longer suggests `rig down` for an adopted session
  ([#3006](https://github.com/mvschwarz/openrig/pull/3006)). They weren't re-checked for this release unless named here.

### Credits

Thanks to @Aummadour, @Kayhusk, @Coder8124, @DeryFerd, @EZotoff, @hgreene624,
@cavalcanticampos, @ziadeh, @dajiaohuang and @billbenetti for merged
contributions. Thanks also for the reports behind these fixes: @jamesloosli
([#2879](https://github.com/mvschwarz/openrig/pull/2879)), @Kayhusk ([#2880](https://github.com/mvschwarz/openrig/pull/2880) and [#2951](https://github.com/mvschwarz/openrig/pull/2951)), @CaptObvious ([#2948](https://github.com/mvschwarz/openrig/pull/2948) and
[#3016](https://github.com/mvschwarz/openrig/pull/3016)), @alperta ([#2917](https://github.com/mvschwarz/openrig/pull/2917)), @ziadeh ([#2960](https://github.com/mvschwarz/openrig/pull/2960)) and @todd-dhango ([#2984](https://github.com/mvschwarz/openrig/pull/2984)).

## [0.7.12]

OpenRig 0.7.12 is a patch for people running their own agent teams, cut from
main `16e8b7fb`. When you answer your team, by typing, clicking or qualifying
an answer, the answer now goes to an agent that reads it with the question and
decides. When no receiving agent is available, your answer waits. Setup's
guidance asks your agent to offer to register you as the team's person, and
registering works when you ask for it. `rig down` no longer stops a terminal it
can't show belongs to the seat. There are fixes across delivery, Codex,
restore, the queue, Slack and speed, many contributed by people using
OpenRig. Two repairs aren't in this release, and some checks weren't run: see
Known limits.

### Before you upgrade

- **`rig down` is more careful.** It stops only a tmux session that carries the
  seat's own `OPENRIG_NODE_ID`, on the server and session it read. A terminal
  OpenRig didn't create, a mismarked one or a replaced one is left running, and
  `rig down` exits 2 naming it and how to stop it yourself. A seat joined with
  `rig attach` as an external CLI is listed as not stopped, since OpenRig never
  stops it; that alone doesn't make `rig down` exit 2. ([#2962](https://github.com/mvschwarz/openrig/pull/2962))
- **openrig-core is 0.1.28.** A Codex session kept running across the upgrade
  can ask for hook approval until it's relaunched.

### Answering your team

- Answers nothing else reads, such as a host pairing request or a mode's
  scheduled end, use the configured receiving agent or the kernel operator.
  Answers wait when no receiver is available, and nothing decides them
  meanwhile. To decide one yourself, use its own command: `rig host approve` or
  `rig host deny` for a pairing request, `rig seat decide-permission` for a
  runner's request. Closing an ask isn't permission, and words that were kept
  aren't a default permit. ([#2923](https://github.com/mvschwarz/openrig/pull/2923))
- Pairing answers go to the receiving agent, and you can decide directly in the
  TUI's pairing settings. A pairing request says who it went to and who reads
  the answer. ([#2931](https://github.com/mvschwarz/openrig/pull/2931), [#2935](https://github.com/mvschwarz/openrig/pull/2935))
- A runner's permission answer goes to the receiving agent, which decides while
  the runner waits, so a qualified answer such as "only if it's the test file"
  is read before anything acts. Your answer is kept and an explicit decision
  works, but the runner's confirmation updates to you aren't written in this
  release. Don't expect a confirmation in the Feed, a notice of the receiver's
  state or an immediate wake: the decision reaches the runner at its next read
  (up to about 21 seconds in testing). To decide one yourself:
  `rig seat decide-permission <askId> --option <id> --reason "…"`. This is the
  runner's path only: a pairing request says who reads the answer, as above. ([#2934](https://github.com/mvschwarz/openrig/pull/2934), [#2938](https://github.com/mvschwarz/openrig/pull/2938), [#2950](https://github.com/mvschwarz/openrig/pull/2950), [#2966](https://github.com/mvschwarz/openrig/pull/2966))
- Setup's guidance asks your agent to offer to register you as the team's
  person. In testing the agent didn't reliably make that offer (0 of 5 runs).
  Registering works when you ask for it: `rig gateway human add`. Nothing is
  registered without your yes, an existing default person is kept, and no person
  is chosen automatically. The empty-registry hint is right. A team you start
  from your own assistant fits your own logins,
  with a review before anything is committed. ([#2924](https://github.com/mvschwarz/openrig/pull/2924), [#2905](https://github.com/mvschwarz/openrig/pull/2905))

### Harnesses and connections

- A community harness can declare `protocol: pi-rpc`, presets can carry launch
  wrappers, and a seat can switch between Pi and another runtime. The
  community-maintained nodecode runner is listed in the reference.
  ([#2870](https://github.com/mvschwarz/openrig/pull/2870), [#2759](https://github.com/mvschwarz/openrig/pull/2759), [#2669](https://github.com/mvschwarz/openrig/pull/2669), [#2859](https://github.com/mvschwarz/openrig/pull/2859))
- A relay connector that can't accept incoming connections can pull pending
  messages for a person instead of being pushed to: set
  `OPENRIG_RELAY_MODE=pull` in the relay secrets file. Push stays the default.
  A person's gateway binding can be unset. ([#2844](https://github.com/mvschwarz/openrig/pull/2844), [#2812](https://github.com/mvschwarz/openrig/pull/2812))
- `rig terminal open <view> --provider herdr-app` opens a Rig view inside the
  herdr-app desktop window. ([#2744](https://github.com/mvschwarz/openrig/pull/2744), [#2956](https://github.com/mvschwarz/openrig/pull/2956), [#2981](https://github.com/mvschwarz/openrig/pull/2981))

### Queue, scope and seats

- Queue content can be erased for closed-work retention and account deletion,
  and a retried create can't bring erased work back. ([#2837](https://github.com/mvschwarz/openrig/pull/2837), [#2843](https://github.com/mvschwarz/openrig/pull/2843))
- A send records what's known about its delivery in one
  `transport.delivery_evidence` event: what was admitted, what reached the
  input, what the screen check showed, and for which occupant. The record is
  best effort, so a missing one doesn't show there was no send. ([#2937](https://github.com/mvschwarz/openrig/pull/2937), [#2943](https://github.com/mvschwarz/openrig/pull/2943))
- `rig queue create` advises on an unresolved scope, slice lists show observed
  queue counts, a proof policy can require every listed judge, the execution
  ladder shows each slice's recorded status, `rig queue show` names a handed-off
  row's successor, and a custom blocker ID explains the wait.
  ([#2901](https://github.com/mvschwarz/openrig/pull/2901), [#2902](https://github.com/mvschwarz/openrig/pull/2902), [#2867](https://github.com/mvschwarz/openrig/pull/2867), [#2872](https://github.com/mvschwarz/openrig/pull/2872), [#2874](https://github.com/mvschwarz/openrig/pull/2874), [#2983](https://github.com/mvschwarz/openrig/pull/2983))
- Every seat's managed guidance points to its skills, help and project context.
  `rig seat status` shows when guidance was written relative to the session's
  recorded moments, and what
  the seat's refocus hook recorded. A rebuilt seat's briefing lists older recaps
  as optional history. ([#2918](https://github.com/mvschwarz/openrig/pull/2918), [#2920](https://github.com/mvschwarz/openrig/pull/2920), [#2916](https://github.com/mvschwarz/openrig/pull/2916), [#2876](https://github.com/mvschwarz/openrig/pull/2876))

### Fixes

- **Delivery and drafts:** Claude seats with a custom status line read idle and
  verify sends; a fresh idle hook doesn't type into a current Claude dialog;
  Claude's context hint and drawn cursor are read correctly; when the input
  can't be read, a deliberate override (`--dangerously-interact`) pastes with a
  warning and doesn't press Enter, so it isn't submitted; update notices beside the
  paste hint are recognized. ([#2807](https://github.com/mvschwarz/openrig/pull/2807), [#2813](https://github.com/mvschwarz/openrig/pull/2813), [#2947](https://github.com/mvschwarz/openrig/pull/2947), [#2942](https://github.com/mvschwarz/openrig/pull/2942), [#2933](https://github.com/mvschwarz/openrig/pull/2933), [#2800](https://github.com/mvschwarz/openrig/pull/2800), [#2786](https://github.com/mvschwarz/openrig/pull/2786))
- **Codex:** when you answer a Codex choice prompt, a message waiting on it is
  delivered instead of escalated; a working counter is compared only within one pane process; hook
  trust records are written under smol-toml 1.9, so launches no longer stop at
  "Hooks need review". ([#2952](https://github.com/mvschwarz/openrig/pull/2952), [#2980](https://github.com/mvschwarz/openrig/pull/2980), [#2804](https://github.com/mvschwarz/openrig/pull/2804))
- **Restore, start and handover:** owed restore input is delivered after a
  bounded wait on unknown readiness; compaction uses the draft defaults and
  reports repeated unsent preparation; `rig daemon start` archives a start
  reservation left from an earlier boot; the kernel restart guidance describes
  the existing recovery; an earlier occupant can't replace a Claude seat's
  resume target; token switches keep the Claude launch; rebuild continuity and
  Codex launch choices are explained.
  ([#2818](https://github.com/mvschwarz/openrig/pull/2818), [#2799](https://github.com/mvschwarz/openrig/pull/2799), [#2797](https://github.com/mvschwarz/openrig/pull/2797), [#2915](https://github.com/mvschwarz/openrig/pull/2915), [#2965](https://github.com/mvschwarz/openrig/pull/2965), [#2796](https://github.com/mvschwarz/openrig/pull/2796), [#2853](https://github.com/mvschwarz/openrig/pull/2853), [#2906](https://github.com/mvschwarz/openrig/pull/2906))
- **Queue and recovery:** a polling hosted member (an outside assistant on the
  team; experimental and off by default) gets one standing notice; a hosted
  member's ring that times out reads unknown, and durable recovery doesn't
  repeat that recorded wake (other recovery paths can still ring it again);
  unroutable items wake as soon as the seat is reachable; the stuck sweep counts
  a finding once; an escalation keeps its owner through a handoff; findings route to the
  seat's own fallback; a park on an outside condition with no wake says so;
  `rig workflow validate` is read-only.
  ([#2864](https://github.com/mvschwarz/openrig/pull/2864), [#2957](https://github.com/mvschwarz/openrig/pull/2957), [#2790](https://github.com/mvschwarz/openrig/pull/2790), [#2824](https://github.com/mvschwarz/openrig/pull/2824), [#2946](https://github.com/mvschwarz/openrig/pull/2946), [#2865](https://github.com/mvschwarz/openrig/pull/2865), [#2851](https://github.com/mvschwarz/openrig/pull/2851), [#2852](https://github.com/mvschwarz/openrig/pull/2852), [#2817](https://github.com/mvschwarz/openrig/pull/2817), [#2763](https://github.com/mvschwarz/openrig/pull/2763))
- **Slack and people:** a Slack reply that can't be read says the message "may
  have posted"; threads are recovered when needed; an ask settles after its
  original message is deleted; eligible asks post when quiet hours can't be
  read, marked when OpenRig can't fully check them; a held ask whose person has
  no connector closes as no-connector; update delivery is described without
  assuming Slack. ([#2909](https://github.com/mvschwarz/openrig/pull/2909), [#2788](https://github.com/mvschwarz/openrig/pull/2788), [#2792](https://github.com/mvschwarz/openrig/pull/2792), [#2814](https://github.com/mvschwarz/openrig/pull/2814), [#2805](https://github.com/mvschwarz/openrig/pull/2805), [#2815](https://github.com/mvschwarz/openrig/pull/2815), [#2927](https://github.com/mvschwarz/openrig/pull/2927))
- **CLI and config:** `rig context recap-write` writes where every reader looks;
  config accepts two keys the daemon already resolves; `rig whoami` says the
  team is still being built during `rig up`; rigs with `@` in the name find
  attention; a seat waiting on a person names its question; the installer
  reports PATH gaps with shell hints; daemon credentials stay out of a tmux
  server's environment from its next start (a server already running keeps its
  old environment until it restarts). ([#2914](https://github.com/mvschwarz/openrig/pull/2914), [#2969](https://github.com/mvschwarz/openrig/pull/2969), [#2955](https://github.com/mvschwarz/openrig/pull/2955), [#2949](https://github.com/mvschwarz/openrig/pull/2949), [#2891](https://github.com/mvschwarz/openrig/pull/2891), [#2888](https://github.com/mvschwarz/openrig/pull/2888), [#2883](https://github.com/mvschwarz/openrig/pull/2883), [#2850](https://github.com/mvschwarz/openrig/pull/2850))
- **Pi and OMP:** typed edits submit in order on the affected Node releases
  (22.21.x to 22.22.0, 24.9.0 to 24.11.1, 25.0.0 to 25.1.0) instead of appending an
  insertion at the end. ([#2847](https://github.com/mvschwarz/openrig/pull/2847))
- **Terminals:** a Herdr grid whose blank filler cells have no label is confirmed,
  instead of reading every seat unconfirmed. ([#2849](https://github.com/mvschwarz/openrig/pull/2849))
- **Speed:** queue listings, `rig queue show` and `rig parked` stop re-reading
  each item;
  the stuck sweep yields by elapsed time; Markdown section ends are found in one
  pass. ([#2825](https://github.com/mvschwarz/openrig/pull/2825), [#2926](https://github.com/mvschwarz/openrig/pull/2926), [#2833](https://github.com/mvschwarz/openrig/pull/2833))

### Behaviour that changed

- **Your answer goes to an agent.** Through 0.7.11 some answers acted on the
  request directly, and some had no receiver when no operator was set. Now these
  answers use the configured receiving agent or the kernel operator, with the
  question included. Answers wait when no receiver is available.
  ([#2923](https://github.com/mvschwarz/openrig/pull/2923), [#2931](https://github.com/mvschwarz/openrig/pull/2931), [#2934](https://github.com/mvschwarz/openrig/pull/2934))
- **`rig down`** leaves terminals it can't show belong to the seat; see Before
  you upgrade. ([#2962](https://github.com/mvschwarz/openrig/pull/2962))
- **Codex "Hooks need review" with smol-toml 1.9** no longer needs a manual
  workaround. ([#2804](https://github.com/mvschwarz/openrig/pull/2804))
- **A daemon start reservation left after a reboot** is archived by
  `rig daemon start`; don't clear it by hand. ([#2915](https://github.com/mvschwarz/openrig/pull/2915))

### Known limits

- **Not in this release:** the daemon can pause for up to about a second while
  reading proof on large mission trees ([#2970](https://github.com/mvschwarz/openrig/pull/2970)), and delivery to a Claude seat
  showing Claude's auto-update failure footer can stall because that footer
  isn't recognized ([#2948](https://github.com/mvschwarz/openrig/pull/2948)).
- **`rig down`:** a terminal it leaves running stays running until you stop it.
  It doesn't keep a stored host or boot identity, doesn't guard against another
  program running as you, and a daemon restart between losing the tmux server
  and the stop wasn't exercised. For an adopted session, such as a seat joined
  with `rig attach --self` from a tmux pane, `rig seat stop` still suggests `rig down`, which
  leaves that terminal running too. Release it with `rig unclaim <session>`
  (that leaves its process running), then end that process. If it runs in tmux,
  also end the underlying tmux session, including any remaining shell; closing
  only its viewing window leaves that session running. ([#2962](https://github.com/mvschwarz/openrig/pull/2962))
- **Codex working counter:** a capture that doesn't name its pane keeps the old
  comparison, a restart that keeps both the pane and its process id isn't seen,
  and a leftover live frame can count once until it expires. ([#2980](https://github.com/mvschwarz/openrig/pull/2980))
- **Custom blocker IDs** explain the wait, but their progress gives no event
  wake; the timer remains. ([#2983](https://github.com/mvschwarz/openrig/pull/2983))
- **Delivery evidence** records what was known, not that the agent read the
  message; where the input ended up can read unknown. Events are best effort, so
  a missing event isn't proof nothing was sent. ([#2937](https://github.com/mvschwarz/openrig/pull/2937), [#2943](https://github.com/mvschwarz/openrig/pull/2943))
- **Runner permission answers** were run end to end with a real receiving
  agent and the example runner, whose requesting agent was a stand-in; a
  model-driven runner waiting on a person's answer hasn't been run. ([#2934](https://github.com/mvschwarz/openrig/pull/2934))
- **herdr-app views** are one-shot; following isn't claimed. **Pull relay**
  needs a connector that implements pull. ([#2744](https://github.com/mvschwarz/openrig/pull/2744), [#2844](https://github.com/mvschwarz/openrig/pull/2844))
- **A receiving agent you choose** (`agents.operator_session`) that runs in an
  explicit or auto permission mode gets no OpenRig allowance for
  `rig host approve` or `rig host deny`, so Claude's review can refuse them. A
  kernel receiver in auto mode is included. The default kernel with the default
  policy passed at its tested scope.
- **A receiver that was stopped and then started** may not act on an answer that
  waited for it. In the tested case where it needed to ask you something back,
  the question appeared in its own conversation, not in the Feed or Steering.
- **Delivery isn't fixed in general:** a footer row OpenRig doesn't recognize can
  still hold a delivery ([#2925](https://github.com/mvschwarz/openrig/issues/2925)), and a held message's full envelope can stay held;
  clearing a draft doesn't deliver it ([#2515](https://github.com/mvschwarz/openrig/pull/2515)).
- **Not run for this release** (not run, not passed): the two-seat Codex journey
  with `AGENTS.md` restore; Codex account-home, upgrade and continuity checks;
  the OpenShell worker's second report; Pi model switches on real providers; ACP
  in a desktop app; Slack directory paging; some Slack setup cases (channel and
  thread precedence, a stopped receiver's delayed pickup, an inherited inbound
  default, a plain yes with no receiver); native checks of [#2786](https://github.com/mvschwarz/openrig/pull/2786), [#2799](https://github.com/mvschwarz/openrig/pull/2799), [#2807](https://github.com/mvschwarz/openrig/pull/2807)
  and [#2813](https://github.com/mvschwarz/openrig/pull/2813), with [#2947](https://github.com/mvschwarz/openrig/pull/2947) partly; a button-and-words answer, a non-pairing ask
  with an explicit owner, Steering's Approve page, and these answer and setup
  checks on a default model (the tested runs used smaller models);
  `--wait-for-kernel` ([#2888](https://github.com/mvschwarz/openrig/pull/2888)), the installed effect of [#2800](https://github.com/mvschwarz/openrig/pull/2800), and [#2720](https://github.com/mvschwarz/openrig/issues/2720) beyond one
  platform.
- **From 0.7.11:** its known limits below still apply, except Codex hook setup
  with smol-toml 1.9.x ([#2720](https://github.com/mvschwarz/openrig/issues/2720)), fixed by [#2804](https://github.com/mvschwarz/openrig/pull/2804). 0.7.12 changes openrig-core
  again, so the Codex hook note there applies to this upgrade too. They weren't
  re-checked for this release unless named here.

### Credits

Thanks to @billbenetti, @oodadoudou, @DeryFerd, @Aummadour, @seanmcn, @w4rc0n,
@ziadeh, @vanducng, @smota, @sn1thy, @dajiaohuang and @Vaishnavi220506 for
merged contributions, and to @KM199, co-author of [#2947](https://github.com/mvschwarz/openrig/pull/2947) and [#2952](https://github.com/mvschwarz/openrig/pull/2952), which finish
their [#2513](https://github.com/mvschwarz/openrig/pull/2513) and [#2515](https://github.com/mvschwarz/openrig/pull/2515).
Thanks also for the reports behind these fixes: @nassersala ([#2955](https://github.com/mvschwarz/openrig/pull/2955)), @djuntgen
([#2804](https://github.com/mvschwarz/openrig/pull/2804)), @todd-dhango ([#2851](https://github.com/mvschwarz/openrig/pull/2851)), @Kayhusk ([#2796](https://github.com/mvschwarz/openrig/pull/2796)), @pr0xc3nt4ur1 ([#2849](https://github.com/mvschwarz/openrig/pull/2849) and [#2850](https://github.com/mvschwarz/openrig/pull/2850)), @amsayfi
([#2776](https://github.com/mvschwarz/openrig/pull/2776)), @oodadoudou ([#2847](https://github.com/mvschwarz/openrig/pull/2847)) and @CaptObvious ([#2933](https://github.com/mvschwarz/openrig/pull/2933) and [#2942](https://github.com/mvschwarz/openrig/pull/2942)).

## [0.7.11]

OpenRig 0.7.11 is a patch for people running their own agent teams, cut from
main `b40bc71c`. Its biggest change: an ordinary send or work notice now goes
into a person's typed draft by default instead of being refused (see Behaviour
that changed). A person can now work with their team from their own coding
agent through the new `openrig` plugin or from an ACP app such as Zed or T3
Code, and, as an experiment that's off by default, answer the team's questions
from an assistant connected through a grant service. A prepared managed compaction waits for an idle moment instead
of asking again, and a restore stopped at a prompt clears itself. On Linux, a
daemon run as a systemd user service no longer takes its seats down when its
unit stops or restarts, and writable terminal tiles reflow text when the screen resizes. There
are fixes across the queue, workflows, launch and speed under load, many
contributed or reported by people using OpenRig. The OpenShell worker's
maintained cleanup now works on OpenShell 0.1.6, but the worker still isn't end
to end: see Known limits.

### Before you upgrade

- **Back up your database first.** Five new migrations run at the daemon's
  first start: 150 (node launch wrapper), 151 (Pi account switches), 152
  (workflow instance spec), 153 (events retention marks) and 154 (workflow
  instance root objective). 0.7.10 had none. With the daemon stopped, copy the
  file `$OPENRIG_DB` names. Going back to 0.7.10 after these migrations isn't
  established.
- **Restart the daemon after installing:**
  ```bash
  npm install -g @openrig/cli@0.7.11
  rig daemon stop && rig daemon start
  ```
- **Linux, with the daemon run as a systemd user service:** the seats move into
  their own scope only when their tmux server next starts fresh. Until then the
  server stays in the daemon's unit, so stopping or restarting that unit still
  takes the seats down, as before. ([#2749](https://github.com/mvschwarz/openrig/pull/2749))
- **The openrig-core plugin moves from 0.1.26 to 0.1.27.**
  Its activity relay and refocus hooks changed, as did the refocusing,
  openrig-user and openrig-skills skills. Replaced files are kept under
  `$OPENRIG_HOME/backups/managed-refresh/<id>/`; reapply local edits you still
  need from there. ([#2756](https://github.com/mvschwarz/openrig/pull/2756), [#2743](https://github.com/mvschwarz/openrig/pull/2743), [#2717](https://github.com/mvschwarz/openrig/pull/2717), [#2735](https://github.com/mvschwarz/openrig/pull/2735), [#2657](https://github.com/mvschwarz/openrig/pull/2657), [#2647](https://github.com/mvschwarz/openrig/pull/2647), [#2619](https://github.com/mvschwarz/openrig/pull/2619))
- **Sends now join a person's draft** (`transport.draft_delivery` = `deliver`).
  To keep the old refusal, run `rig config set transport.draft_delivery refuse`. ([#2645](https://github.com/mvschwarz/openrig/pull/2645))
- **A Pi seat that declares an absolute `PI_CODING_AGENT_DIR`** in its `env:`
  now uses it as its account home and needs a readable `auth.json` there, or
  the launch stops. Prepare one, or remove the declaration to keep the managed
  seat login. ([#2630](https://github.com/mvschwarz/openrig/pull/2630))

### Sends and drafts

- **A send now goes into a person's typed draft.** Under the new
  `transport.draft_delivery` setting's default, `deliver`, an ordinary
  `rig send` or work notice to a seat whose prompt holds a person's typed draft
  pastes the message at the cursor and submits the combined input as one
  prompt, and the send's result says whether submission was confirmed.
  `refuse` (also `OPENRIG_TRANSPORT_DRAFT_DELIVERY` in the daemon's
  environment) restores the old refusal where OpenRig detects the draft, from
  the next send with no restart. Menus, permission prompts, a seat's typing
  guard, managed compaction and `--wait-for-idle` still refuse or wait under
  either value. ([#2645](https://github.com/mvschwarz/openrig/pull/2645))
- **A draft only the input box shows is caught:** an ordinary Claude Code or
  Codex send reads the box once before pasting (three tmux calls, within
  500 ms). Under `refuse` the send is refused before any input; under `deliver`
  the result says it joined the draft. ([#2653](https://github.com/mvschwarz/openrig/pull/2653))
- **Claude seats showing a statusLine or the background task panel** read as a
  normal composer under the draft-aware typing guard, so an empty box gets the
  delivery instead of `draft_input_unknown`. ([#2703](https://github.com/mvschwarz/openrig/pull/2703))
- **The bare `✔ Update installed · Restart to update` row** of Claude Code
  2.1.319 in a narrow pane is recognised, so an idle seat's empty prompt reads
  empty and wakes go through under the draft-aware guard. Checked against the
  row as reported, not a live pane. ([#2662](https://github.com/mvschwarz/openrig/pull/2662))
- **A full held-message quota no longer drops a sender's later wakes:** the
  sender's newest held message retires its earlier ones, listed as `coalesced`
  in `rig seat held-messages <seat>` and readable with `--id`. ([#2701](https://github.com/mvschwarz/openrig/pull/2701))
- **Seats stopped while they owe work** don't get a burst of undeliverable
  wakes at each daemon start; the start-up log says `waiting=N (not replayed: …)`. ([#2620](https://github.com/mvschwarz/openrig/pull/2620))

### Compaction, restore and handover

- **A prepared managed compaction waits for its window.** When the restore map
  is complete but `/compact` couldn't go in (a draft, a tmux mode, no idle
  moment), the attempt is held as `prepared` and sends `/compact` at the next
  idle moment instead of asking the seat to prepare again about every 11
  minutes. `rig compact --state` shows the hold and `--cancel` disarms it. A
  busy seat isn't asked again after an ended attempt, across a restart too. ([#2698](https://github.com/mvschwarz/openrig/pull/2698), [#2716](https://github.com/mvschwarz/openrig/pull/2716))
- **The final `/compact` waits out the preparation's own fresh activity:** its
  guarded send now allows the 15-second hook freshness window plus the 8-second
  capture budget (23 seconds, against 9), so a seat that's already idle, such
  as one out of context, gets `/compact` instead of a refusal. A busy seat can
  wait up to about 14 seconds longer; the attempt's deadline still limits it. ([#2764](https://github.com/mvschwarz/openrig/pull/2764))
- **A restore stopped at a prompt clears itself** (such as Claude's resume
  selection) once the seat runs the conversation it was restoring, using the
  check `rig seat clear-attention` runs. The docs cover the manual route. ([#2711](https://github.com/mvschwarz/openrig/pull/2711), [#2674](https://github.com/mvschwarz/openrig/pull/2674))
- **A queue wake refused at a prompt no longer goes in right after "Compacted"**
  while the compaction still owes its turn boundary and restore request. It
  goes in at the seat's next idle moment after that step clears, as a recovered
  notification. ([#2666](https://github.com/mvschwarz/openrig/pull/2666))
- **A Codex helper inside a Claude seat** (such as `codex exec` from its Bash
  tool) no longer becomes the seat's resume token, so a restart resumes the
  Claude conversation instead of failing with `no_conversation_found`. ([#2740](https://github.com/mvschwarz/openrig/pull/2740))
- **A Claude rebuild handover checks its priming packet:** if it's still
  staged, the handover reports the submission unconfirmed and says to submit
  the existing packet once, never to resend or rerun. ([#2650](https://github.com/mvschwarz/openrig/pull/2650))
- **Restoring a Claude seat's activity hooks** finds the agent's own source from
  its saved launch recipe, not a same-name agent in the rig's folder. ([#2617](https://github.com/mvschwarz/openrig/pull/2617))
- **`on_restore: follow_source`** on a spec's `resources.skills[]` entry
  refreshes that skill from its source when a Claude or Codex seat is restored,
  keeping its conversation; `keep_saved` stays the default. ([#2626](https://github.com/mvschwarz/openrig/pull/2626))

### Your own coding agent

- **The `openrig` plugin,** shipped beside openrig-core, lets a person work with
  their local team from their own Claude Code or Codex: hand it work, follow
  it, answer the team's questions about it, and read the result. Claude Code:
  `claude plugin marketplace add "$(npm root -g)/@openrig/cli/daemon/assets/plugins/openrig"`,
  then `claude plugin install openrig@openrig-app`. Codex: the same
  `codex plugin marketplace add` path, `codex plugin add openrig@openrig-app`, then
  `codex mcp add openrig --env OPENRIG_SESSION_NAME=<address> -- rig mcp serve --front-door`.
  The plugin's README has the steps. ([#2647](https://github.com/mvschwarz/openrig/pull/2647))
- **VS Code, Copilot CLI and Cursor** install it too, with no seat; the README
  and `rig_whoami` say to add your own `rig mcp serve --front-door` server with
  `OPENRIG_SESSION_NAME` set and turn the plugin's off. A seatless app can still
  create a task, send and post, as `unknown-mcp-<8 hex>`. ([#2683](https://github.com/mvschwarz/openrig/pull/2683), [#2709](https://github.com/mvschwarz/openrig/pull/2709), [#2718](https://github.com/mvschwarz/openrig/pull/2718), [#2657](https://github.com/mvschwarz/openrig/pull/2657))
- **Answers are recorded exactly as the person typed them.** ([#2733](https://github.com/mvschwarz/openrig/pull/2733))
- **Marketplace files at the repository root** let Claude Code's
  `/plugin marketplace add mvschwarz/openrig`, and directories that take a public
  Git repo, install it from GitHub (marketplace `openrig-app`). ([#2719](https://github.com/mvschwarz/openrig/pull/2719))

### ACP apps: `rig acp serve`

- **OpenRig as an agent in ACP apps:** `rig acp serve --to <member@rig>` runs
  on stdio for an app that launches a custom agent (Zed's `agent_servers`, T3
  Code). A prompt becomes a queue row, each row the work reaches shows as a
  step, and the closing resolution is the reply. Nothing runs until an app
  starts it, and it talks to the daemon `rig` uses. ([#2648](https://github.com/mvschwarz/openrig/pull/2648), [#2714](https://github.com/mvschwarz/openrig/pull/2714))
- **The team's questions reach the app** while a turn is open, as a permission
  request or a one-choice form, and the choice is the person's answer. Sessions
  can be listed and reopened, and a question left unanswered there is named as
  still open in the TUI and Slack. ([#2651](https://github.com/mvschwarz/openrig/pull/2651), [#2708](https://github.com/mvschwarz/openrig/pull/2708), [#2686](https://github.com/mvschwarz/openrig/pull/2686), [#2712](https://github.com/mvschwarz/openrig/pull/2712))
- **The `@openrig/acp` launcher** (`openrig-acp`) runs the matching
  `@openrig/cli`'s `rig acp serve` for the ACP registry's `npx` launch, with a
  new `acp.to` setting for the receiver. `npm run pack:release` packs it beside
  the CLI at the same version. ([#2655](https://github.com/mvschwarz/openrig/pull/2655), [#2715](https://github.com/mvschwarz/openrig/pull/2715))

### People and connected assistants

- Denying or dropping a host pairing request in Steering now gives the requesting machine no access; in 0.7.9 and 0.7.10, that action could return the daemon access token. ([#2884](https://github.com/mvschwarz/openrig/pull/2884))
- **Pairing answers now reach the target's kernel operator.** On a 0.7.11 target with a receiving kernel operator, typed words and Approve or Deny choices in the TUI, Steering or Slack are replies for that agent to read. Receiving a reply neither grants nor denies access. The operator acts on clear intent with `rig host approve <code>` or `rig host deny <code>` and asks back when the answer is unclear. The commands also work from a plain terminal on the target; they use its operator bearer (`OPENRIG_AUTH_BEARER_TOKEN`, or `--bearer <token>`). ([#2900](https://github.com/mvschwarz/openrig/pull/2900))
- **An Approve click on an operator-owned request waits for the operator to act.** A stopped operator keeps ownership; the answer waits in its queue. A stopped or unknown running state is named with the terminal route, without claiming the answer was read. If there is no operator, it cannot receive answers, or OpenRig cannot determine one, the request names that case and uses the agent-free path: Approve and Deny decide directly, and replies lead to another ask rather than denial. File-only replies and the literal `[file reply]` have no words stored on the agent-free ask; they still do not deny it.
- **TUI answers use the daemon's operator bearer when configured.** Ordinary terminal calls keep their separate terminal credential. A missing or wrong action credential leaves the answer unrecorded and shows what to set; this does not weaken the daemon's authentication.
- **Receipt, clarification and outcome are separate steps.** Receipts, agent-free re-asks and outcomes inferred from clicks or closes need the requesting machine to keep polling. An explicit `rig host approve` or `rig host deny` attempts its outcome update directly. An expiry timer closes the ask even if polling stopped; an unanswered expired ask gets no further update. Requests and decisions live in daemon memory, so a restart drops an open request. Approval still must be collected before expiry. This target-side change does not change older targets.

- **Assistants connected through a grant service** (experimental, unsupported,
  off by default: you serve `rig mcp serve --http --grant-service <url>` behind
  your own TLS tunnel, and an outside service grants each connection):
  `rig_question_list` and `rig_question_answer` let a registered person answer
  the team's questions as their own; `--task-destination <member@rig>` names
  the receiver for `rig_queue_create`, and a bare seat name resolves. ([#2735](https://github.com/mvschwarz/openrig/pull/2735), [#2638](https://github.com/mvschwarz/openrig/pull/2638), [#2750](https://github.com/mvschwarz/openrig/pull/2750))
- **The `relay` gateway connector** sends questions, updates and notices to an
  operator-owned bridge over loopback HTTP and takes replies back. It's off
  unless you add a relay binding, and the bridge, with its reach to a messaging
  platform, is yours (`docs/reference/gateway-relay.md`). ([#2624](https://github.com/mvschwarz/openrig/pull/2624))
- **The web UI's For You feed** answers a local ask's questions on its card. ([#2612](https://github.com/mvschwarz/openrig/pull/2612))

### Queue, workflows and status

- **One `unclaimed-backlog` notice** replaces a finding per row for a seat that
  reads without claiming and has no escalation route or delegation parent. ([#2752](https://github.com/mvschwarz/openrig/pull/2752))
- **Claims read `working`, not stalled,** for up to 60 minutes while a Claude
  owner has a live background shell, and 20 while a managed restore is owed. ([#2675](https://github.com/mvschwarz/openrig/pull/2675))
- **`rig queue show`, `list`, `transitions`, `update` and `block` take
  `--host <id>`,** as `create` and `handoff` did; `claim` doesn't. ([#2678](https://github.com/mvschwarz/openrig/pull/2678))
- **Cross-host handoffs** that override a claim wake the claimer, and a close
  to an unverifiable successor names `rig queue handoff`. ([#2734](https://github.com/mvschwarz/openrig/pull/2734), [#2621](https://github.com/mvschwarz/openrig/pull/2621))
- **Code results:** an `openrig.code-result/v1` manifest as `evidenceRef` gives
  `rig_artifact_read` and the new `rig queue artifact` the commit pair to diff. ([#2659](https://github.com/mvschwarz/openrig/pull/2659))
- **Workflows:** a run keeps its own spec when another pod's copy reuses the id
  and version; the root objective is kept and printed as `objective:`;
  `rig workflow unregister` removes versions; `trace --full` returns the whole
  trail. ([#2696](https://github.com/mvschwarz/openrig/pull/2696), [#2738](https://github.com/mvschwarz/openrig/pull/2738), [#2676](https://github.com/mvschwarz/openrig/pull/2676), [#2667](https://github.com/mvschwarz/openrig/pull/2667))
- **Activity:** a helper harness inside a seat no longer reports its turns as
  the seat's, and a resumed seat no longer reads a false model divergence. ([#2743](https://github.com/mvschwarz/openrig/pull/2743), [#2664](https://github.com/mvschwarz/openrig/pull/2664))
- **Also:** refocus traces projects outside `workspace.root`; a timed-out
  `rig stream emit` names a retry that can't duplicate; `rig context
  reconstruction inspect` and `view` read an exact revision from local stores.
  ([#2717](https://github.com/mvschwarz/openrig/pull/2717), [#2619](https://github.com/mvschwarz/openrig/pull/2619), [#2207](https://github.com/mvschwarz/openrig/pull/2207))

### Launch, install and setup

- **On Linux, a daemon run as a systemd user service starts the seats' tmux
  server in its own user scope** (`openrig-tmux-<id>.scope`, with
  `OOMPolicy=continue` from systemd 253), so stopping or restarting the
  daemon's unit no longer ends the seats, and their memory no longer counts
  against it. A daemon started from a login session, or a failed `systemd-run`,
  starts the server as before with one log line giving the reason; macOS and
  Windows are unchanged. ([#2749](https://github.com/mvschwarz/openrig/pull/2749))
- **A Claude seat whose launch passes `--settings` JSON written with spaces**
  (such as `{"env": {…}}` from a proxy alias) can be verified again: OpenRig
  reads the value whole, so it finds the seat's conversation. ([#2665](https://github.com/mvschwarz/openrig/pull/2665))
- **A Claude launcher script that execs the native installer's symlink**
  becomes ready after a launch or rebuild, and `--no-chrome` is recognised. ([#2751](https://github.com/mvschwarz/openrig/pull/2751))
- **`launch_wrapper`,** an argv prefix whose launcher prepares the environment
  and execs the agent, works for local Claude Code, Pi and Codex seats; a
  wrapped seat never starts unwrapped. ([#2746](https://github.com/mvschwarz/openrig/pull/2746), [#2609](https://github.com/mvschwarz/openrig/pull/2609))
- **`rig provider switch --seat <pi seat> --to-account <name> --account-home <dir> --reason "<why>"`**
  moves a Pi seat to another account through a confirmed successor, keeping its
  model, effort and wrapper; `--dry-run` shows the plan. A Pi seat whose spec
  declares its account home starts, resumes and switches accounts again: on the
  first 0.7.11 candidate it didn't start, because the staged command began with
  shell setup that `exec` can't run. ([#2630](https://github.com/mvschwarz/openrig/pull/2630), [#2782](https://github.com/mvschwarz/openrig/pull/2782))
- **Claude seats that load openrig-core themselves** stop loading its skills
  twice: the next launch removes OpenRig's unchanged copies. ([#2660](https://github.com/mvschwarz/openrig/pull/2660))
- **Also:** a short permission-hook policy name; `rig attach --self` outside
  tmux adds the rig; `rig host pair --timeout` holds the request that long;
  `rig config set` names a masking variable; daemon start and stop treat a
  probe the OS blocked as unknown; a bare piped `rig` skips the compile cache.
  ([#2640](https://github.com/mvschwarz/openrig/pull/2640), [#2641](https://github.com/mvschwarz/openrig/pull/2641), [#2692](https://github.com/mvschwarz/openrig/pull/2692), [#2547](https://github.com/mvschwarz/openrig/pull/2547), [#2502](https://github.com/mvschwarz/openrig/pull/2502), [#2643](https://github.com/mvschwarz/openrig/pull/2643))

### Terminals and views

- **Writable tiles reflow with the screen.** They attach as in 0.7.10: the screen
  in use sizes the seat, and text reflows on resize. They stay attached until
  detached or closed. Read-only tiles keep showing the seat without attaching,
  typing into it or resizing it. Fixed web geometry is opt-in through
  `terminal.fixed_geometry` (off by default).
  ([#2868](https://github.com/mvschwarz/openrig/pull/2868), [#2757](https://github.com/mvschwarz/openrig/pull/2757), [#2821](https://github.com/mvschwarz/openrig/pull/2821))
- **Herdr follow views** work on macOS too (protocol 22), open a labelled
  snapshot where live following isn't supported, and show a cleaner strip. ([#2663](https://github.com/mvschwarz/openrig/pull/2663), [#2706](https://github.com/mvschwarz/openrig/pull/2706))
- **Closing the herdr-core terminal that started OpenRig** no longer ends the
  daemon or its seats (per herdr-core's documented behaviour; a real close
  wasn't exercised). ([#2737](https://github.com/mvschwarz/openrig/pull/2737))
- **Also:** terminal snapshots keep colours; a reattach during a broker
  teardown works; a home under a symlinked parent records its real path;
  `rig doctor` says why tmux control mode is off. ([#2654](https://github.com/mvschwarz/openrig/pull/2654), [#2671](https://github.com/mvschwarz/openrig/pull/2671), [#2633](https://github.com/mvschwarz/openrig/pull/2633), [#2707](https://github.com/mvschwarz/openrig/pull/2707))

### Speed under load

- **The stuck sweep** batches its reads and yields every 50 rows: on a copy of
  a busy 340 MB database, a pass went from 10.2–11.4 s to 5.1–5.5 s and the
  longest stall from about 10 s to 0.57 s. ([#2649](https://github.com/mvschwarz/openrig/pull/2649))
- **`view.changed` events are no longer stored,** so the `events` table grows
  about a third as fast on the busy host measured, and opt-in
  `retention.events_days` prunes eight history-only event types. ([#2695](https://github.com/mvschwarz/openrig/pull/2695), [#2699](https://github.com/mvschwarz/openrig/pull/2699))
- **The web UI** loads the newest 100 events instead of the whole log. ([#2704](https://github.com/mvschwarz/openrig/pull/2704))
- **`daemon.seat_poll_interval_ms`** (1000 to 2000) trades activity freshness
  for daemon CPU on large fleets. ([#2688](https://github.com/mvschwarz/openrig/pull/2688))
- **Also:** with `OPENRIG_TMUX_CONTROL=1`, short sends and `set-option` use the
  control client; the idle-shell check reads the plain process table; skill
  catalog Git reads time out after five seconds. ([#2636](https://github.com/mvschwarz/openrig/pull/2636), [#2690](https://github.com/mvschwarz/openrig/pull/2690), [#2713](https://github.com/mvschwarz/openrig/pull/2713))

### Docs and tests

Daemon HTTP clients and bearer tokens ([#2652](https://github.com/mvschwarz/openrig/pull/2652)), the 0.7.10 capability map on
main ([#2736](https://github.com/mvschwarz/openrig/pull/2736)), a neutral TUI demo snapshot ([#2724](https://github.com/mvschwarz/openrig/pull/2724)), a web UI editor timer
([#2689](https://github.com/mvschwarz/openrig/pull/2689)), and test and CI fixes ([#2753](https://github.com/mvschwarz/openrig/pull/2753), [#2681](https://github.com/mvschwarz/openrig/pull/2681), [#2685](https://github.com/mvschwarz/openrig/pull/2685), [#2673](https://github.com/mvschwarz/openrig/pull/2673), [#2628](https://github.com/mvschwarz/openrig/pull/2628)).

### Behaviour that changed

- **Sends and work notices that were refused with `prompt_draft` now go
  through by default, joined to the person's draft** (above).
  `rig config set transport.draft_delivery refuse` restores the old refusal
  where OpenRig detects the draft, from the next send with no restart; under
  `refuse`, a draft only the input box shows now refuses too. ([#2645](https://github.com/mvschwarz/openrig/pull/2645), [#2653](https://github.com/mvschwarz/openrig/pull/2653))
- **A Pi seat with an absolute `PI_CODING_AGENT_DIR`** uses it as its account
  home on launch, restart, resume and restore; no `auth.json`, no launch. ([#2630](https://github.com/mvschwarz/openrig/pull/2630))
- **`/api/events` no longer emits `view.changed`,** live or replayed, so new
  ones leave the web UI's log, activity feed and For You and the historical
  telemetry export; the view streams still carry them. ([#2695](https://github.com/mvschwarz/openrig/pull/2695))
- **The stuck sweep** files one backlog notice where it filed one per row,
  skips `stalled-after-claim` inside the two windows above, re-checks each
  rule just before filing, and skips overlapping ticks. ([#2752](https://github.com/mvschwarz/openrig/pull/2752), [#2675](https://github.com/mvschwarz/openrig/pull/2675), [#2649](https://github.com/mvschwarz/openrig/pull/2649))
- **Managed compaction:** a prepared attempt stays `waiting`, and a manual
  `rig compact` over it reads `already_in_progress`. ([#2698](https://github.com/mvschwarz/openrig/pull/2698), [#2716](https://github.com/mvschwarz/openrig/pull/2716))
- **The daemon and seats no longer inherit `HC_SCOPE`, `HC_TERMINAL_ID` or
  `HC_TERMINAL_SOCKET`;** one already running keeps them until restarted. ([#2737](https://github.com/mvschwarz/openrig/pull/2737))
- **On Linux, the seats' tmux server runs in its own systemd user scope** when
  the daemon is a user service (above): the daemon unit's stop, restart and
  memory accounting no longer cover the seats. ([#2749](https://github.com/mvschwarz/openrig/pull/2749))
- **Read-only terminal tiles** show the seat without attaching and end with
  tmux's own error if they cannot read it. Writable tiles use the ordinary
  sizing attach; detaching ends that viewer, while the agent keeps running.
  ([#2757](https://github.com/mvschwarz/openrig/pull/2757), [#2868](https://github.com/mvschwarz/openrig/pull/2868))
- **Also:** each sender keeps one live held message per seat; daemon start
  doesn't re-send a failed wake to a seat with no receiver; restores record
  `restore.outcome_reconciled` themselves; `rig terminal open --follow` returns
  `follow_unsupported` with a snapshot. ([#2701](https://github.com/mvschwarz/openrig/pull/2701), [#2620](https://github.com/mvschwarz/openrig/pull/2620), [#2711](https://github.com/mvschwarz/openrig/pull/2711), [#2663](https://github.com/mvschwarz/openrig/pull/2663))
- **MCP and ACP:** an empty or placeholder seat value means no seat; the
  seatless `rig_whoami` text changed; `--front-door` is `front-door/v2`;
  grant-service callers' `destination` is optional; `rig acp serve` gives
  form-taking apps a form, leads step titles with the latest note, and asks
  nothing after a cancel. ([#2657](https://github.com/mvschwarz/openrig/pull/2657), [#2709](https://github.com/mvschwarz/openrig/pull/2709), [#2718](https://github.com/mvschwarz/openrig/pull/2718), [#2733](https://github.com/mvschwarz/openrig/pull/2733), [#2638](https://github.com/mvschwarz/openrig/pull/2638), [#2750](https://github.com/mvschwarz/openrig/pull/2750), [#2708](https://github.com/mvschwarz/openrig/pull/2708), [#2686](https://github.com/mvschwarz/openrig/pull/2686), [#2655](https://github.com/mvschwarz/openrig/pull/2655))
- **CLI:** `rig attach --self` outside tmux records `<name>@<rig>`;
  `rig host pair` keeps a request for its `--timeout`; `rig config set` and
  `reset` name environment overrides; `rig daemon start` and `stop` refuse when
  a blocked probe leaves identity or liveness unknown; `--host` receipts print
  a runnable command. ([#2641](https://github.com/mvschwarz/openrig/pull/2641), [#2692](https://github.com/mvschwarz/openrig/pull/2692), [#2547](https://github.com/mvschwarz/openrig/pull/2547), [#2502](https://github.com/mvschwarz/openrig/pull/2502), [#2678](https://github.com/mvschwarz/openrig/pull/2678))
- **Seat launches:** unchanged OpenRig copies of openrig-core's skills are
  removed, with warnings; the permission hook reads the installed policy lists
  on each call; model divergence reads pending until the new occupant's record.
  ([#2660](https://github.com/mvschwarz/openrig/pull/2660), [#2640](https://github.com/mvschwarz/openrig/pull/2640), [#2664](https://github.com/mvschwarz/openrig/pull/2664))

### Known limits

- **OpenShell:** on OpenShell 0.1.6 the maintained cleanup (`delete-owned`)
  now works for a custom image, and recreate and an exact resume passed in our
  native run. A restored guest still receives its startup text again, so strict
  recall after a restore isn't met, and the worker isn't end to end. The CA fix
  holds on 0.1.6. Never give the guest the daemon's main API port (normally
  7433). After a same-generation reconciled launch, run
  `rig environment connect` yourself. ([#2755](https://github.com/mvschwarz/openrig/pull/2755))
- **Drafts:** detection isn't complete. Under `refuse`, an unreadable input box
  lets the send go ahead, so an undetected draft goes with the message; under
  `deliver`, a result may not mention a draft it joined. ([#2645](https://github.com/mvschwarz/openrig/pull/2645), [#2653](https://github.com/mvschwarz/openrig/pull/2653))
- **A post-compaction step can still hold** when the box reads as typed, under
  draft-aware delivery or the typing guard, or after a lost `/compact`. Run
  `rig compact <seat> --cancel`, then send a restore request naming the newest
  restore map, marker and packet. A queue wake refused at a prompt now waits for
  that step, but recovery at daemon start and a new handoff's wake don't check
  for it yet. ([#2575](https://github.com/mvschwarz/openrig/issues/2575), [#2666](https://github.com/mvschwarz/openrig/pull/2666))
- **Draft-aware delivery to Claude:** a message held as `draft_input_unknown`
  still isn't retried. Whether managed compaction now gets past the banner
  (`target_activity_unknown`) wasn't retested. ([#2605](https://github.com/mvschwarz/openrig/issues/2605))
- **Claude provider switch:** the failure reported in [#2341](https://github.com/mvschwarz/openrig/issues/2341) ("The probe pane
  returned to a shell instead of staying inside the runtime") isn't shown fixed.
- **`rig exec`:** checked with Claude Code and Codex through their ACP
  adapters. A cancel is acknowledged, not settled, and says nothing about
  further spend. Cancel with `rig exec cancel`, not `rig acp cancel`.
- **ACP apps:** checked in T3 Code (Beta) 0.1.7 and with a scripted client; the
  unanswered-question notice hasn't run in a live app, nor the note-first step
  title in Zed. A cancel stops waiting; the work carries on. ([#2648](https://github.com/mvschwarz/openrig/pull/2648), [#2686](https://github.com/mvschwarz/openrig/pull/2686), [#2712](https://github.com/mvschwarz/openrig/pull/2712))
- **The `openrig` plugin** hasn't run in Claude Desktop, the Codex app or
  Copilot CLI. A seatless app can't claim, update, hand off or answer
  questions, and everyone using the app on a machine acts as its seat. ([#2647](https://github.com/mvschwarz/openrig/pull/2647), [#2657](https://github.com/mvschwarz/openrig/pull/2657), [#2683](https://github.com/mvschwarz/openrig/pull/2683))
- **Grant-service assistants** still aren't woken: an item stays queued until
  its receiver claims it. **Relay:** "Accepted by bridge" means the bridge has
  it, not the person, and a failed send replays only at a restart. ([#2735](https://github.com/mvschwarz/openrig/pull/2735), [#2624](https://github.com/mvschwarz/openrig/pull/2624))
- **Event retention** can't be undone, and the database file doesn't shrink. ([#2699](https://github.com/mvschwarz/openrig/pull/2699))
- **`keep_saved` skills:** a skill whose source changes between `rig down` and
  the restore comes back missing, named in the restore's warnings; an edited seat
  copy is kept. ([#2626](https://github.com/mvschwarz/openrig/pull/2626))
- **Read-only terminal tiles** each run one tmux command a second while
  showing. The earlier eight-tile showing measurement used about 6–8% of one
  core on an Apple Silicon Mac mini, against about 0.2% for attached 0.7.10
  tiles. This polling cost no longer applies to writable tiles. ([#2757](https://github.com/mvschwarz/openrig/pull/2757))
- **Early writable-tile input:** as in 0.7.10, Enter or Ctrl-C typed while a
  new tile is still attaching can close that viewer. The agent keeps running;
  reopen the view. Once attached, tmux handles input and paste directly.
  ([#2868](https://github.com/mvschwarz/openrig/pull/2868))
- **Kept writable tiles from 0.7.8, 0.7.9 or pre-reflow 0.7.11** keep their old
  client. Manually refresh them: close only their owned viewer and reopen with
  `rig terminal open`. For a `--follow` view, use `--no-follow` first, then open
  a fresh view. This does not touch the agent or its conversation; it is not an
  automatic migration. Existing 0.7.10 plain and read-only tiles stay as they are.
  ([#2868](https://github.com/mvschwarz/openrig/pull/2868))
- **Claude `launch_wrapper`** hasn't run with zsh, on macOS arm64 or with a real
  installed Claude; an alias or shell function named `claude` fails closed. ([#2746](https://github.com/mvschwarz/openrig/pull/2746))
- **Going back to 0.7.10:** besides the migrations, an older permission hook
  gives named-policy Claude sessions no decision until relaunched. ([#2640](https://github.com/mvschwarz/openrig/pull/2640))
- **Codex hooks:** a session kept running across an upgrade can show "Hook
  failed — plugin contents changed; hook approval required" until relaunched,
  and 0.7.11 changes openrig-core again. `rig seat restart --keep-conversation`
  refuses a Codex seat launched with developer instructions (`settings_drift`).
- **Codex hook setup:** with smol-toml 1.9.x and an existing `hooks.json`,
  OpenRig can leave its activity hooks and trust records unchanged. The range
  (`^1.8.0`) still permits 1.9.x; the repository lockfile uses 1.8.0. ([#2720](https://github.com/mvschwarz/openrig/issues/2720))
- **Claude Code 2.1.319 starts in auto mode by default,** so a new Claude seat
  may act without asking; manual mode restores asking.
- **Also:** permission requests in seat status show only the latest, in memory
  for five minutes, and suggested rules can contain sensitive values; Slack
  private channels need the documented, untested route, direct messages aren't
  supported and people reads haven't run live; a Codex snapshot restore writes
  OpenRig's guidance blocks into a tracked `AGENTS.md` (check `git status`); a
  scheduled reminder that fails before input isn't retried; SSH host status
  reads `unknown` behind ProxyJump or ProxyCommand; advisories don't show on a
  native resume; seats handed over before 0.7.9 refuse stop, restart and
  clean; after a project-local install, plain `rig` isn't found in the TUI's
  own shell; with Claude Code 2.1.319, `rig up` can wrongly say "Startup prompt
  still staged … press Enter"; two npm installs into one folder at once once
  left a partial install, cause unknown.
- **Fixed or changed from 0.7.10's known issues:** the bare update banner
  ([#2662](https://github.com/mvschwarz/openrig/pull/2662)) and the Claude launcher-script readiness timeout with `--no-chrome`
  ([#2751](https://github.com/mvschwarz/openrig/pull/2751)). 0.7.10's OpenShell limit is superseded by the one above.
- **The earlier limits below that 0.7.11 doesn't fix or change still apply.**

### Credits

Thanks to @billbenetti, @seanmcn, @smota, @Aummadour, @dajiaohuang, @w4rc0n,
@Mohsintl, @twotnguyen, @ziadeh and @Nikhi00718 for merged contributions.
Thanks to @billbenetti for the reports behind [#2752](https://github.com/mvschwarz/openrig/pull/2752), [#2660](https://github.com/mvschwarz/openrig/pull/2660), [#2738](https://github.com/mvschwarz/openrig/pull/2738), [#2749](https://github.com/mvschwarz/openrig/pull/2749), [#2666](https://github.com/mvschwarz/openrig/pull/2666) and [#2665](https://github.com/mvschwarz/openrig/pull/2665), to
@pr0xc3nt4ur1 for the report behind [#2740](https://github.com/mvschwarz/openrig/pull/2740) and [#2743](https://github.com/mvschwarz/openrig/pull/2743), to @oneandonlydean for
the process chain behind [#2751](https://github.com/mvschwarz/openrig/pull/2751), and to @niklasbaldi for the report and cause
behind [#2654](https://github.com/mvschwarz/openrig/pull/2654).
Thanks also to @ziadeh for the reports behind [#2622](https://github.com/mvschwarz/openrig/issues/2622) and [#2486](https://github.com/mvschwarz/openrig/issues/2486), and to @mlc-factory-bot for the reports behind [#2605](https://github.com/mvschwarz/openrig/issues/2605) and [#2607](https://github.com/mvschwarz/openrig/issues/2607).

## [0.7.10]

Published 2026-11-08 as `@openrig/cli@0.7.10`, built from the commit tagged
`v0.7.10` (`a226b1b6`).

OpenRig 0.7.10 is a patch for people running their own agent teams. After a
managed compaction, a step held because OpenRig can't read the seat's input box
now goes in after two idle polls instead of waiting with no end. Wakes and sends
get through a seat pane left in more than one tmux mode, and `rig exec` hands a
queue row's task to Claude Code or Codex as one finite run that outlives the
command (not yet run with a real adapter). Installing through the rigs skill tries a user-writable npm prefix
before a project-local install, and agent spec advisories now show at launch.
There are fixes across refocus, routing, status and speed under load, many
contributed by people using OpenRig. The OpenShell worker now does real work and
exports results, but its cleanup still fails against OpenShell 0.1.6, so don't
rely on cleanup or recreate yet: see [the OpenShell worker](#the-openshell-worker-in-0710).

### Before you upgrade

- **Restart the daemon after installing:**
  ```bash
  npm install -g @openrig/cli@0.7.10
  rig daemon stop && rig daemon start
  ```
  This release adds no migrations.
- **The bundled openrig-core plugin advances from 0.1.25 to 0.1.26.** Its Claude
  hooks add a `PermissionRequest` hook that reports permission requests to seat
  status, and its refocus hook and the refocusing skill's trace script changed.
  Managed refresh preserves replaced files under
  `$OPENRIG_HOME/backups/managed-refresh/<id>/`; reapply local edits you still
  need from that copy. ([#2615](https://github.com/mvschwarz/openrig/pull/2615), [#2562](https://github.com/mvschwarz/openrig/pull/2562), [#2582](https://github.com/mvschwarz/openrig/pull/2582), [#2587](https://github.com/mvschwarz/openrig/pull/2587))
- **Check your agent specs:** `rig agent validate <path>` now prints each
  advisory. A profile's `uses.<category>` written as a single value now selects
  that resource instead of being dropped, so a member using that profile fails to
  resolve if the resource pool doesn't hold it (see Behaviour that changed).
  ([#2585](https://github.com/mvschwarz/openrig/pull/2585), [#2606](https://github.com/mvschwarz/openrig/pull/2606))
- **If you run an OpenShell environment, rebuild its guest image** with this
  release's `guest.py` (`daemon/assets/openshell/README.md` describes the build).
  The CA repair below is in that file, which the image carries. ([#2602](https://github.com/mvschwarz/openrig/pull/2602))

### Finite runs: `rig exec`

- **`rig exec` runs one turn of a queue row's task on Claude Code or Codex**
  through its maintained ACP adapter, in a connector that outlives the command.
  `rig exec harnesses` shows the versions installed,
  `rig exec run <row> --harness claude` (or `codex`) starts it (`--plan` starts
  nothing, `--wait` waits), and `rig exec status` and `rig exec cancel` follow
  it. ([#2597](https://github.com/mvschwarz/openrig/pull/2597))
- **One run per row, and the row stays open.** Running it again returns the
  row's run instead of sending the task twice; `--again` starts another turn once
  it has ended. A run whose connector died without recording an outcome reads
  `interrupted`, outcome unknown. The outcome is the agent's report, and
  accepting the work stays with you. `--wait` exits 0 for `completed`, 2 for any
  other outcome and 3 when you stop waiting; a Ctrl-C there stops the wait, not
  the run. ([#2597](https://github.com/mvschwarz/openrig/pull/2597), [#2601](https://github.com/mvschwarz/openrig/pull/2601))
- **An ACP run's outcome note,** `rig acp run`'s included, carries the usage and
  cost the agent reported, each with its source, or unknown. ([#2597](https://github.com/mvschwarz/openrig/pull/2597))
- **`docs/reference/acp-agents.md`** covers both adapters
  (`@agentclientprotocol/claude-agent-acp` 0.101.0 and
  `@agentclientprotocol/codex-acp` 2.5.0): installing them, which native
  versions run, and how their permissions, refusals and cancels differ. ([#2596](https://github.com/mvschwarz/openrig/pull/2596))

### The OpenShell worker in 0.7.10

**The OpenShell worker hasn't run end to end on 0.7.10. Don't rely on this path
yet.**

0.7.10 changes the two things our release testing on 0.7.9 found. Tested against
OpenShell 0.1.6, the first fix holds and the second doesn't:
- **The guest's CA settings reach its Claude.** The guest launcher built
  Claude's environment from scratch with only the provider settings, so a CA the
  OpenShell exec supplied never arrived, and API calls failed with
  `SELF_SIGNED_CERT_IN_CHAIN`. It now also passes `NODE_EXTRA_CA_CERTS`,
  `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE` and `CURL_CA_BUNDLE`, each only when the
  exec supplies it. Nothing else is copied, and nothing turns TLS checks off.
  With OpenShell 0.1.6 the guest now authenticates, does useful work, makes a
  verified export and completes its task.
  Rebuild the guest image to get it (above). ([#2602](https://github.com/mvschwarz/openrig/pull/2602))
- **Deleting an owned environment reads Podman's inventory.** The cleanup step
  asked for routes Podman serves only under a version prefix, misread the "Not
  Found" reply, and never sent the delete. It now uses routes Podman serves
  without one, and a volume counts as gone only when one complete volume listing
  leaves it out. Any other answer stops as `environment_cleanup_unconfirmed`,
  with the HTTP status. The maintained cleanup still fails against OpenShell
  0.1.6, which doesn't mount a workspace volume (see Known limits). ([#2603](https://github.com/mvschwarz/openrig/pull/2603))

An exact restore hasn't been shown: recreate and restore can't run while the
cleanup fails.

### Compaction, delivery and terminals

- **A held post-compaction step now goes in.** Each step after a managed
  compaction (the turn boundary, the restore request, the audit) went only into
  an input box that read empty, so a box OpenRig couldn't read held the restore
  request on every poll, and the seat sat idle without its restore. Now, after
  two idle polls in a row that can't read the box, the next poll sends the step,
  and `rig compact <seat> --state` and `rig seat status` say it went in over a
  box OpenRig couldn't read, never that the box was empty. Some cases still hold
  (see Known limits). ([#2576](https://github.com/mvschwarz/openrig/pull/2576), refs [#2575](https://github.com/mvschwarz/openrig/issues/2575))
- **Wakes and sends leave every tmux mode.** A pane scrolled into copy mode, with
  run-shell output, a chooser, customize or clock mode on top, kept a mode after
  one cancel, and the send was refused until someone left it by hand. Delivery
  now runs tmux's `copy-mode -q`, which leaves them all, with a single cancel
  where that fails (tmux before 3.1a), and a refusal names why leaving failed.
  ([#2594](https://github.com/mvschwarz/openrig/pull/2594))
- **A scrolled pane with a stale record no longer blocks delivery.** tmux
  reuses pane IDs after a server restart, so a stale binding, from another rig
  for example, can name the same pane as a live seat. Leaving the mode was
  addressed by that raw pane ID, which then matched two seats, so it was
  refused before anything was written and the send failed with nothing sent.
  Leaving the mode now goes through the seat's address, as the text and Enter
  writes already did. The stale binding itself is unchanged.
  ([#2644](https://github.com/mvschwarz/openrig/pull/2644))
- **A writable rig, pod or seat view sizes the pane it shows,** instead of
  keeping an older attached client's size. Read-only views are unchanged. ([#2614](https://github.com/mvschwarz/openrig/pull/2614))
- **Herdr views kept across an upgrade keep working,** on Linux Herdr 0.9.5 /
  protocol 22. A viewer or follow view kept from 0.7.5 through 0.7.9 now counts
  as the same attachment when only OpenRig's tile script changed, and moves to
  the current command, so the viewer stays confirmed and the follow view goes on
  adding and closing tiles. A kept viewer that's already running keeps its
  earlier sizing for as long as it runs, its own re-attaches included; writable
  viewers opened after the upgrade size their pane. A different session, tmux,
  server or read-only setting still holds the view, as before. Checked against
  the scripts those releases used, not yet with a live Herdr. It follows
  @natefaerber's approach in
  [#2467](https://github.com/mvschwarz/openrig/pull/2467). ([#2634](https://github.com/mvschwarz/openrig/pull/2634))

### Coordination and status

- **Routing and receipts:**
  - a send to `<seat>@<rig>@<this host's ID>` goes to this host even when a
    remote host is selected;
  - `rig broadcast` prints `UNCONFIRMED`, not `FAILED`, for a recipient its text
    or Enter may have reached, and points to `rig capture` before any resend;
  - `rig seat stop`, `clean` and in-place restart, when they refuse a seat
    handed over before 0.7.9, say why and no longer suggest `rig unclaim`;
  - `rig roster show` and `find` read a seat's activity as unknown
    ("Conflicting activity observations") when two routes to it disagree;
  - `rig seat set-runtime` finds a pod seat's authored recap.
  ([#2600](https://github.com/mvschwarz/openrig/pull/2600), [#2572](https://github.com/mvschwarz/openrig/pull/2572), [#2574](https://github.com/mvschwarz/openrig/pull/2574), [#2593](https://github.com/mvschwarz/openrig/pull/2593))
- **Refocus:** unresolved typed work, and a `rig queue whoami` that timed out,
  print a named trace gap with project-level orientation, labelled as not
  evidence of a current mission, instead of counting as a refocus failure.
  ([#2582](https://github.com/mvschwarz/openrig/pull/2582), [#2587](https://github.com/mvschwarz/openrig/pull/2587))
- **Updates to people:** the stuck sweep no longer files an informational update
  to a registered person as an unclaimed obligation, unless its quiet-hours hold
  was orphaned. ([#2586](https://github.com/mvschwarz/openrig/pull/2586))
- **Slack:** `rig slack status` shows relay attempts to another host still
  awaiting a response. It's a count for the current connector at that moment, so
  zero doesn't prove nothing is in flight. ([#2569](https://github.com/mvschwarz/openrig/pull/2569))
- **Permission requests in seat status:** `rig seat status` shows a Claude
  seat's latest permission request as openrig-core's hook observed it, with
  Claude's own suggested rules labelled as suggestions. Nothing is applied,
  approved or stored. ([#2562](https://github.com/mvschwarz/openrig/pull/2562))

### Install, specs and errors

- **The rigs skill's install step,** when npm's global prefix isn't writable,
  now has the agent point npm's prefix at a folder the person owns whose `bin` is
  on their login PATH, or use a version manager's Node, saying first what that
  changes, and install inside the project only if neither works. ([#2611](https://github.com/mvschwarz/openrig/pull/2611))
- **Plain `rig` works in managed Codex seats however OpenRig was installed,**
  with a Codex that supports `allow_login_shell` (checked in Codex's source at
  0.162.1 and 0.166); not yet run with a live Codex seat. OpenRig now passes Codex `-c allow_login_shell=false`, so tool commands run in
  a non-login shell and inherit the environment their pane's shell set up,
  OpenRig's command folder included. To defer to Codex's own setting instead,
  run `rig config set launch.codex_login_shell true`; it applies at each seat's
  next launch, and a restart in place keeps the running choice. ([#2613](https://github.com/mvschwarz/openrig/pull/2613))
- **Agent spec advisories show where you'll see them:** `rig up`, a fresh restore
  and a first-start retry report each as a launch warning naming the member,
  spec and path, and `rig agent validate` prints them whether or not the spec is
  valid. They never stop a launch. ([#2606](https://github.com/mvschwarz/openrig/pull/2606))
- **An unknown key under a profile's `uses`,** such as a typo,
  gets an advisory instead of being ignored silently. ([#2618](https://github.com/mvschwarz/openrig/pull/2618))
- **Clearer errors:**
  - a rejected terminal-token request says "Terminal auth failed" and names
    `OPENRIG_TERMINAL_BEARER_TOKEN`, or `OPENRIG_AUTH_BEARER_TOKEN` when
    terminal auth falls back to it;
  - the TUI shows the daemon's own message when it refuses a launch;
  - `rig doctor` gives up on its cmux status and `--spec` topology reads after 2
    seconds each, so a listener that never answers can't hold it.
  ([#2577](https://github.com/mvschwarz/openrig/pull/2577), [#2556](https://github.com/mvschwarz/openrig/pull/2556), [#2564](https://github.com/mvschwarz/openrig/pull/2564))
- **Docs:** a Codex config fragment can't install a named Codex profile, with
  how to keep a profile with full access or a `codex_permissions` envelope; and
  a Claude seat that selects openrig-core loads its skills with the plugin.
  ([#2604](https://github.com/mvschwarz/openrig/pull/2604), [#2584](https://github.com/mvschwarz/openrig/pull/2584))

### Speed under load

- **The execution view** (`GET /api/views/execution`, behind the TUI's execution
  view and `rig view show execution`) reads the review registry once per request
  instead of once per slice, and yields to the event loop while it does. Its
  other synchronous steps are unchanged. ([#2578](https://github.com/mvschwarz/openrig/pull/2578))
- **A queue listing** looks recovery rows up through one index per listing
  instead of a scan for each listed row. It hasn't been measured on a live
  daemon. ([#2588](https://github.com/mvschwarz/openrig/pull/2588))
- **The event notification drain** reads pages of at most 500 rows instead of
  the whole remaining tail. It bounds rows per read, not bytes, and still runs to
  the end synchronously; no latency change on a live install is claimed.
  ([#2610](https://github.com/mvschwarz/openrig/pull/2610))

### For runner authors and integrators

- **The runner contract says what has run with a real runner.**
  `docs/reference/harness-runner-contract.md` and the dsh example say what has
  run natively, at what scope, and what hasn't; any other runner, provider or
  path stays unqualified until shown. The 0.7.8 Known limits line below that said
  no harness had run end to end is struck and corrected in place.
  ([#2592](https://github.com/mvschwarz/openrig/pull/2592), [#2595](https://github.com/mvschwarz/openrig/pull/2595))
- **Telemetry:** `docs/reference/telemetry.md` says OpenRig's guarantee ends at
  its finite reads, versioned by `schemaVersion` 1, and links the separately
  maintained openrig-telemetry exporter, which OpenRig doesn't test or
  guarantee. ([#2589](https://github.com/mvschwarz/openrig/pull/2589))
- **Also:** the real-tmux transport test waits for the shell's prompt before
  typing. ([#2559](https://github.com/mvschwarz/openrig/pull/2559))

### Behaviour that changed

- **Managed Codex seats run tool commands in a non-login shell** (above).
  Inherited setup isn't re-run for each command, so setup that lives only in
  login or rc files (such as `~/.bashrc` lines your login file doesn't source, or
  a tmux `default-command` that doesn't start a login shell), shell functions and
  aliases may be missing from tool commands. A model request for `login: true`
  gets Codex's own refusal, "login shell is disabled by config". With
  `launch.codex_login_shell` on, OpenRig omits its override rather than forcing
  login shells, so a login file that sets `PATH` outright can then hide `rig`.
  ([#2613](https://github.com/mvschwarz/openrig/pull/2613))
- **A held post-compaction step goes in after two idle polls that can't read the
  input box** (above). A draft OpenRig can't recognise in that box may receive
  the restore text. ([#2576](https://github.com/mvschwarz/openrig/pull/2576))
- **A send or wake leaves every tmux mode in a seat's pane,** including a
  chooser, customize or clock mode a person has open, where before it was
  refused. ([#2594](https://github.com/mvschwarz/openrig/pull/2594))
- **A send to `<seat>@<rig>@<this host's ID>`** goes to this host, not the
  selected remote host. ([#2600](https://github.com/mvschwarz/openrig/pull/2600))
- **A profile's `uses.<category>` written as a single value** (for example
  `uses.skills: review`) used to validate and then be dropped. It now counts as a
  one-item list, with an advisory suggesting list syntax: a member using that
  profile gets the resource, or fails to resolve with "not found in resource
  pool" when the pool doesn't hold it. Other malformed `uses` shapes are
  advisories, not new errors. ([#2585](https://github.com/mvschwarz/openrig/pull/2585))
- **`rig up` can print new warnings,** one per agent spec advisory, and
  `rig agent validate` prints them. ([#2606](https://github.com/mvschwarz/openrig/pull/2606))
- **`rig broadcast`** prints `UNCONFIRMED` for a recipient it may have reached;
  its exit code and `N/M delivered` count are unchanged. ([#2572](https://github.com/mvschwarz/openrig/pull/2572))
- **`rig roster show` and `find`** read conflicting activity as unknown.
  ([#2574](https://github.com/mvschwarz/openrig/pull/2574))
- **The refocus hook** no longer counts unresolved typed work or a timed-out
  `rig queue whoami` as a failure, and a timed-out refocus clears the pending
  post-compaction retry. ([#2582](https://github.com/mvschwarz/openrig/pull/2582), [#2587](https://github.com/mvschwarz/openrig/pull/2587))
- **The stuck sweep** no longer flags informational updates to registered people
  as unclaimed obligations. ([#2586](https://github.com/mvschwarz/openrig/pull/2586))
- **A rejected terminal-token request** gets "Terminal auth failed" instead of
  "Mission Control auth failed"; its status code and fields are unchanged.
  ([#2577](https://github.com/mvschwarz/openrig/pull/2577))

### Known limits

- **OpenShell:** maintained cleanup (`delete-owned`) fails against OpenShell
  0.1.6, which doesn't mount a workspace volume, so recreate and restore can't
  run (above). A cleanup error that's thrown still omits its stage and whether
  its delete was sent, and the inventory is a snapshot, not an atomic read.
  0.7.8's requirements, cost note
  and cleanup limits still apply, including "Never grant the guest access to the
  daemon's main API port (normally 7433)." A same-generation reconciled launch
  opens no viewer, so run `rig environment connect` yourself; non-text startup
  actions aren't supported on environment seats. ([#2603](https://github.com/mvschwarz/openrig/pull/2603))
- **`rig exec`:** no real adapter has run under it yet; one run per row,
  detached ownership and reconciling were checked against a stand-in agent.
  Concurrent runs, long or background tasks, recovery across a reboot, MCP
  servers and Windows aren't covered. A cancel is acknowledged, not settled, and
  says nothing about further spend. Cancel an exec run with `rig exec cancel`:
  `rig acp cancel` given its ID while it's still requested can signal the wrong
  process. A Ctrl-C just before the connector is launched isn't caught by
  `--wait`.
  ([#2597](https://github.com/mvschwarz/openrig/pull/2597), [#2601](https://github.com/mvschwarz/openrig/pull/2601))
- **After a managed compaction, a step can still hold:** when the input box
  reads as typed, with or without a suggestion; on a seat whose draft-aware
  delivery or typing guard holds OpenRig's input; and after a `/compact` whose
  result was lost. To take over by hand, run `rig compact <seat> --cancel`, then
  send the seat a restore request naming its newest restore map, its restore
  marker and its packet; a step already being pasted can still land. Which
  reading the reported seat's box gave isn't established, so the report stays
  open. ([#2575](https://github.com/mvschwarz/openrig/issues/2575))
- **Draft-aware delivery to Claude:** on 0.7.8 with Claude Code 2.1.319,
  deliveries to idle Claude agents, queue wakes included, were reported held at
  an empty prompt when a narrow pane showed
  `✔ Update installed · Restart to update` on its own line. 0.7.10 still doesn't
  recognize that bare banner, though it recognizes `/rc` and the full versioned
  banner. A message the draft-aware delivery path holds isn't replayed
  automatically by that path. ([#2605](https://github.com/mvschwarz/openrig/issues/2605))
- **Grant-service assistants aren't woken:** "an item stays queued until its
  receiver claims it."
- **Open updates for a person** read a 1,001-row window, so a page can come back
  short, marked `truncated`.
- **Slack:** a private channel needs the documented route, which we don't test,
  and direct messages aren't supported. The channel and people reads, and a
  click on a re-parked ask, haven't been run against a live Slack workspace.
  Redaction of the bot token from a transport error can still leave a malformed
  token fragment shorter than six characters, so review an error before sharing
  it. ([#2503](https://github.com/mvschwarz/openrig/pull/2503))
- **SSH host status** reads `unknown` behind a ProxyJump or ProxyCommand; that
  isn't proof the connection is broken. ([#2488](https://github.com/mvschwarz/openrig/pull/2488))
- **Shared asks:** "a click's option written before its answer row … can stand
  beside or inside the closer's answer without the first clicker's authorship."
- **Existing seats** last launched fresh before 0.7.9 pick up Codex launch
  instructions and the single skill load at their next fresh launch. A
  `CLAUDE.md` or `AGENTS.md` that already grew isn't trimmed.
- **Permit records** last as long as stream retention keeps them. A permit a
  runner makes on its own, when it can't reach OpenRig, is in its pane only. For
  an ask opened before 0.7.9, a record may omit the option's kind. ([#2361](https://github.com/mvschwarz/openrig/pull/2361))
- **Permission requests in seat status** show only the latest one, held in
  memory for five minutes and lost on a daemon restart. Claude's suggested rules
  can contain sensitive values, and `rig seat status` and both seat-status routes
  can return them. ([#2562](https://github.com/mvschwarz/openrig/pull/2562))
- **Agent spec advisories** don't show for a native resume that continues a
  saved conversation, since it doesn't reload the spec. ([#2606](https://github.com/mvschwarz/openrig/pull/2606))
- **Seats handed over before 0.7.9** keep their adopted origin until a later
  launched handover or managed launch records a new session, so until then
  `rig seat stop`, `restart` and `clean` refuse them; the refusal now says so.
  ([#2440](https://github.com/mvschwarz/openrig/pull/2440), [#2572](https://github.com/mvschwarz/openrig/pull/2572))
- **Codex hooks after an upgrade:** Codex sessions kept running across the
  upgrade to 0.7.9 showed "Hook failed — plugin contents changed; hook approval
  required" until relaunched; in that upgrade test, one seat restarted with
  OpenRig's managed restart showed no review afterwards. 0.7.10 changes
  openrig-core's files again.
- **The runner contract** has run natively only at the scope its status section
  states (`docs/reference/harness-runner-contract.md`); any other runner,
  provider or path is unqualified until shown.
- **Fixed or changed from 0.7.9's limits:** the OpenShell worker's CA settings
  (fixed, and shown working with OpenShell 0.1.6) and owned-delete inventory
  (changed, but the cleanup still fails against 0.1.6; see above), a
  restore request held after a managed compaction, `rig broadcast`'s `FAILED`
  for an uncertain recipient, the refusal for a seat handed over before 0.7.9,
  where to read what has run under the runner contract, and Codex seats'
  `rig: command not found` (now a non-login shell by default; see Behaviour that
  changed).
- **The 0.7.8 limits that 0.7.9 didn't fix or change, and the 0.7.7 and 0.7.6
  limits, below still apply.**

### Credits

Thanks to @dajiaohuang, @Aummadour, @billbenetti, @smota, @Nikhila-Dhevi-R and
@Vaishnavi220506 for merged contributions, and to @AlephCasara, whose work on a
fork pointed us to the unpaged event notification drain
([#2610](https://github.com/mvschwarz/openrig/pull/2610)), and to @natefaerber, whose
approach in [#2467](https://github.com/mvschwarz/openrig/pull/2467) the Herdr view fix follows. Thanks to
@billbenetti, @KM199, @ziadeh, @dajiaohuang, @jajabong, @george661 and
@aanestesia for reports carried into this release, and to @smota for the
OpenTelemetry discussion behind [#2589](https://github.com/mvschwarz/openrig/pull/2589).

## [0.7.9]

Published 2026-11-06 as `@openrig/cli@0.7.9`, built from the commit tagged
`v0.7.9` (`ddb9d25b`).

OpenRig 0.7.9 follows through on 0.7.8. A person's typed words on a runner
seat's permission ask now reach the agent, each permit OpenRig grants a runner
by default is recorded, and a runner can keep a long, quiet turn reading
working. New stream observations go to the queue worker by default. Fresh Pi
seats, and fresh Codex seats on Codex 0.164.0 or later, can keep OpenRig's
guidance out of your repository's `AGENTS.md`. There are fixes across delivery,
asks, handover, install and recovery, many reported or contributed by people
using OpenRig. The OpenShell worker that wasn't usable in 0.7.8 still isn't
usable in 0.7.9; read [The OpenShell worker](#the-openshell-worker-in-079)
before relying on it.

### Before you upgrade

- **Restart the daemon after installing:**
  ```bash
  npm install -g @openrig/cli@0.7.9
  rig daemon stop && rig daemon start
  ```
  Four migrations (146 to 149) record a Pi seat's guidance file, what OpenRig
  last wrote in each managed guidance block, an index for reading a rig's
  outbox, and the stream intake position.
  ([#2432](https://github.com/mvschwarz/openrig/pull/2432), [#2461](https://github.com/mvschwarz/openrig/pull/2461), [#2496](https://github.com/mvschwarz/openrig/pull/2496), [#2321](https://github.com/mvschwarz/openrig/pull/2321))
- **Stream intake is on by default.** Each `rig stream emit` now opens an
  intake row for the kernel queue worker (`queue.worker`), or adds a note to the
  one still unclaimed. The row wakes the queue worker like any queue row, and
  earlier stream history isn't replayed. **To keep 0.7.8's behaviour,** with no
  intake rows, run this after installing: `rig config set stream.intake off`.
  ([#2321](https://github.com/mvschwarz/openrig/pull/2321))
- **The bundled openrig-core plugin advances from 0.1.24 to 0.1.25.** Its
  seat-continuity-and-handover skill changed. Managed refresh preserves replaced
  files under `$OPENRIG_HOME/backups/managed-refresh/<id>/`; reapply local edits
  you still need from that copy. ([#2420](https://github.com/mvschwarz/openrig/pull/2420), [#2554](https://github.com/mvschwarz/openrig/pull/2554))
- **If you run an OpenShell environment, rebuild its guest image** with this
  release's helper (`daemon/assets/openshell/README.md`). An older helper
  rejects the new startup step, and the error names the rebuild. ([#2418](https://github.com/mvschwarz/openrig/pull/2418))

### Runner seats

- **A person's typed words reach the agent, and the ask says what they do.** A
  reply of just yes or no counts as the agent's allow or reject. "Any other
  words choose nothing": OpenRig's default permits the request when the agent
  offered an allow option, and the words come back whole in the read result as
  `said`. Section 7 of `docs/reference/harness-runner-contract.md` lets a runner
  queue them for the agent "as an ordinary prompt" after the current turn:
  "They're never the answer." A runner that drops them still keeps the contract.
  ([#2363](https://github.com/mvschwarz/openrig/pull/2363), [#2561](https://github.com/mvschwarz/openrig/pull/2561))
- **Each permit OpenRig grants by default is recorded,** once, as a stream item
  from the seat: when no one can be asked, and when an ask is closed without a
  choice (a row passed to an agent seat included). The record names the tool
  call, why no person answered (for a closed ask, who closed which row and how),
  the option the agent got with its kind, and the conversation and request or
  the ask. Read the records with `rig stream list --tag runner-permission-permit`,
  or `--source <seat>`. A record has no destination, and one that can't be
  written doesn't change the permit. Stream intake reads past it, so it opens no
  intake row and wakes no one. ([#2361](https://github.com/mvschwarz/openrig/pull/2361), [#2563](https://github.com/mvschwarz/openrig/pull/2563))
- **A working beat keeps a long, quiet turn reading working.** A runner may post
  `active` / `liveness` while a prompt is outstanding and its agent is alive
  (section 4); one that sends no beats behaves as before. The Pi runner and the
  dsh example post it. ([#2370](https://github.com/mvschwarz/openrig/pull/2370), [#2336](https://github.com/mvschwarz/openrig/pull/2336), [#2399](https://github.com/mvschwarz/openrig/pull/2399), [#2388](https://github.com/mvschwarz/openrig/pull/2388))
- **The conformance check** covers the beat, and no longer falsely fails a
  correct runner on a busy machine (cases 1, 2 and 4b).
  ([#2368](https://github.com/mvschwarz/openrig/pull/2368), [#2375](https://github.com/mvschwarz/openrig/pull/2375), [#2388](https://github.com/mvschwarz/openrig/pull/2388), [#2530](https://github.com/mvschwarz/openrig/pull/2530))
- **Section 8 names ACP's `session/resume`,** and the dsh example reads
  `DSH_SEAT_BIN` and `DSH_SEAT_HOME`, which a member's `env:` can set, and
  reports dsh's real version. ([#2364](https://github.com/mvschwarz/openrig/pull/2364), [#2414](https://github.com/mvschwarz/openrig/pull/2414))

### The OpenShell worker in 0.7.9

**The OpenShell worker still doesn't work in 0.7.9. Don't rely on this path.**

0.7.9 repairs the layer that stopped it in 0.7.8: in our release testing the
guest's agent now starts and reaches its first input. Startup reaches the guest
through a hash-checked first-input file, and nothing is typed through the host
viewer; the case where the viewer exits wasn't run in our release testing.
Readiness checks the guest's own execution, and a failed owned delete reports
the stage that failed.
([#2418](https://github.com/mvschwarz/openrig/pull/2418), [#2404](https://github.com/mvschwarz/openrig/pull/2404))

Our release testing on 0.7.9 then found two more problems:
- **The worker can't reach its model.** The guest's Claude starts, but every API
  call fails with `SELF_SIGNED_CERT_IN_CHAIN`. The guest launcher builds a clean
  environment and leaves out the CA settings the OpenShell exec supplies
  (`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE` and
  `CURL_CA_BUNDLE`).
- **Deleting an owned environment doesn't run.** Its inventory step misreads a
  "Not Found" reply, so the delete is never sent and the owned resources stay.
  In our test they were removed with the vendor's own cleanup.

Attached resources were kept, as intended, and the worker stopped cleanly. With
the four CA settings passed through by hand, a worker did useful work; a
verified export, an exact restore and a finished task weren't shown. Fixes for
both problems are on `main` ([#2602](https://github.com/mvschwarz/openrig/pull/2602),
[#2603](https://github.com/mvschwarz/openrig/pull/2603)). They aren't in 0.7.9
and haven't been run end to end.

### Assistants connected through a grant service (experimental)

**Experimental and unsupported. Off by default. Use at your own risk.** This path
needs a grant service that you supply and run; ordinary use of OpenRig doesn't
need one. With `rig mcp serve --http --grant-service <url>`, a connected
assistant can now claim, update and park the rows addressed to its own seat, and
see its team with `rig_team`, within the scope its existing tools have. Serving
MCP over HTTP behind your own tunnel "is like opening a port in your firewall."
See `docs/reference/hosted-members.md`. ([#2384](https://github.com/mvschwarz/openrig/pull/2384))

### For client authors

- **New reads:** `GET /api/gateway/participants` (people and the default
  person), `GET /api/queue/open-human-updates` (a person's open updates, without
  Slack), `GET /api/queue/outbox/list?rig=<rig>` (a rig's messages in one
  request), and `GET /api/gateway/slack/channels` and `/users` (a page of public
  channels or of people, without the client holding the bot token).
  ([#2495](https://github.com/mvschwarz/openrig/pull/2495), [#2497](https://github.com/mvschwarz/openrig/pull/2497), [#2496](https://github.com/mvschwarz/openrig/pull/2496), [#2501](https://github.com/mvschwarz/openrig/pull/2501))
- **Settle exactly the decision a person reviewed:** `GET /api/queue/:qitemId`
  returns `decisionRevision`, and answer, resolve, approve and deny take an
  optional `expectedRevision`. A stale one gets 409 `decision_revision_changed`
  with nothing written; a caller that sends none acts as before. ([#2448](https://github.com/mvschwarz/openrig/pull/2448))
- **A client reference:** `docs/reference/daemon-http-clients.md`, with a recipe
  for people, open updates and a rig's outbox. ([#2490](https://github.com/mvschwarz/openrig/pull/2490), [#2524](https://github.com/mvschwarz/openrig/pull/2524))

### Seats, delivery and the TUI

- **Delivery:**
  - a Claude prompt suggestion isn't taken for a person's draft;
  - a long line Claude wraps short of the box is still submitted;
  - a guarded wake recovers its own paste instead of holding later deliveries;
  - a wake isn't typed into Claude's open Theme picker, or refused because a
    reply quotes a permission question;
  - a seat that starts, or takes over a seat, with held messages is told about
    them; each watchdog job holds one reminder, and handoffs pass a full held
    quota;
  - a reminder that couldn't reach its seat, for example after a reboot, stays
    owed and retries;
  - a stalled tmux client is ended after 30 seconds.
  ([#2435](https://github.com/mvschwarz/openrig/pull/2435), [#2436](https://github.com/mvschwarz/openrig/pull/2436), [#2447](https://github.com/mvschwarz/openrig/pull/2447), [#2514](https://github.com/mvschwarz/openrig/pull/2514), [#2520](https://github.com/mvschwarz/openrig/pull/2520), [#2437](https://github.com/mvschwarz/openrig/pull/2437), [#2442](https://github.com/mvschwarz/openrig/pull/2442), [#2438](https://github.com/mvschwarz/openrig/pull/2438), [#2478](https://github.com/mvschwarz/openrig/pull/2478), [#2452](https://github.com/mvschwarz/openrig/pull/2452))
- **Status and receipts:**
  - an idle Claude with newer footer rows reads idle, and a busy Codex with a
    quiet window reads working;
  - window samples older than their bound no longer decide a seat's activity, so
    a seat whose pane can't be read reads unknown, not its last verdict;
  - `rig send --verify` and `rig walk` report unconfirmed when they can't see the
    result, and uncertain sends and broadcast recipients read `indeterminate`;
  - a broadcast that reached nobody doesn't say "Delivered";
  - replies to `human@kernel`, `human@host` and people forwarded from another
    host get a usable `rig queue create` hint.
  ([#2470](https://github.com/mvschwarz/openrig/pull/2470), [#2500](https://github.com/mvschwarz/openrig/pull/2500), [#2558](https://github.com/mvschwarz/openrig/pull/2558), [#2509](https://github.com/mvschwarz/openrig/pull/2509), [#2510](https://github.com/mvschwarz/openrig/pull/2510), [#2505](https://github.com/mvschwarz/openrig/pull/2505), [#2507](https://github.com/mvschwarz/openrig/pull/2507), [#2512](https://github.com/mvschwarz/openrig/pull/2512), [#2359](https://github.com/mvschwarz/openrig/pull/2359), [#2493](https://github.com/mvschwarz/openrig/pull/2493), [#2504](https://github.com/mvschwarz/openrig/pull/2504))
- **Guidance and handover:**
  - an edit to a culture or startup file reaches the next start, and a block you
    edited by hand is kept and named;
  - a shared `CLAUDE.md` or `AGENTS.md` stops growing by a line each launch;
  - a Claude seat loads openrig-core's skills once;
  - a fresh or rebuild handover successor gets its guidance back for every
    runtime and a list of its startup files, role first, and is marked when a
    required file is missing;
  - launched successors can be stopped, restarted and cleaned, and the rebuild
    receipt reports its lineage record and the old process truthfully;
  - a Claude launched through the native installer's symlink can be rebuilt, a
    slow classic resume under a non-exec launch shell no longer lands in
    attention, and a `local:` Claude seat gets its activity hooks back on a
    contained resume; restores use the seat's launch directory.
  ([#2441](https://github.com/mvschwarz/openrig/pull/2441), [#2443](https://github.com/mvschwarz/openrig/pull/2443), [#2432](https://github.com/mvschwarz/openrig/pull/2432), [#2461](https://github.com/mvschwarz/openrig/pull/2461), [#2376](https://github.com/mvschwarz/openrig/pull/2376), [#2433](https://github.com/mvschwarz/openrig/pull/2433), [#2457](https://github.com/mvschwarz/openrig/pull/2457), [#2387](https://github.com/mvschwarz/openrig/pull/2387), [#2402](https://github.com/mvschwarz/openrig/pull/2402), [#2474](https://github.com/mvschwarz/openrig/pull/2474), [#2458](https://github.com/mvschwarz/openrig/pull/2458), [#2466](https://github.com/mvschwarz/openrig/pull/2466), [#2440](https://github.com/mvschwarz/openrig/pull/2440), [#2420](https://github.com/mvschwarz/openrig/pull/2420), [#2371](https://github.com/mvschwarz/openrig/pull/2371), [#2518](https://github.com/mvschwarz/openrig/pull/2518), [#2479](https://github.com/mvschwarz/openrig/pull/2479), [#2373](https://github.com/mvschwarz/openrig/pull/2373))
- **Asks and answers:**
  - in a shared workspace, any registered person settles another's ask as
    themselves, and the first answer wins everywhere;
  - a person may have no connector binding, and is then asked on Steering and in
    the Feed only;
  - a click on a re-parked Slack ask records a new answer and wakes its asker;
  - a Slack ask's post shows it was handled once its row settles;
  - For You no longer offers Approve on an ask with questions.
  ([#2386](https://github.com/mvschwarz/openrig/pull/2386), [#2419](https://github.com/mvschwarz/openrig/pull/2419), [#2421](https://github.com/mvschwarz/openrig/pull/2421), [#2472](https://github.com/mvschwarz/openrig/pull/2472), [#2415](https://github.com/mvschwarz/openrig/pull/2415))
- **Compaction:** managed compaction reads a small Claude pane at a readable
  size; a manual `rig compact` that times out says whether the restore map was
  ready; a Pi seat shows a failed or cancelled compaction as such.
  ([#2445](https://github.com/mvschwarz/openrig/pull/2445), [#2400](https://github.com/mvschwarz/openrig/pull/2400), [#2537](https://github.com/mvschwarz/openrig/pull/2537))
- **Install, hosts and setup:**
  - the openrig-upgrade skill backs up without the sqlite3 CLI when Node has
    `node:sqlite`;
  - preflight warns when a Codex seat's login shell can't find `rig`;
  - the experiment config can be written where Node has no `process.getuid`;
  - bundle unpack restores archived owner bits;
  - the Pi Node check is bounded, and `rig doctor` no longer hangs on a port held
    by a listener that never replies;
  - a scoped launch on tmux 3.4 keeps its default command;
  - the kernel's template survives a daemon restart;
  - `rig host ls` reads your ssh config with `ssh -G`, which runs any
    `Match exec` command in it, and `rig host pair` names the bearer token the
    target needs;
  - the install docs describe the installer's step-4 outcome and the first
    kernel's provider choice.
  ([#2394](https://github.com/mvschwarz/openrig/pull/2394), [#2522](https://github.com/mvschwarz/openrig/pull/2522), [#2449](https://github.com/mvschwarz/openrig/pull/2449), [#2475](https://github.com/mvschwarz/openrig/pull/2475), [#2451](https://github.com/mvschwarz/openrig/pull/2451), [#2549](https://github.com/mvschwarz/openrig/pull/2549), [#2557](https://github.com/mvschwarz/openrig/pull/2557), [#2471](https://github.com/mvschwarz/openrig/pull/2471), [#2488](https://github.com/mvschwarz/openrig/pull/2488), [#2491](https://github.com/mvschwarz/openrig/pull/2491), [#2551](https://github.com/mvschwarz/openrig/pull/2551), [#2560](https://github.com/mvschwarz/openrig/pull/2560))
- **The CLI:**
  - unknown `--state`, `--kind` and `--priority` values warn and still run;
  - `rig workspace validate` prints a readable refusal, and `rig seat set-runtime`
    says what to do for a seat with no pane;
  - a cut `rig queue show` body says how to get the rest;
  - `rig queue update --closure-required-at` moves a claimed row's deadline;
  - `rig seat set-typing-guard` applies from an ordinary terminal, recorded as
    unattributed;
  - `rig scope` tells shipped, superseded and closed slices apart, flags a slice
    name two missions share, and skips fenced examples;
  - `rig context add <url>` installs into a new nested name;
  - a retained stuck-sweep recovery names its current reason, and a refused
    context-pressure setting says what it compared.
  ([#2357](https://github.com/mvschwarz/openrig/pull/2357), [#2365](https://github.com/mvschwarz/openrig/pull/2365), [#2358](https://github.com/mvschwarz/openrig/pull/2358), [#2367](https://github.com/mvschwarz/openrig/pull/2367), [#2383](https://github.com/mvschwarz/openrig/pull/2383), [#2422](https://github.com/mvschwarz/openrig/pull/2422), [#2460](https://github.com/mvschwarz/openrig/pull/2460), [#2351](https://github.com/mvschwarz/openrig/pull/2351), [#2434](https://github.com/mvschwarz/openrig/pull/2434), [#2492](https://github.com/mvschwarz/openrig/pull/2492), [#2395](https://github.com/mvschwarz/openrig/pull/2395), [#2546](https://github.com/mvschwarz/openrig/pull/2546), [#2552](https://github.com/mvschwarz/openrig/pull/2552), [#2553](https://github.com/mvschwarz/openrig/pull/2553))
- **Launch options:** `specs.builtins_visible: false` leaves built-in specs out
  of the inventory (`rig specs ls --include-builtins` still lists them).
  `plugin_channels` passes a Claude member's own plugin channels to
  `--channels`; beside `claude_mcp: none` it warns that no channel could
  register, and the member still launches. We haven't run it with a real channel
  plugin. ([#2379](https://github.com/mvschwarz/openrig/pull/2379), [#2439](https://github.com/mvschwarz/openrig/pull/2439))
- **The TUI and web UI:**
  - body text reads on a light terminal, and the selected row shows in
    16-colour mode;
  - JUST FINISHED and RECENTLY FINISHED show what closed last, in the configured
    time zone, even on a busy fleet;
  - a fresh seat opened in tiles is sized to its tile, and grid fillers open your
    login shell;
  - in the web UI, the Topology filter no longer hangs, and the kernel card and
    maintenance notice display correctly.
  ([#2499](https://github.com/mvschwarz/openrig/pull/2499), [#2506](https://github.com/mvschwarz/openrig/pull/2506), [#2392](https://github.com/mvschwarz/openrig/pull/2392), [#2393](https://github.com/mvschwarz/openrig/pull/2393), [#2459](https://github.com/mvschwarz/openrig/pull/2459), [#2464](https://github.com/mvschwarz/openrig/pull/2464), [#2465](https://github.com/mvschwarz/openrig/pull/2465), [#2411](https://github.com/mvschwarz/openrig/pull/2411), [#2413](https://github.com/mvschwarz/openrig/pull/2413), [#2412](https://github.com/mvschwarz/openrig/pull/2412))
- **Also:**
  - transcript search scans a long line once instead of once per chunk, with the
    same results;
  - a Slack transport error has the bot token removed (see Known limits);
  - the hook-review check recognises a kernel Codex pane that runs under a shell;
  - the reference docs cover a Slack private-channel route, missed-message
    recovery, checked stops and slice status words, the spec scan, bundle hashes
    and the Pi selector path.
  ([#2397](https://github.com/mvschwarz/openrig/pull/2397), [#2503](https://github.com/mvschwarz/openrig/pull/2503), [#2416](https://github.com/mvschwarz/openrig/pull/2416), [#2494](https://github.com/mvschwarz/openrig/pull/2494), [#2401](https://github.com/mvschwarz/openrig/pull/2401), [#2489](https://github.com/mvschwarz/openrig/pull/2489), [#2462](https://github.com/mvschwarz/openrig/pull/2462), [#2543](https://github.com/mvschwarz/openrig/pull/2543), [#2477](https://github.com/mvschwarz/openrig/pull/2477), [#2369](https://github.com/mvschwarz/openrig/pull/2369), [#2403](https://github.com/mvschwarz/openrig/pull/2403))

### Behaviour that changed

- **Stream intake is on by default** (above). `off` keeps 0.7.8's behaviour.
- **Fresh Pi seats, and fresh Codex seats on 0.164.0 or later, get OpenRig's
  guidance outside the repository `AGENTS.md`:** Pi in its own agent folder
  (unless that file or folder is a link), Codex as launch developer
  instructions. Codex still uses the repository file for a resume, fork,
  restore or handover successor, an older or unknown version, or a config layer
  that sets `developer_instructions` or can't be read. If only your shell
  startup sets `CODEX_HOME`, OpenRig reads `~/.codex`, so a
  `developer_instructions` in your home is replaced for that session; declare
  the same absolute path as `CODEX_HOME` in the member's or rig's `env:` to have
  it checked.
- **`rig down`** removes OpenRig's own additions from a working folder once no
  live seat uses them.
- **After upgrading, the Slack connector edits asks that ended earlier** to show
  they were handled, at Slack's edit rate: about an hour for 450 asks.
  `rig slack status` shows pending edits.
- **A later answer to a settled ask** gets 409 `qitem_already_terminal` and
  records nothing.
- **`rig send --verify`** reports unconfirmed and exits 1, not delivered, when it
  can't see what its Enter did.
- **`rig export` with no `-o`** writes `rig-export.yaml` beside an existing
  `rig.yaml` instead of replacing it. ([#2356](https://github.com/mvschwarz/openrig/pull/2356))
- **`rig workspace validate`** exits 1 for malformed optional frontmatter.
  ([#2396](https://github.com/mvschwarz/openrig/pull/2396))
- **An active rig name that matches more than one rig** makes `rig env down`,
  `status` and `logs` list the matching rig IDs and stop, and
  `rig doctor --spec` report conformance as unknown, instead of using the first
  match. ([#2548](https://github.com/mvschwarz/openrig/pull/2548), [#2550](https://github.com/mvschwarz/openrig/pull/2550))
- **New default kernels** start in `<workspace.root>/kernel`. Existing kernels
  stay where they are; `docs/reference/agent-startup-guide.md` describes the
  optional move.

### Known limits

- **OpenShell:** the worker doesn't work in 0.7.9 (see
  [The OpenShell worker](#the-openshell-worker-in-079)). 0.7.8's requirements,
  cost note and cleanup limits still apply, including "Never grant the guest
  access to the daemon's main API port (normally 7433)." A same-generation
  reconciled launch opens no viewer, so run `rig environment connect` yourself;
  non-text startup actions aren't supported on environment seats.
- **Grant-service assistants aren't woken:** "an item stays queued until its
  receiver claims it."
- **Open updates for a person** read a 1,001-row window, so a page can come back
  short, marked `truncated`.
- **Slack:** a private channel needs the documented route, which we don't test,
  and direct messages aren't supported. The channel and people reads, and a
  click on a re-parked ask, haven't been run against a live Slack workspace in
  our release testing. Redaction of the bot token from a transport error can
  still leave a malformed token fragment shorter than six characters, so review
  an error before sharing it. ([#2503](https://github.com/mvschwarz/openrig/pull/2503))
- **SSH host status** reads `unknown` behind a ProxyJump or ProxyCommand; that
  isn't proof the connection is broken. ([#2488](https://github.com/mvschwarz/openrig/pull/2488))
- **Shared asks:** "a click's option written before its answer row … can stand
  beside or inside the closer's answer without the first clicker's authorship."
- **Existing seats** pick up Codex launch instructions and the single skill load
  at their next fresh launch. A `CLAUDE.md` or `AGENTS.md` that already grew
  isn't trimmed.
- **Permit records** last as long as stream retention keeps them. A permit a
  runner makes on its own, when it can't reach OpenRig, is in its pane only. For
  an ask opened before 0.7.9, a record may omit the option's kind. ([#2361](https://github.com/mvschwarz/openrig/pull/2361))
- **Draft-aware delivery to Claude:** on 0.7.8 with Claude Code 2.1.319,
  deliveries to idle Claude agents, queue wakes included, were reported held at
  an empty prompt when a narrow pane showed
  `✔ Update installed · Restart to update` on its own line. 0.7.9 still doesn't
  recognize that bare banner, though it recognizes `/rc` and the full versioned
  banner. A message the draft-aware delivery path holds isn't replayed
  automatically by that path.
  ([#2605](https://github.com/mvschwarz/openrig/issues/2605))
- **After a managed compaction, the restore request can stay held.** OpenRig
  delivers each post-compaction step only when it can read the seat's input box
  as empty. When it can't, it holds the restore request and keeps retrying on
  its polls, so the seat can sit idle at an empty prompt with its restore not
  yet requested. `rig compact <seat> --state` and `rig seat status` show the
  restore as owed, and from the second failed attempt the seat's owner gets a
  queue item naming it. To restore by hand, send the seat a restore request
  naming its newest restore map, its restore marker and its packet, then settle
  the owed attempt with `rig compact <seat> --cancel`; a poll can still race
  that step. Reported on 0.7.8, and 0.7.9 behaves the same way. ([#2575](https://github.com/mvschwarz/openrig/issues/2575))
- **Seats handed over before 0.7.9** keep their adopted origin until a later
  launched handover or managed launch records a new session, so until then
  `rig seat stop`, `restart` and `clean` refuse them as before. ([#2440](https://github.com/mvschwarz/openrig/pull/2440))
- **`rig broadcast`:** an uncertain recipient's outbox receipt now reads
  `indeterminate`, but the broadcast's own output for that recipient still says
  FAILED. Check that seat with `rig capture` before resending. ([#2507](https://github.com/mvschwarz/openrig/pull/2507))
- **Codex hooks after an upgrade:** Codex sessions kept running across the
  upgrade show "Hook failed — plugin contents changed; hook approval required"
  until relaunched. In our upgrade test from 0.7.8, one seat restarted with
  OpenRig's managed restart showed no review afterwards.
- **Codex seats can still report `rig: command not found`** when `rig` isn't on
  the login shell's PATH: with Node outside it, or when npm can't install
  globally and OpenRig is installed inside the project instead. Preflight now
  warns at launch. In our testing the agents recovered by calling `rig` by its
  full path; the getting-started guide describes a `~/.profile` fix, which we
  didn't run.
- **What we ran end to end under the runner contract:** this release's dsh
  example runner, natively, with dsh 0.2.1-rc.2 on DeepSeek's
  `deepseek/deepseek-v4-flash` through dsh's pi-ai OpenRouter chat-completions
  profile, against 0.7.8 Core: two useful queue tasks, queued and multiline
  input, a quiet tool interval of about 26 seconds that still read working,
  allow-once and reject-once with their file effects, cancel, a return to the
  same conversation with recall, and shutdown. The permission answers came from
  an automated test operator, and the run's preset added `resume: true`, which
  the shipped preset doesn't declare. dsh's own DeepSeek Messages route through
  OpenRouter failed with HTTP 400, and the cause isn't established. Not run: a
  missing-conversation refusal, cross-host restore, OpenShell, and other
  adapters, models or providers. 0.7.8's release tests had already run its dsh
  example end to end, so the 0.7.8 CHANGELOG's "No harness has run end to end
  under the contract yet" was out of date.
- **Fixed or changed from 0.7.8's limits:** the dsh example's `env:` names, the
  conformance check's false failures, a person's typed words, the README's
  operator address, a rebuild behind a symlink, the rebuild receipt, a click on
  a re-parked ask, and recording a permit made when no one can be asked: a
  person's answer is recorded on the ask, and a default permit as the stream
  item above.
- **The other 0.7.8 limits, and the 0.7.7 and 0.7.6 limits, below still apply.**

### Credits

Thanks to @porterchild, @Mohsintl, @Nikhi00718, @oodadoudou, @AdityaxDeore,
@w4rc0n, @genius8267, @Aschenbath, @DeryFerd, @mohitdixit02, @Vaishnavi220506,
@Nikhila-Dhevi-R, @natefaerber, @dajiaohuang, @Aummadour, @KM199 and @Totopo27
for merged contributions, and to @todie and @seanmcn, whose fork work is carried
in [#2439](https://github.com/mvschwarz/openrig/pull/2439) and [#2400](https://github.com/mvschwarz/openrig/pull/2400). Thanks to @ziadeh, @billbenetti, @eisenbergjerry,
@ch-davidriott, @puniserv, @oneandonlydean, @sabnanikl-dev, @gifflen,
@pvl-agent, @EZotoff, @adam-nectar, @bpamiri, @tgrundtvig, @aanestesia,
@AdamWhitehurst and @eisenrigbot for reports carried into this release. Thanks
also to @z4cc, @hitianqi, @jimallen, @m3ac-AllbrittenJ and @lkraider for reports
and field feedback.

## [0.7.8]

Published 2026-11-05 as `@openrig/cli@0.7.8`, built from the commit tagged
`v0.7.8` (`12df562c`).

OpenRig 0.7.8 lets a person answer a runner seat's permission requests, with a
conformance check and an example runner to build against. It includes 0.7.7's
fixes plus repairs across seats, tmux, Slack and the TUI. It also includes a
reference for running a Claude worker in an NVIDIA OpenShell sandbox, but that
worker isn't usable in this release: see [the OpenShell reference](#the-openshell-reference-isnt-usable-in-078).

### Before you upgrade

- **Restart the daemon after installing:**
  ```bash
  npm install -g @openrig/cli@0.7.8
  rig daemon stop && rig daemon start
  ```
  Four migrations (142 to 145) store a Claude seat's MCP opt-out, seat activity
  grants, OpenShell environment bindings and the person chosen to answer a
  seat's permission requests.
  ([#2177](https://github.com/mvschwarz/openrig/pull/2177), [#2295](https://github.com/mvschwarz/openrig/pull/2295), [#2296](https://github.com/mvschwarz/openrig/pull/2296), [#2301](https://github.com/mvschwarz/openrig/pull/2301))
- **The bundled openrig-core plugin advances from 0.1.23 to 0.1.24.** One line
  of its seat-continuity skill changed. Managed refresh preserves replaced files
  under `$OPENRIG_HOME/backups/managed-refresh/<id>/`; reapply local edits you
  still need from that copy. ([#2287](https://github.com/mvschwarz/openrig/pull/2287))

### Permissions for runner seats

- **A runner seat's permission requests now reach a person, and the default is
  permit.** The runner contract's first version refused every request. Section 7
  of `docs/reference/harness-runner-contract.md` now covers who is asked:
  - **With a default person,** "They get an ordinary ask in the Feed and on
    Slack. No setup is needed."
  - **To choose someone else,** run
    `rig seat set-permissions-to <seat> --to <person> --reason "…"`. `--clear`
    returns to the default.
  - **When no one can be asked,** the request is "Permitted at once, with the
    agent's own allow option."
  - **Refusal is opt-in,** with `--deny`.

  "A person's no is never a grant." An unanswered request "stays pending and
  visible" until the agent's turn ends: "It's never timed out into a grant."
  ([#2301](https://github.com/mvschwarz/openrig/pull/2301))
- **A runner conformance check:**
  `node docs/reference/runner-conformance/check-runner.mjs --runner '<runner command with {agent}>' --name <harness>`.
  It covers the answered path, and needs Node and tmux but no daemon, model,
  credentials or network.
  ([#2303](https://github.com/mvschwarz/openrig/pull/2303), [#2306](https://github.com/mvschwarz/openrig/pull/2306))
- **An example runner for DeepSeek Harness (`dsh`),** with its preset, is under
  `docs/reference/community-harness-examples/dsh/`. OpenRig doesn't install it.
  ([#2305](https://github.com/mvschwarz/openrig/pull/2305))
- **A seat activity grant** lets a runner outside the host's hook setup report
  activity for one seat and launch, without the install-wide hook token. ([#2295](https://github.com/mvschwarz/openrig/pull/2295))

### The OpenShell reference isn't usable in 0.7.8

0.7.8 includes `rig environment` (`setup`, `create`, `attach`) and a reference
for binding a seat to an NVIDIA OpenShell sandbox (`daemon/assets/openshell/README.md`).
**In our release testing the worker never became usable:** after the sandbox was
created and the native process started, `rig environment connect` failed when its
check timed out after 5 seconds, so no team work ran. Don't rely on this path in
0.7.8.
([#2296](https://github.com/mvschwarz/openrig/pull/2296), [#2300](https://github.com/mvschwarz/openrig/pull/2300), [#2378](https://github.com/mvschwarz/openrig/pull/2378))

### Seats, delivery and the TUI

- **Seats:**
  - an isolated tmux server per OpenRig home
    (`rig config set terminal.tmux_server isolated`);
  - `claude_mcp: none` for a Claude member;
  - resuming with a new token file;
  - first starts on `rig launch --seats`;
  - an accurate account record and kept effort after `rig provider switch`;
  - skill copies, activity hooks and startup declarations kept across
    `rig down`, resumes and exports;
  - clearer stops for handover's `fork:<seat>`, a missing conversation,
    `claude` not found, Codex restart refusals and failed unpins.
  ([#1260](https://github.com/mvschwarz/openrig/pull/1260), [#2177](https://github.com/mvschwarz/openrig/pull/2177), [#2269](https://github.com/mvschwarz/openrig/pull/2269), [#2342](https://github.com/mvschwarz/openrig/pull/2342), [#2344](https://github.com/mvschwarz/openrig/pull/2344), [#2337](https://github.com/mvschwarz/openrig/pull/2337), [#2338](https://github.com/mvschwarz/openrig/pull/2338), [#2190](https://github.com/mvschwarz/openrig/pull/2190), [#2297](https://github.com/mvschwarz/openrig/pull/2297), [#2287](https://github.com/mvschwarz/openrig/pull/2287), [#2255](https://github.com/mvschwarz/openrig/pull/2255), [#2282](https://github.com/mvschwarz/openrig/pull/2282), [#2330](https://github.com/mvschwarz/openrig/pull/2330), [#2332](https://github.com/mvschwarz/openrig/pull/2332))
- **tmux:**
  - with `OPENRIG_TMUX_CONTROL=1`, no crash on tmux 3.3a to 3.7c when the
    control client ends while another leaves;
  - a submit key that a read-only client blocks is pasted instead.
  ([#2317](https://github.com/mvschwarz/openrig/pull/2317), [#2325](https://github.com/mvschwarz/openrig/pull/2325), [#2345](https://github.com/mvschwarz/openrig/pull/2345))
- **Wakes:**
  - `OPENRIG_WAKE_SUSPEND` matches destinations with a colon;
  - prompt escalations stay deliverable without a reachable person;
  - reminders stop at a full quota;
  - `human@kernel` raises no false finding;
  - OpenRig's own Codex hooks are trusted when no choice is recorded;
  - refusals name their fix.
  ([#2353](https://github.com/mvschwarz/openrig/pull/2353), [#2343](https://github.com/mvschwarz/openrig/pull/2343), [#2281](https://github.com/mvschwarz/openrig/pull/2281), [#2286](https://github.com/mvschwarz/openrig/pull/2286), [#2294](https://github.com/mvschwarz/openrig/pull/2294), [#2290](https://github.com/mvschwarz/openrig/pull/2290), [#2284](https://github.com/mvschwarz/openrig/pull/2284), [#2280](https://github.com/mvschwarz/openrig/pull/2280), [#2273](https://github.com/mvschwarz/openrig/pull/2273), [#2202](https://github.com/mvschwarz/openrig/pull/2202))
- **Slack and usage:**
  - typed replies to parked decisions are recorded as answers;
  - row bodies render Markdown;
  - resolved decisions stop showing as live asks;
  - OpenRouter charge retries aren't delayed.
  ([#2293](https://github.com/mvschwarz/openrig/pull/2293), [#2299](https://github.com/mvschwarz/openrig/pull/2299), [#2316](https://github.com/mvschwarz/openrig/pull/2316), [#2349](https://github.com/mvschwarz/openrig/pull/2349), [#2314](https://github.com/mvschwarz/openrig/pull/2314))
- **Hosts and setup:**
  - `rig host edit` and `rig host remove`;
  - a warning when another OS user's daemon holds the port;
  - `rig daemon status` shows a pending start.
  ([#2310](https://github.com/mvschwarz/openrig/pull/2310), [#2346](https://github.com/mvschwarz/openrig/pull/2346), [#2302](https://github.com/mvschwarz/openrig/pull/2302), [#2348](https://github.com/mvschwarz/openrig/pull/2348))
- **The TUI and views:**
  - agent pages show health and recent work;
  - pod, spec and instance-table views read correctly;
  - `rig terminal open mission:<id> --follow --provider herdr` follows a
    mission.
  ([#2263](https://github.com/mvschwarz/openrig/pull/2263), [#2264](https://github.com/mvschwarz/openrig/pull/2264), [#2265](https://github.com/mvschwarz/openrig/pull/2265), [#2266](https://github.com/mvschwarz/openrig/pull/2266), [#2327](https://github.com/mvschwarz/openrig/pull/2327), [#2260](https://github.com/mvschwarz/openrig/pull/2260), [#2289](https://github.com/mvschwarz/openrig/pull/2289))
- **Also:**
  - MCP text is cut between whole characters;
  - an ACP cancel survives a failed note;
  - long transcript lines read faster;
  - there are Pi and kernel dashboard recovery guides.
  ([#2268](https://github.com/mvschwarz/openrig/pull/2268), [#2262](https://github.com/mvschwarz/openrig/pull/2262), [#2274](https://github.com/mvschwarz/openrig/pull/2274), [#2186](https://github.com/mvschwarz/openrig/pull/2186), [#2275](https://github.com/mvschwarz/openrig/pull/2275))

### Behaviour that changed

- **A runner following section 7 gets answers or permits, not refusals.**
  `--deny` keeps a seat refusing.
- **On tmux older than 3.7c,** `OPENRIG_TMUX_CONTROL=1` uses spawned clients
  instead of a control client.

### Known limits

- ~~**No harness has run end to end under the contract yet.** The dsh example and
  the conformance check were checked against stand-ins.~~ *Corrected after
  release:* 0.7.8's release testing ran a real dsh 0.2.1-rc.2 through the
  shipped dsh example runner for a person's allow-once and reject-once, and
  through an outside runner, dsh-seat 0.3.0, for launch, queue work, multiline
  input, activity, cancel and exact resume. The conformance check itself runs
  against a stand-in agent.
- **The answer owner is a registered person.** "A colleague's answer is
  followed on this host. If the ask is handed to another host, the request
  waits, shown as needs input, until the agent's turn ends."
- **`allow_always` from a permit:** with no one to ask, "If the agent offers
  only `allow_always`, the harness then remembers a permission nobody chose."
- **"Permits and answers aren't recorded beyond the runner's pane and the ask
  itself."**
- **Coming as follow-ups:** recording a permit made when no one can be asked,
  and passing a person's typed words that aren't a plain yes or no to the agent.
- **The dsh example keeps one hold per seat:** "if dsh asks twice in one turn,
  settling one ask releases the hold while the other may still wait on a
  person."
- **The worker isn't usable** (above). The reference also requires NVIDIA
  OpenShell 0.1.6, a Linux image, and an API-backed provider using
  `ANTHROPIC_API_KEY`; subscription or OAuth credentials aren't supported.
  "Provider registration and image construction can incur costs." The worker's
  activity reads unknown, from pane sampling, never idle.
- **The OpenShell README example uses `operator@kernel`;** the actual kernel
  operator is `operator-agent@kernel`.
- **"Never grant the guest access to the daemon's main API port (normally
  7433)."** The guest-only listener is what confines a guest's reach. Its grant
  only authorizes requests for its own seat and launch.
- **The 0.7.7 and 0.7.6 limits below still apply.**

### Credits

Thanks to @Aschenbath, @dajiaohuang, @Vaishnavi220506, @Nikhila-Dhevi-R,
@Nikhi00718, @oodadoudou, @DeryFerd, @ch-davidriott, @vanducng, @Ethereal49,
@AdityaxDeore and @Mydudeclaps for merged contributions. Thanks to @salbang,
@ziadeh, @davey64, @bpamiri and @oneandonlydean for reports carried into this
release, and to @bpamiri for dsh-seat, whose fake agent the conformance check's
stand-in follows.

## [0.7.7]

Published 2026-11-02 as `@openrig/cli@0.7.7`, built from the commit tagged
`v0.7.7` (`f3d8bac4`). 0.7.7 is a separate reliability patch for 0.7.6. Its three
fixes are also in 0.7.8.

OpenRig 0.7.7 is 0.7.6 with three reliability fixes for managed Claude seats: an
idle prompt under Claude's "Update installed" line is recognized again, managed
compaction no longer types into a message you haven't sent, and a Claude seat
launched through a wrapper script can be rebuilt again.

### Before you upgrade

- **Restart the daemon after installing** so the fixes take effect:
  ```bash
  npm install -g @openrig/cli@0.7.7
  rig daemon stop && rig daemon start
  ```
  There are no database migrations. The bundled openrig-core plugin stays at
  0.1.23 with unchanged files.

### Fixed

- **A Claude seat under the "Update installed" line reads idle again.** After
  Claude installs an update, it prints "✔ Update installed · /restart to apply"
  (or "Restart to apply") below its mode bar. OpenRig didn't recognize that line,
  so a seat at an empty prompt read unknown instead of idle, and managed
  compaction waited. Both spellings are now recognized; lines that only look
  similar still read unknown. ([#2311](https://github.com/mvschwarz/openrig/pull/2311))
- **Managed compaction no longer types into a draft.** With the optional typing
  guard off (the default), compaction's preparation prompt could be pasted onto
  a message someone had typed but not sent. Now the preparation prompt,
  `/compact` and the restore prompts check the input box first: typed or
  unreadable input holds the step with a reason. A held restore prompt goes ahead
  on its own once the box is empty; a manual `rig compact` says why it stopped,
  to be retried once the box is empty. An empty box or Claude's own suggestion
  goes ahead.
  ([#2347](https://github.com/mvschwarz/openrig/pull/2347))
- **A Claude seat launched through a wrapper script can be rebuilt again.** On
  0.7.6, `rig seat handover --source rebuild` on a seat whose `claude` is a `#!`
  script that starts the real Claude without `exec` stopped after 30 seconds with
  "Waiting to confirm the new Claude process in this pane", though the new Claude
  was running. The readiness check now also accepts the script's own direct child
  when it names this launch's conversation; every other check is unchanged.
  ([#2341](https://github.com/mvschwarz/openrig/issues/2341), [#2354](https://github.com/mvschwarz/openrig/pull/2354))
- **A failed handover no longer moves the seat's resume target** to the new,
  unprimed conversation while the seat keeps its previous occupant.
  ([#2354](https://github.com/mvschwarz/openrig/pull/2354))

### Known limits

- **Other reasons managed compaction can wait are unchanged.**
- **The draft check reads the input box just before pasting.** Typing that starts
  in the same moment can still be appended to.
- **A Claude seat whose current occupant generation was never registered,** such as
  an adopted Claude carrying another generation, or a managed launch whose tenure
  record failed to write, keeps its first conversation token, but later hooks don't
  move it.
- **The 0.7.6 known limits below still apply.**

### Thanks

- @oneandonlydean for the report and the evidence in #2341.

## [0.7.6]

OpenRig 0.7.6 lets one terminal workspace follow the current owners of a slice's
open work through handoffs and completions. It also keeps more seat settings
through expansion and restore, reports retained dead panes honestly, and repairs
queue and Slack delivery paths.

### Before you upgrade

- **Restart the daemon after installing** so the new code and database updates
  take effect:
  ```bash
  npm install -g @openrig/cli@0.7.6
  rig daemon stop && rig daemon start
  ```
  Two migrations add the selected account-home path to nodes and the runner
  declaration to sessions. Both have prefix 141; their distinct full filenames
  identify them. ([#2143](https://github.com/mvschwarz/openrig/pull/2143), [#2239](https://github.com/mvschwarz/openrig/pull/2239))
- **The bundled openrig-core plugin advances from 0.1.22 to 0.1.23.** Claude's
  activity hook clears permission marks after a tool batch. Managed refresh
  preserves replaced files under `$OPENRIG_HOME/backups/managed-refresh/<id>/`;
  reapply local edits you still need from that copy. ([#2209](https://github.com/mvschwarz/openrig/pull/2209))

### Follow the work in a slice

- **Open `rig terminal open slice:<name-or-id> --follow --provider herdr`.**
  Membership comes from pending, in-progress and blocked queue rows tagged with
  that exact slice. Owners appear once with all their obligations listed;
  unavailable owners and tile overflow stay named.
  Handoffs retain the association unless their tags are replaced. New slice
  views default to four automatic tiles; `--max-tiles` changes that. Known empty
  slices stay following; incomplete reads retain the previous viewers. Pins,
  drafts, unknown input and focus retain departed viewers, and closing a viewer
  never stops its agent. Slice following targets the Linux Herdr 0.9.5 /
  protocol 22 path. Mission following is not included.
  ([#2259](https://github.com/mvschwarz/openrig/pull/2259))
- **Named Herdr sessions use their configured endpoint throughout viewer and
  follow operations.** The TUI's terminal action opens the agent, pod or rig
  currently in view. ([#2205](https://github.com/mvschwarz/openrig/pull/2205), [#2232](https://github.com/mvschwarz/openrig/pull/2232))
- **Client-visible HTTP change:** `/api/terminal/viewer/ensure` now returns 400
  for `view_required` and `unknown_provider`, where it returned 200 with an
  error body. Clients should continue reading the body code. Missing slice
  identities return 404; ambiguous or unavailable identities return 409.
  ([#2259](https://github.com/mvschwarz/openrig/pull/2259))

- **When a slice's folder name repeats across missions, tag its work with the
  slice's unique ID** (`rig queue create --slice <id>`) or add
  `--mission <mission>`. A row tagged only with the shared name cannot be placed,
  so the view reads incomplete until it is.
  ([#2261](https://github.com/mvschwarz/openrig/pull/2261))

- **A join refused before a pane split can join on a later refresh.** Hold
  notices keep the seat and phase. The first notice keeps the original reason;
  later notices can show a generic reason, while the original failure remains
  in the journal. A created viewer whose attach has not yet run can continue
  without replacing its pane.
  ([#2271](https://github.com/mvschwarz/openrig/pull/2271))

### Seats, accounts and harnesses

- **Expansion keeps the member settings accepted by `rig up`,** including env,
  effort and startup settings. Restores retain the model saved with
  `rig seat set-model`. ([#2250](https://github.com/mvschwarz/openrig/pull/2250), [#2227](https://github.com/mvschwarz/openrig/pull/2227), [#2228](https://github.com/mvschwarz/openrig/pull/2228))
- **Move a running Codex or Claude Code seat to an existing account home** with
  `rig provider switch --seat <seat> --to-account <name> --account-home <dir>`;
  preview with `--dry-run`. This starts a fresh conversation with a handover,
  retaining the seat's address and work. `--clear-account-home` returns to the
  configured defaults. ([#2143](https://github.com/mvschwarz/openrig/pull/2143))
- **Claude subscription/API-key switching has a same-conversation path:**
  `rig provider switch --seat <seat> --to-account api --api-key-file <abs>`;
  return with `--to-account plan --token-file <abs>`. In-flight work is
  interrupted. The API-key path remains unqualified; verify the resulting
  account and conversation. A new Claude member can instead name a prepared
  subscription token in its spec with `claude_token: {label: name, file: /abs/token}`.
  ([#2191](https://github.com/mvschwarz/openrig/pull/2191), [#2246](https://github.com/mvschwarz/openrig/pull/2246))
- **Relaunch retains the selected seat and its observed executable.** Codex
  identity reads preserve OS argument boundaries, and in-place restart can
  recognize a verified Node launcher named `MainThread`. This does not establish
  that the reported #2200 restart refusal is fixed. ([#2196](https://github.com/mvschwarz/openrig/pull/2196), [#2212](https://github.com/mvschwarz/openrig/pull/2212), [#2247](https://github.com/mvschwarz/openrig/pull/2247))
- **Managed seats inherit the daemon's SSH agent socket** for git over SSH;
  check the daemon's agent with `ssh-add -l`. ([#2222](https://github.com/mvschwarz/openrig/pull/2222))
- **Community presets can report turns and accept a declared model.**
  `runner: true` with `launch_result: true` records runner activity per launch.
  `passes_model: true` passes the requested model as `OPENRIG_MODEL`; it does not
  observe the effective model. The Cursor and Hermes examples leave this off
  pending native qualification. These are opt-in preset fields, not a completed
  integration with every harness. ([#2239](https://github.com/mvschwarz/openrig/pull/2239), [#2243](https://github.com/mvschwarz/openrig/pull/2243))

- **Draft integration author contracts** describe harness, runner and platform
  duties, distinguishing implemented interfaces from proposals. Start at
  [the author-contract entry point](docs/reference/author-contracts.md).
  ([#2272](https://github.com/mvschwarz/openrig/pull/2272))

### Delivery and Slack

- **Original queue wakes retry after a selection prompt clears.** Retries identify
  OpenRig as the sender, workflow entry keeps its caller, and prompt-blocked
  alerts remain routable when the original sender is on another host.
  ([#2235](https://github.com/mvschwarz/openrig/pull/2235), [#2229](https://github.com/mvschwarz/openrig/pull/2229), [#2237](https://github.com/mvschwarz/openrig/pull/2237))
- **Work sent to a terminal-only seat gets a recovery finding for a person.**
  Cross-host `rig queue create --verify` reads the destination's receipt;
  unreadable receipts remain unconfirmed without replaying the create.
  ([#2192](https://github.com/mvschwarz/openrig/pull/2192), [#2193](https://github.com/mvschwarz/openrig/pull/2193))
- **Slack button answers resume decisions parked on the person asked.** Replies
  Slack places outside a deleted thread are recorded at their actual location,
  so the next reply reaches the right conversation. ([#2245](https://github.com/mvschwarz/openrig/pull/2245), [#2240](https://github.com/mvschwarz/openrig/pull/2240))
- **Use `rig slack setup --reactions off` to stop acknowledgement emoji waking
  agents.** The default remains `route`, and regenerating the app manifest
  preserves the choice. Alert selection filters eligible notifications without
  dropping older eligible asks behind an arbitrary row cap. ([#2241](https://github.com/mvschwarz/openrig/pull/2241), [#2183](https://github.com/mvschwarz/openrig/pull/2183))

### Status, inventory and help

- **A readiness deadline no longer ends a still-starting daemon.** The CLI
  returns a nonzero pending result naming the child PID, launch endpoint and
  log. It leaves the child running and retains the startup reservation, without
  declaring readiness or allowing a duplicate start. Follow that pending
  guidance before recovery. ([#2267](https://github.com/mvschwarz/openrig/pull/2267))
- **A verified exited process in a retained pane reads `pane_exited`,** instead
  of running and ready. Inventory avoids discarded graph loads, scopes startup
  history to the requested rig's nodes, and reuses node identity for activity
  reads. These changes make no universal latency claim. ([#2248](https://github.com/mvschwarz/openrig/pull/2248), [#2225](https://github.com/mvschwarz/openrig/pull/2225),
  [#2226](https://github.com/mvschwarz/openrig/pull/2226), [#2236](https://github.com/mvschwarz/openrig/pull/2236))
- **Completed mission labels reflect accepted proof**, without making proof
  readiness complete a mission. Snapshot ages use UTC correctly; emoji stay
  whole when TUI health, config and rig-table cells are shortened. ([#2249](https://github.com/mvschwarz/openrig/pull/2249),
  [#2251](https://github.com/mvschwarz/openrig/pull/2251), [#2252](https://github.com/mvschwarz/openrig/pull/2252), [#2253](https://github.com/mvschwarz/openrig/pull/2253))
- **Smaller command fixes:** chatroom tmux rig names stay literal; a trailing
  slash in `OPENRIG_URL` still identifies the same daemon; a trailing slash in
  the missions root no longer hides a slice's mission. `rig host doctor` names
  the entry replies actually reach. ([#2218](https://github.com/mvschwarz/openrig/pull/2218), [#2220](https://github.com/mvschwarz/openrig/pull/2220), [#2221](https://github.com/mvschwarz/openrig/pull/2221), [#2214](https://github.com/mvschwarz/openrig/pull/2214))
- **Help and contributor checks:** edge help explains deferred escalation
  targets; section addressing ignores HTML comments; the guide covers shared
  kernel-dashboard recovery. Install pins, help links and earlier release text
  are corrected. Scenario fixtures honor send verification, execute tmux
  directly, and reject unknown step verbs at schema load. ([#2204](https://github.com/mvschwarz/openrig/pull/2204), [#2211](https://github.com/mvschwarz/openrig/pull/2211),
  [#2213](https://github.com/mvschwarz/openrig/pull/2213), [#2238](https://github.com/mvschwarz/openrig/pull/2238), [#2244](https://github.com/mvschwarz/openrig/pull/2244), [#2254](https://github.com/mvschwarz/openrig/pull/2254), [#2256](https://github.com/mvschwarz/openrig/pull/2256), [#2257](https://github.com/mvschwarz/openrig/pull/2257), [#2215](https://github.com/mvschwarz/openrig/pull/2215), [#2216](https://github.com/mvschwarz/openrig/pull/2216),
  [#2217](https://github.com/mvschwarz/openrig/pull/2217))

### Known limits

- **The Codex hook-refresh refusal in [#2200](https://github.com/mvschwarz/openrig/issues/2200)
  remains unresolved.** If `rig seat restart <seat> --keep-conversation` refuses,
  nothing is stopped: leave the seat running and report the refusal with CLI
  and daemon versions. A refused restart has not refreshed the hooks.
- **A viewer whose attach already ran and then exited back to a shell is not
  restarted automatically.** The whole slice view can hold until that tile is
  resolved. No tested workaround is offered for that case.
- **Following protects uncertain input by retaining tiles.** A larger workspace
  or explicit `--max-tiles` can help with overflow. Protected Codex delivery can
  still retain messages it cannot confirm before paste; retained is not
  delivered. Disabling its typing guard removes protection and is not recovery.
- **Internet-facing hosted members remain experimental, unsupported, off by
  default and at your own risk.** Slice following does not require them.

### Credits

Thanks to @seanmcn, @DeryFerd, @Aschenbath, @Vaishnavi220506, @bradvin,
@jay23606, @rudycelekli and @Nikhi00718 for merged contributions, and to
@akushonkamen, @jcmurrayii, @KM199 and @pdurlej for contributed changes, reports
and reproductions carried into this release.

## [0.7.5]

OpenRig 0.7.5 adds `rig terminal open qitem:<id> --follow`: keep one terminal
workspace as a task's current owners join and leave. Joining viewers do not
request focus; departures remove viewers, not the agents or conversations.
Follow mode is scoped to Linux Herdr 0.9.5 / protocol 22. The exercised journey
used shell stand-ins; real-agent follow qualification and active render cost
are not established by that result. Changes since 0.7.4:

### Before you upgrade

- **Restart the daemon after installing** to run the new code and database
  update. Migration 126 adds deferred `escalates_to` target addresses to the
  edges table, preserving existing edges. Previously inert escalation edges
  now affect recovery for seats without a delegation parent.
  ```bash
  npm install -g @openrig/cli@0.7.5
  rig daemon stop && rig daemon start
  ```
- **The bundled openrig-core plugin goes from 0.1.21 to 0.1.22.** Its
  `queue-handoff` skill teaches agents to park waits on CI or a long job with
  a continuation and wake. As before, managed refresh preserves replaced
  files under `$OPENRIG_HOME/backups/managed-refresh/<id>/`; reapply any local
  edits you still need from that copy. No setting is added or removed.
- **A Codex hook-refresh refusal remains unresolved.** The earlier remedy
  `rig seat restart <seat> --keep-conversation --reason "refresh hooks"`
  (preview with `--plan`) was reported to refuse one Codex seat upgraded from
  0.6.x. Its cause is unknown: the inspected 0.7.4 check already accepts the
  reported process tree. [#2200](https://github.com/mvschwarz/openrig/issues/2200)
  is not fixed in 0.7.5; this is not an established refusal of all staged-script
  launches. A refused restart does not complete the hook refresh. If it
  refuses, nothing is stopped: leave the seat running and report the refusal
  with CLI and daemon versions. If Codex asks for hook review, review the
  hooks you intend to enable.

### Follow one task in one workspace

- **Follow the current owners of a queue item:**
  `rig terminal open qitem:<id> --follow --provider herdr`. The view derives
  membership from the task's open rows and explicitly linked successors.
  Joining seats get verified viewer tiles in the same workspace. A complete
  empty task drains removable tiles and keeps the workspace; after retained
  tiles are gone, following stops. Run `--follow` again to resume it.
  ([#2199](https://github.com/mvschwarz/openrig/pull/2199))
- **Keep control of the view:** `--pin`, `--unpin`, `--suppress`,
  `--unsuppress`, `--suppression-ms` and `--max-tiles` adjust presentation.
  `--no-follow` leaves the layout in place. The default is eight tiles,
  four seconds of departure grace and twelve more seconds for a focused
  leaver. Pins can exceed the cap; input-retained leavers do not consume a
  joining seat's slot. See [terminal sessions](docs/reference/terminal-sessions.md).
  ([#2199](https://github.com/mvschwarz/openrig/pull/2199))
- **Uncertain input keeps its tile.** Typed drafts and unreadable composers
  retain departed viewers, including Pi, terminal and community harness
  seats whose input cannot be confirmed. Unpinning does not override that.
  There is one delayed input recheck, then queue/session events or an explicit
  follow command can reconsider it. Failed or incomplete reads retain the
  previous view with an explanation. Activity hooks do not trigger renders.
  ([#2199](https://github.com/mvschwarz/openrig/pull/2199))
- **Protected Codex delivery no longer strands a message it can't submit.** On a
  Codex seat whose typing guard is draft-aware or openrig-urgent, a message
  whose complete text can't be confirmed visible before paste is retained, not
  sent, instead of being pasted where it can't be submitted. The default (guard
  off) is unchanged. Use a larger pane or a shorter message; turning the typing
  guard off turns draft protection off and is not a recovery. Pastes over 1,000
  code points are retained. Wrapped lines use a conservative bound, so most
  wrapped wakes in common four-tile views can be retained even when they fit
  natively; approximate standard-envelope examples are one-paragraph bodies over
  about 115 characters at 80×22, 192 at 80×24, or 526 at 120×30 (examples, not
  limits). A later resize is not atomic, and layouts with Codex's image-enabled
  ambient pet are unqualified.
  ([#2242](https://github.com/mvschwarz/openrig/pull/2242))
- **Codex 0.164's two-row composer footer is recognized.** A departed Codex
  agent's empty composer no longer reads as unconfirmed input that keeps its
  tile. Delivery's draft-aware and openrig-urgent typing guards use the same
  reader, so an empty Codex 0.164 composer there can now receive typed
  delivery. ([#2206](https://github.com/mvschwarz/openrig/pull/2206))
- **Clients can ensure a missing viewer without relaying out existing panes**
  through `POST /api/terminal/viewer/ensure`. It rechecks task membership and
  existing viewer identity before creating or reusing a tile. Preview names
  `not-provisioned`, `verified` or `unconfirmed`; membership gives no input
  authority. This path has the same Linux Herdr 0.9.5 / protocol 22 scope.
  ([#2133](https://github.com/mvschwarz/openrig/pull/2133))
- **An unconfirmed pane no longer counts as opened.** CLI and TUI output name
  it as degraded with `pane_unconfirmed`, distinguish it from a skipped seat,
  and omit its restart-command report. An all-unconfirmed open exits nonzero.
  Inspect before retrying; this is not proof that nothing opened.
  ([#2173](https://github.com/mvschwarz/openrig/pull/2173))

### Fixes by what you see

- **Slow successful sends have time to answer.** Local and HTTP `rig send`
  wait 60 seconds, plus an explicit idle wait, instead of five seconds locally
  or thirty over HTTP. A timeout still means unconfirmed. The advice now says
  that a busy recipient may hold input off-screen: missing pane text does not
  prove non-delivery, so reconcile before another send or duplicate queue item.
  No automatic resend is added. This does not diagnose the daemon's latency.
  ([#2198](https://github.com/mvschwarz/openrig/pull/2198))
- **A wake that was unroutable before its seat had a pane is retried once the
  binding exists,** through the row's existing wake intent. The outbox does
  not send that same intent again after it is settled as delivered.
  ([#2170](https://github.com/mvschwarz/openrig/pull/2170))
- **A parentless seat's recovery can follow its declared `escalates_to`
  address,** including another rig on the same daemon. A delegation parent
  still takes precedence. Unavailable or ambiguous targets use the explained
  fallback; an already-open recovery keeps its recorded owner. This is one
  escalation hop, not cross-host routing.
  ([#1772](https://github.com/mvschwarz/openrig/pull/1772))
- **A stuck finding needs evidence to close.** Delivery, pickup or explicit
  custody can resolve it; a changed reporting threshold, an unreadable
  registry or a failed wake becoming unconfirmed cannot silently clear it.
  ([#2153](https://github.com/mvschwarz/openrig/pull/2153))
- **Fresh Claude handovers wait for the current launch.** Retained scrollback
  or an echoed shell command cannot make a new process look ready. The context
  packet waits for the matching process and Claude's complete drawn input frame.
  ([#2159](https://github.com/mvschwarz/openrig/pull/2159))
- **Runtime send refusals return HTTP 409 rather than 500.** A stale recorded
  Claude pane names `rig reconcile-session <seat>` as the repair; nothing is
  typed on that refusal. ([#2157](https://github.com/mvschwarz/openrig/pull/2157))
- **`rig down` keeps a rig down after a rolled-back start.** It records the
  explicit stop without rewriting the superseded session's history. The
  `rig start --last` help now explains which rigs return and how an explicit
  stop keeps them out; the kernel is not selected by `--last`.
  ([#2166](https://github.com/mvschwarz/openrig/pull/2166))
- **Status and configuration describe the selected rig.** `rig ps` reports
  `periodicSnapshotActive` only for rigs the scheduler actually snapshots
  ([#2168](https://github.com/mvschwarz/openrig/pull/2168)); the web Overview
  reads the rig's current exported configuration instead of a same-named
  library template ([#2188](https://github.com/mvschwarz/openrig/pull/2188)).
- **Host labels and next steps are clearer.** The TUI shows the configured
  local host name while retaining its stable identity
  ([#2162](https://github.com/mvschwarz/openrig/pull/2162)). `rig host add` and
  `pair` explain how to opt an HTTP host into remote Feed attention; registration
  leaves that setting unchanged ([#2179](https://github.com/mvschwarz/openrig/pull/2179)).
- **Small CLI corrections:** `attach --self` reads tmux's rewritten separators
  ([#2178](https://github.com/mvschwarz/openrig/pull/2178)); transcript and
  capture line counts use their normalized values on local and remote paths
  ([#2164](https://github.com/mvschwarz/openrig/pull/2164)); stdio MCP warns on
  out-of-range daemon ports while continuing to serve, without substituting a
  port ([#2160](https://github.com/mvschwarz/openrig/pull/2160)).
- **Notification adapters release unread HTTP response bodies,** without
  changing their send result or waiting for cleanup. No performance improvement
  is claimed here. ([#2172](https://github.com/mvschwarz/openrig/pull/2172))
- **Scope audits agree on slice folders numbered 100 and above.** The guide
  also explains that moving a slice reopens its proof judgments; a clean
  structural audit is not a proof judgment.
  ([#2194](https://github.com/mvschwarz/openrig/pull/2194))

### Presets, hosted members and guides

- **The `pi-tui` example runs Pi's own terminal UI as a community harness.**
  It gives each seat its own Pi agent folder and passes startup input to Pi.
  One Pi 1.4.0 / OpenRig 0.7.4 run showed a parked wake returning to the same
  session and an unattended handoff to a second seat. It did not prove Pi
  chooses that coordination by itself. Resume is not declared. Use it
  unattended: a wake can submit a person's half-typed draft, and unrecognized
  dialogs can receive the send. Busy-turn wakes and other Pi versions remain
  unqualified. ([#2182](https://github.com/mvschwarz/openrig/pull/2182),
  [#2184](https://github.com/mvschwarz/openrig/pull/2184))
- **Interactive Pi setup is explicit:** copy the coordination skills and use
  `delivery_hint: send_text` for a startup file that must reach a preset's
  first input. A plain terminal seat does not receive queue wakes. Setting its
  typing guard to `off` can type notices into a shell; keep the default for a
  seat that can return to one. These are documented limits, not new guards.
  ([#2174](https://github.com/mvschwarz/openrig/pull/2174),
  [#2180](https://github.com/mvschwarz/openrig/pull/2180),
  [#2181](https://github.com/mvschwarz/openrig/pull/2181),
  [#2185](https://github.com/mvschwarz/openrig/pull/2185))
- **Hosted-member guidance names its real reach.** A member without a wake
  trigger checks work when its owner next starts a session; a listed tool is
  not a grant, and completed work closes with `no-follow-on`. Hosted members
  exposed over the internet remain **experimental, unsupported, off by default
  and at your own risk**. The guide explains narrow grants and token revocation;
  this terminal-follow release requires no internet exposure.
  ([#2187](https://github.com/mvschwarz/openrig/pull/2187),
  [#2189](https://github.com/mvschwarz/openrig/pull/2189))
- **Publishing a team bundle:** add and declare a README after `rig export`,
  then run `rig bundle check` at the revision being submitted
  ([#2176](https://github.com/mvschwarz/openrig/pull/2176)). Queue guidance
  teaches parking long waits with a continuation and wake
  ([#2167](https://github.com/mvschwarz/openrig/pull/2167)).
- **Contributor maintenance:** the test guide corrects installed-scenario
  counts and cases ([#2165](https://github.com/mvschwarz/openrig/pull/2165));
  the compaction receipt fixture shares one clock, with no product change
  ([#2169](https://github.com/mvschwarz/openrig/pull/2169)). Published release
  notes, the capability map and roadmap records were carried forward
  ([#2161](https://github.com/mvschwarz/openrig/pull/2161),
  [#2175](https://github.com/mvschwarz/openrig/pull/2175),
  [#2197](https://github.com/mvschwarz/openrig/pull/2197)).

### Limits carried forward

- **Follow mode is Linux Herdr 0.9.5 / protocol 22 only.** Other platforms,
  providers and selector kinds retain one-shot open. Its exercised journey
  used shell stand-ins, not native agents. Active render cost is unmeasured.
  The first workspace on an empty provider may gain focus, and a viewer can
  resize the agent's terminal; `ignore-size` is not resize isolation.
- **Unreadable composers retain departed tiles.** This includes input the
  inspector cannot read on Pi, terminal or community harness seats; unpinning
  alone does not establish that closing is safe.
- **Escalation across rigs is same-daemon only.** Upgrade followed by snapshot
  restore of deferred escalation targets has not been qualified.
- **A webhook 2xx is acceptance of the ring, not pickup.** A hosted member's
  activity remains unknown between calls. Principals record attribution, not
  authentication. See [hosted members](docs/reference/hosted-members.md).
- **Reviewed-history resume remains a client operation through startup review,**
  not a CLI command. Kernel restore evidence lasts one daemon process.
- **OpenClaw interrupted local turns are not recovered; Hermes has no declared
  resume or measured idle gateway exit.** `rig down` stops a community harness's pane; survival of independently spawned
  children remains untested. Inspect actual processes before relying on their exit.
- **The reported Codex restart refusal in #2200 remains unresolved,** as do
  the other 0.7.4 limits unless a change above names them fixed: Codex permission qualification
  only on 0.164.0, earlier removed hook approvals, SSH tiles after a Herdr
  restart, unqualified native cmux, Slack-only shared channels and the existing
  browser-sizing and old Slack-thread limits. Isolated account-home switching
  is not included.

### Credits

Thanks to @icey-zzz (#1772), @Aschenbath (#2153, #2159, #2162, #2169, #2179),
@DeryFerd (#2164, #2165), @Nikhi00718 (#2172) and @dajiaohuang (#2188).
Thanks also to @rudycelekli for the contribution from #1416 completed in #2160;
to @AdamWhitehurst (#1544, #2049), @kevinhsykes (#2151), @aanestesia (#605),
@todie (#1419) and @tgrundtvig (#21), whose reports led to fixes here; and to
the other people whose reports and reviews led to these fixes.

## [0.7.4]

OpenRig 0.7.4 lets an assistant you already use work as a member of your team.
An assistant connected over MCP can be listed on its rig's team as a hosted
member, learns from the connection how to take, finish and hand on work, can
ask a person while keeping the item, and can be rung by a webhook when work
lands for it; when nothing can wake it, its person is told instead.
`rig mcp serve --http` can check each remote caller's key with an external
grant service, offer OAuth discovery, record whose grant acted, and serve MCP
clients on protocol revision 2026-07-28 beside 2025's. You can list the
conversations a seat could resume, and a client can resume the one a person
reviewed. Daemon start now brings back only a kernel that this start found
down. It is built from the commit tagged `v0.7.4`. The changes since 0.7.3:

### Before you upgrade

- **Restart the daemon after installing.** One database update applies on its
  first start (migration 140). It adds a column, empty on earlier rows, that
  records which grant's caller acted, to queue transitions and their archive,
  inbox and outbox entries, and stream items.
  ```bash
  npm install -g @openrig/cli@0.7.4
  rig daemon stop && rig daemon start
  ```
- **The bundled openrig-core plugin goes from 0.1.20 to 0.1.21.** The
  `queue-handoff` skill gains writing guidance, and the Claude hooks add
  `StopFailure`, which reports a stop caused by a rate limit. As before,
  startup first copies each file it replaces under
  `$OPENRIG_HOME/backups/managed-refresh/<id>/`; if you edited one, reapply
  your change from the copy. A Claude seat gets the new hook at its next
  launch, resume, restore or handover. Codex sees its openrig-core plugin as
  changed: if a Codex seat stops at "Hooks need review", review the hooks in
  Codex.
- **Going back to 0.7.3** leaves migration 140's column in place, unread.

### What's new and fixed

**Assistants as team members**

- **A rig's team shows the members that live outside a terminal.** A roster
  entry can mark a member as hosted (`"hosted": true`), such as an assistant
  connected over MCP. `rig_team` lists a rig's hosted members with their
  declared capabilities and caveat, no pane, and activity `unknown`: OpenRig
  doesn't observe a hosted member between its calls, so it never reads idle.
  A roster that can't be read gives a note, never "no members". `rig roster
  show` and `find` say the member is hosted.
  ([#2095](https://github.com/mvschwarz/openrig/pull/2095))
- **The connection teaches the assistant how to work.** The MCP server's
  instructions say that its inbox is the items addressed to its seat, that a
  wake only points at the inbox, and to claim an item, do it, then close it
  with the answer or hand it on. When an item needs a person's approval first,
  it keeps the item and asks: it blocks the item on that person with the
  question as the summary, and the answer returns the item in progress. A
  hosted member can call `rig_whoami` to learn the seat it acts as.
  ([#2095](https://github.com/mvschwarz/openrig/pull/2095),
  [#2127](https://github.com/mvschwarz/openrig/pull/2127))
- **When work waits for a member nothing can wake, the person is told.** The
  stuck sweep used to address its finding to that same member. Now it goes to
  the person, on Steering and the TUI's Feed, and to Slack under the default
  subscription, saying to ask the member to check or to fix the address.
  ([#2110](https://github.com/mvschwarz/openrig/pull/2110))
- **A hosted member can be rung when work lands for it.** Its roster entry
  declares a webhook trigger: `wake.webhook` with `url_ref`,
  `authorization_ref` and optionally `secrets_env_file`. These are secret
  names, read from the daemon's environment or a 0600 env file; values never
  go in rosters or rows. OpenRig POSTs a pointer to the row (the event
  `work-waiting`, the row id, destination, summary and sender, never the row's
  body), waits up to 10 seconds and doesn't follow redirects. A 2xx is
  recorded as the ring being accepted, not as the member waking. If the member
  doesn't claim the work by the stuck sweep's unclaimed age, its person is
  told. ([#2115](https://github.com/mvschwarz/openrig/pull/2115))
- **The team sees when a hosted member last showed up.** `rig_team` shows when
  each hosted member last called the team's MCP server, and its latest ring
  and how that went; `rig roster show` and `find` show the last call. With no
  evidence it says unknown, never idle, and a claim on a row is still the only
  pickup. ([#2121](https://github.com/mvschwarz/openrig/pull/2121))

**Remote MCP callers and grants**

- **`rig mcp serve --http --grant-service <url>`** checks each request's key
  with an external grant service instead of the local token file, on every
  request, with nothing cached. `--grant-service-header-file <path>` sends one
  `Name: value` header with each lookup.
  ([#2096](https://github.com/mvschwarz/openrig/pull/2096),
  [#2141](https://github.com/mvschwarz/openrig/pull/2141))
- **OAuth discovery:** `--oauth-resource <url>` with `--oauth-issuer <url>`
  publishes OAuth protected-resource metadata (RFC 9728), so an MCP client
  that signs in with OAuth can find out how to authenticate, and a request
  with no credential or a bad one gets a standard challenge. The key and its
  grant still decide what the caller may do.
  ([#2135](https://github.com/mvschwarz/openrig/pull/2135))
- **Whose grant acted is recorded.** The rows a granted caller's actions write
  record the caller's principal (`principal:v1`): its source, its grant name
  or id and, for a grant service, the grant's version. It's attribution, not
  authentication, and never a credential.
  ([#2098](https://github.com/mvschwarz/openrig/pull/2098),
  [#2141](https://github.com/mvschwarz/openrig/pull/2141))
- **A caller's seat that was created but never launched** (for example with
  `rig import --materialize-only`) is served, instead of every request being
  refused with `seat_unavailable`.
  ([#2125](https://github.com/mvschwarz/openrig/pull/2125))
- **A caller granted through a grant service** hands its tasks to the team it
  was granted, never to its own caller seat or another caller's
  ([#2132](https://github.com/mvschwarz/openrig/pull/2132)), and can't attach
  tags that claim OpenRig's own Slack provenance or a workflow's internal
  sign-off, so a person asked about its task sees its whole text
  ([#2126](https://github.com/mvschwarz/openrig/pull/2126)).

**MCP protocol 2026-07-28**

- `rig mcp serve`, over stdio or `--http`, serves clients on MCP protocol
  revision 2026-07-28, which has no `initialize` handshake, sends its version
  on every request and may open with `server/discover`. They reach the same
  tools and the same work loop. Clients that open with 2025's `initialize`
  keep working unchanged, on the same endpoint and process.
  ([#2112](https://github.com/mvschwarz/openrig/pull/2112))

**Resuming the conversation you chose**

- **`rig seat history --rig <id> --node-id <id>`** lists the recorded Claude and Codex
  conversations this exact node could resume, read-only and without native
  tokens (`--json`; `--snapshot-id` with `--history-session-id` checks one
  reference it returned). The rig ID is `rigId` in `rig ps --nodes --json`, and the
  node ID is `identity.nodeId` in `rig whoami --session <seat> --json`. ([#2100](https://github.com/mvschwarz/openrig/pull/2100))
- **A client can resume the history a person reviewed** for an exact node,
  through the daemon's startup review. Applying it rechecks the choice and the
  settings through the existing restore path, and refuses, rather than
  substituting another conversation or starting fresh, if the history changed
  or became unavailable. A running or unverified terminal is left alone. With
  0.7.3's saved seat settings by node id
  ([#2051](https://github.com/mvschwarz/openrig/pull/2051)), this completes
  the three stages agreed in
  [#1837](https://github.com/mvschwarz/openrig/issues/1837).
  ([#2109](https://github.com/mvschwarz/openrig/pull/2109))

**Task views**

- `rig terminal open` and the daemon's terminal preview accept `qitem:<id>`: the current local
  owners of that task, meaning its pending, in-progress and blocked rows
  through explicitly linked successors, without closed predecessors or past
  senders. Stopped, missing, external and unresolved owners are named, and
  incomplete lineage is reported rather than cut short. It's a read-only
  membership view: it doesn't follow the task as it moves, and an explicit
  open still has the provider's usual workspace effects. Preview and open
  responses now carry `viewDescriptor` (`kind`, `name`).
  ([#2131](https://github.com/mvschwarz/openrig/pull/2131))

**The kernel at daemon start**

- **Startup brings back a kernel only when this start found it down,** which
  is what a reboot leaves. A kernel that was already down before this start
  stays down, with its old conversations. `rig start` and `rig daemon start
  --wait-for-kernel` say why and how to bring it back (`rig up kernel
  --existing`); `--wait-for-kernel` no longer prints a timeout and an
  authentication hint for a kernel skipped on purpose, and still exits 1.
  ([#2146](https://github.com/mvschwarz/openrig/pull/2146),
  [#2152](https://github.com/mvschwarz/openrig/pull/2152),
  [#2156](https://github.com/mvschwarz/openrig/pull/2156))

**Seats and runtimes**

- **A Claude seat stopped by a rate limit is recognised** from Claude's
  `StopFailure` hook, even when its status line shows no usage window, and
  pending handoffs use the existing wake ladder and retry timer. A delayed
  older Claude hook no longer replaces the current state in send readiness,
  attention, review telemetry or the wake scheduler.
  ([#1908](https://github.com/mvschwarz/openrig/pull/1908),
  [#2113](https://github.com/mvschwarz/openrig/pull/2113))
- **`rig handover --source fresh` on Claude** reports the restore packet
  delivered only when Claude's composer shows it submitted. If it's still
  staged after one retried Enter, the handover fails with
  `context_delivery_failed`.
  ([#1863](https://github.com/mvschwarz/openrig/pull/1863))
- **A periodic snapshot between separate named-agent launches** keeps a down
  agent's resume source, including its restore policy and community harness
  selection, without claiming it was running.
  ([#2123](https://github.com/mvschwarz/openrig/pull/2123), fixes
  [#1822](https://github.com/mvschwarz/openrig/issues/1822))
- **A resumed Pi seat** no longer prints `Entry not found` after `READY` on
  every restart: a saved history cursor Pi doesn't hold is recovered.
  ([#2122](https://github.com/mvschwarz/openrig/pull/2122))

**People, parks and reviews**

- **A park on a registered person's own address** (`<id>@external`) resolves
  only from a Slack reply written after its question was posted
  ([#2106](https://github.com/mvschwarz/openrig/pull/2106)), keeps its
  `--summary` and `--evidence-ref`
  ([#2107](https://github.com/mvschwarz/openrig/pull/2107)), and shows in
  NEEDS YOU in the slice, mission and rig reviews, with asks to that address,
  instead of the person being listed as an agent holding work
  ([#2108](https://github.com/mvschwarz/openrig/pull/2108)).
- **The reviews' agents band** counts only open rows as held, and a seat with
  work in progress reads as working even when it also has an older blocked
  row. ([#2136](https://github.com/mvschwarz/openrig/pull/2136), fixes
  [#2129](https://github.com/mvschwarz/openrig/issues/2129))

**TUI and CLI**

- `rig` or `rig tui` started in a terminal that reports 0 rows or columns
  waits and draws on the next resize, instead of crashing on its first frame.
  ([#2099](https://github.com/mvschwarz/openrig/pull/2099))
- The TUI lists a host's rigs by name, in `rig ps`'s order.
  ([#2134](https://github.com/mvschwarz/openrig/pull/2134), fixes
  [#2130](https://github.com/mvschwarz/openrig/issues/2130))
- Opening a seat whose runtime doesn't report effort no longer shows a failed
  read in the TUI header. ([#2102](https://github.com/mvschwarz/openrig/pull/2102))
- `rig whoami`, `rig down`, `rig ask` and `rig health` in a tmux pane without
  `OPENRIG_SESSION_NAME` no longer print tmux's `invalid option` errors.
  ([#2103](https://github.com/mvschwarz/openrig/pull/2103))

**Also:** an artifact whose frontmatter header isn't closed no longer wakes an
artifact-pool worker as ready
([#2016](https://github.com/mvschwarz/openrig/pull/2016)); with Pi cost
reporting on, a seat that now runs Claude or Codex shows its current cost, and
a charge lookup retried during a re-post finishes
([#2120](https://github.com/mvschwarz/openrig/pull/2120)); the
`queue-handoff` skill says to write a handoff that can be acted on after one
read, as guidance and not a filter
([#2154](https://github.com/mvschwarz/openrig/pull/2154),
[#2155](https://github.com/mvschwarz/openrig/pull/2155)); the harness preset
guide says to check that a harness answers on its own first
([#2116](https://github.com/mvschwarz/openrig/pull/2116)); seat environments
are exercised on Linux in CI
([#2101](https://github.com/mvschwarz/openrig/pull/2101)); and portability and
test fixes ([#2147](https://github.com/mvschwarz/openrig/pull/2147),
[#2148](https://github.com/mvschwarz/openrig/pull/2148),
[#2149](https://github.com/mvschwarz/openrig/pull/2149)).

### Behaviour that changed

- A kernel that was already down before daemon start is no longer restored on
  that start; see "The kernel at daemon start".
- `rig daemon start --wait-for-kernel` for a kernel skipped on purpose prints
  the reason and the way back instead of a timeout header and an
  authentication fix. It still exits 1.
- Work waiting for a member nothing can wake is reported to its person, not
  to that member.
- A caller granted through a grant service can't address its own or another
  caller seat, or set OpenRig's Slack provenance or a workflow's internal
  sign-off tags.
- A park on a registered person's address resolves only from a reply written
  after its question.

### Known issues

- **A webhook ring proves only that the endpoint accepted it.** Whether the
  member woke and took the work is its claim on the row. An ordinary chat app
  can't receive unsolicited events, so a hosted assistant without a
  webhook-capable runner sees work only when it checks.
  ([#2115](https://github.com/mvschwarz/openrig/pull/2115))
- **A recorded principal is attribution, not authentication.** The daemon
  records what the MCP adapter tells it about the caller it checked.
  ([#2098](https://github.com/mvschwarz/openrig/pull/2098))
- **The task view (`qitem:<id>`) is membership only.** It doesn't follow a
  task as it moves, keep a reusable viewer, or change who may type into a
  seat. ([#2131](https://github.com/mvschwarz/openrig/pull/2131))
- **Resuming a reviewed history has no CLI yet.** `rig seat history` lists
  and checks; applying a choice is through the daemon's startup review, for
  clients. Choices are limited to this node's eligible Claude and Codex
  histories in the current compatible snapshot.
  ([#2100](https://github.com/mvschwarz/openrig/pull/2100),
  [#2109](https://github.com/mvschwarz/openrig/pull/2109))
- **The kernel's restore evidence lasts one daemon process.** If the first
  daemon after a reboot exits before the kernel's restore starts a seat, the
  next start finds it already down and leaves it down, saying so. Bring it
  back with `rig up kernel --existing`. (0.7.3's issue of a long-gone kernel
  returning on daemon start is fixed by
  [#2146](https://github.com/mvschwarz/openrig/pull/2146).)
- **OpenClaw's interrupted local turns are still not recovered.** The seat
  shows as needing attention, and a send submits a new turn: inspect the pane
  with `rig capture` first. For an unattended seat, use the Gateway preset.
  ([#2092](https://github.com/mvschwarz/openrig/pull/2092))
- **Whether processes a community harness starts outside its pane survive is
  still not exercised**, and `rig down` stops only the pane.
  ([#2088](https://github.com/mvschwarz/openrig/pull/2088),
  [#2077](https://github.com/mvschwarz/openrig/pull/2077))
- **Hermes:** as in 0.7.3, the example preset doesn't declare `resume`, and
  whether a seat's Hermes gateway exits once idle is unknown, although
  `docs/reference/community-harness-presets.md` says it exits. Check with `ps`
  before relying on it.
- **A Codex seat's own permission settings** were enforced natively in 0.7.3's
  test with Codex 0.164.0; other Codex versions weren't tested.
  ([#2048](https://github.com/mvschwarz/openrig/pull/2048))
- **Upgrading doesn't restore Codex hook approvals that an earlier OpenRig
  removed.** If Codex asks for hook review, approve the hooks you mean to
  enable. ([#2035](https://github.com/mvschwarz/openrig/pull/2035))
- **After the last managed session ends, an empty tmux server may stay
  running.** That alone doesn't mean an agent is still running.
- **Slack threads from before 0.7.3** keep 0.7.3's limits: a reply on an ask
  parked before the fix can still reach the person asked, and a message
  received before 0.7.3 can still show OpenRig's routing footer, policy text
  and attachment paths when an agent asks a person about it.
  ([#2119](https://github.com/mvschwarz/openrig/pull/2119),
  [#2124](https://github.com/mvschwarz/openrig/pull/2124))
- **Shared channels are Slack only**, and the primary user's authority in the
  TUI is attribution, not authentication.
  ([#1992](https://github.com/mvschwarz/openrig/pull/1992),
  [#2006](https://github.com/mvschwarz/openrig/pull/2006))
- **The cmux path wasn't tried in a real cmux**, and a remote host's rigs are
  read over HTTP only. ([#2080](https://github.com/mvschwarz/openrig/pull/2080),
  [#2052](https://github.com/mvschwarz/openrig/pull/2052))
- **Window sizing:** a browser that closes while the daemon is down leaves the
  window at the browser's size until the next web-terminal visit, and a
  `--readable` capture isn't atomic with a person's own edits.
  ([#2065](https://github.com/mvschwarz/openrig/pull/2065),
  [#2075](https://github.com/mvschwarz/openrig/pull/2075))
- **The runtime-switch handover change** hasn't been shown to cure the
  unsent-handover case that prompted it.
  ([#2054](https://github.com/mvschwarz/openrig/pull/2054))
- The community harness field keeps its name (`communityHarness`) and its
  original database update; renaming them would break a return to 0.7.2.
- Not in this release: verified task viewers
  ([#2133](https://github.com/mvschwarz/openrig/pull/2133)), switching a seat
  to an isolated account home
  ([#2138](https://github.com/mvschwarz/openrig/issues/2138),
  [#2143](https://github.com/mvschwarz/openrig/pull/2143)), source evidence for
  resolving stuck findings
  ([#2153](https://github.com/mvschwarz/openrig/pull/2153)), the stale-pane
  repair message ([#2157](https://github.com/mvschwarz/openrig/pull/2157)),
  current launch evidence for fresh handovers
  ([#2159](https://github.com/mvschwarz/openrig/pull/2159)), and a warning for
  out-of-range MCP daemon ports
  ([#2160](https://github.com/mvschwarz/openrig/pull/2160)). Hermes resume and
  measured idle exit, and OpenClaw interrupted-turn recovery, aren't in this
  release either. The limits listed for 0.7.3 still apply unless a change
  above names them fixed.

### Credits

Thank you to everyone whose work is in this release: @Aschenbath (#1908,
#2101, #2113), @Nikhi00718 (#1863, #2016, #2106, #2107, #2108), @bradvin
(#2100, #2109), @dajiaohuang (#2123) and @seanmcn (#2147, #2148, #2149). And
thank you to @pr0xc3nt4ur1 (#1822), @duncanleung (#2130), @ziadeh (#2129),
@alperta (#99), @smota (discussion #2117) and @oSquashBlossomo, whose reports
and reviews led to fixes here.

## [0.7.3]

OpenRig 0.7.3 lets a team work with several people. You can register more than
one person and choose a default, add a Slack shared channel whose members reach
the team with each message labelled by who sent it, give organizations and
groups a policy the agents can read, and see in the TUI's Feed whose queue you
are looking at. Community harness authors get a written contract and tests, and
an OpenClaw seat whose last local turn was refused now shows as needing
attention. Codex seats can keep their own sandbox and approval settings, and
Codex's own trust and config edits survive OpenRig's next launch. It is built
from the commit tagged `v0.7.3`. The changes since 0.7.2:

### Before you upgrade

- **Restart the daemon after installing.** One database update applies on its
  first start: it adds a column for a Codex seat's own permission settings.
  ```bash
  npm install -g @openrig/cli@0.7.3
  rig daemon stop && rig daemon start
  ```
- **Startup replaces OpenRig's own plugin and skill files** (openrig-core goes
  from 0.1.19 to 0.1.20; the `messaging-the-human` skill changed). As in 0.7.2,
  it first copies each file it replaces under
  `$OPENRIG_HOME/backups/managed-refresh/` and logs where, edited or not. If you
  did edit one, reapply your change from the copy. The shared `openrig-herdr`
  skill that seats can load also changed.
- **If you register a second person, choose a default person** with
  `rig gateway default <id>`. With several people registered and no default, the
  last escalation step posts to nobody and the notice digest waits. An install
  with one person is unaffected.
  ([#1992](https://github.com/mvschwarz/openrig/pull/1992))
- **If a seat relied on inheriting the daemon's own environment**
  (`ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL` or `CLAUDE_CODE_USE_BEDROCK`, for
  example), declare the variable in the rig's or member's `env:`. The first seat
  on a new tmux server used to get the daemon's whole environment; it now gets
  the same scoped environment as every other seat.
  ([#2047](https://github.com/mvschwarz/openrig/pull/2047))
- **If you might go back to 0.7.2, know what it ignores.** 0.7.2 loads every
  registered person, but not the default person, shared channels,
  organizations, groups or policy kept in
  `$OPENRIG_HOME/gateway/participants.yaml`, and its guard against another
  person's reply is weaker. It keeps a Codex seat's recorded permission settings
  but doesn't read them, so its launches of that seat use the earlier posture,
  which can be broader.
  ([#1992](https://github.com/mvschwarz/openrig/pull/1992),
  [#2048](https://github.com/mvschwarz/openrig/pull/2048))

### What's new and fixed

**Several people, shared channels and a default person**
- More than one person can be registered: `rig gateway human add <id>
  --display-name <name> --binding …` now works for a second and third person.
  Choose the default with `rig gateway default <id>` (or `--default` on
  `human add`; `--clear` removes it). The default, or the only registered
  person, receives the last escalation step, the notice digest, Mission
  Control's my-queue view, workflow fallbacks and pairing approvals. For a workflow's
  human step, `workspace.operator_seat_name` is still read first. Everything new
  lives in `$OPENRIG_HOME/gateway/participants.yaml`, and each person's existing
  file keeps the keys an older daemon reads.
  ([#1992](https://github.com/mvschwarz/openrig/pull/1992))
- **Slack shared channels.** `rig gateway channel add <id> --display-name
  <name> --binding slack:<connectorRef>:<secretsRef>:<channelId>` registers a
  Slack channel as one participant, `<id>@external`. Anyone writing in that
  channel reaches the team, whether or not they are a registered person and
  even when nobody is registered. Each row ends with a block OpenRig adds after
  the message: the channel, its organization and groups, who sent it (a
  registered person, or a Slack user who isn't one) and the policy that applies
  (cut at 6,000 characters; the full text is in `rig gateway participants
  --json`). ([#1992](https://github.com/mvschwarz/openrig/pull/1992),
  [#1998](https://github.com/mvschwarz/openrig/pull/1998))
- A row sent to a shared channel is posted as a notice, and `--reply-to`
  answers in the sender's Slack thread. An ask to a channel is accepted with an
  advisory that nothing there will answer it, and its questions show as a plain
  list. A channel's messages never answer, close or resume an ask, and a channel
  never acts on a row. `rig gateway channel remove <id>` refuses while open rows
  are addressed to it, unless you pass `--force`.
  ([#1998](https://github.com/mvschwarz/openrig/pull/1998),
  [#2068](https://github.com/mvschwarz/openrig/pull/2068))
- **Organizations, groups and readable policy.** `rig gateway org set <id>
  --name <name> [--policy <text> | --policy-file <path>]` and `rig gateway group
  set <id> --organization <id> --name <name> [--policy …]`. Policy on an
  organization, group, person or channel is context for the agents' judgment:
  `rig gateway participants [--organization <id>] [--json]` and `rig gateway
  human show --json` list each line with where it comes from. Nothing enforces
  it. ([#1992](https://github.com/mvschwarz/openrig/pull/1992))
- **Whose queue the Feed shows.** The TUI's `whose <person|all|default>` command
  chooses it, and the Feed's first line says whose queue it is and who acts.
  With a default person, the TUI opens on their Feed. Answering, approving or
  resolving someone else's ask from the TUI records the primary user (the
  default person, or the only one registered) as acting, and the note keeps the
  person who was asked. This is attribution on a trusted network, not a login.
  ([#2006](https://github.com/mvschwarz/openrig/pull/2006))
- A park addressed to a registered person (`<id>@external`) can be resolved.
  ([#2061](https://github.com/mvschwarz/openrig/pull/2061))
- `rig slack post-open-asks` posts the asks that are still open, for example
  after `rig slack enable`, which now points to it when there are some.
  ([#2086](https://github.com/mvschwarz/openrig/pull/2086), suggested by
  @rakoort in [#1679](https://github.com/mvschwarz/openrig/issues/1679))
- The reply hint on a person's message now carries `--reply-to`, so an agent
  following it answers in the person's Slack thread. This was a known issue in
  0.7.2. ([#2055](https://github.com/mvschwarz/openrig/pull/2055))

**Community harnesses**
- `docs/reference/community-harness-presets.md` says what a community harness
  gets from OpenRig and what it doesn't (no turn-cancel verb, no approvals
  reaching OpenRig), how to write one in five steps, and how promotion is
  judged. Tests now cover the coordination and resume contract.
  ([#2078](https://github.com/mvschwarz/openrig/pull/2078),
  [#2088](https://github.com/mvschwarz/openrig/pull/2088))
- **OpenClaw:** when OpenClaw refuses its last local turn ("Session … changed
  while starting work. Retry."), `rig ps`, the seat list and the TUI show the
  seat as needing attention (`OPENCLAW_TURN_NOT_RECOVERED`), and a send to it
  says it submits a new turn. OpenRig doesn't recover the refused turn (see
  Known issues). ([#2092](https://github.com/mvschwarz/openrig/pull/2092))
- `rig down` names the community harness seats whose own processes may keep
  running after their pane stops (`Pane stopped: …`, and `paneOnly` in
  `--json`). ([#2077](https://github.com/mvschwarz/openrig/pull/2077))
- **Hermes:** the example's docs now say a Hermes gateway runs per Hermes home,
  so one per seat with the example launcher. A two-seat run showed separate
  gateways, homes and sockets, and stopping one seat left the other running.
  ([#2097](https://github.com/mvschwarz/openrig/pull/2097))

**Codex seats**
- A Codex seat can keep its own sandbox and approval settings: `rig seat
  set-permissions <seat> --codex-permissions <file>` (`sandbox`, `approval`, and
  for `workspace-write` also `network_access`, `writable_roots`,
  `exclude_tmpdir_env_var` and `exclude_slash_tmp`), or `codex_permissions` in
  the spec. `--codex-profile <name|inherit>` sets an existing seat's Codex
  profile. They're passed as explicit flags on every managed launch, resume,
  restore and handover; seats without either launch as before.
  ([#2048](https://github.com/mvschwarz/openrig/pull/2048))
- A launch finds the trust tables Codex saves with single-quoted keys, instead
  of adding a duplicate that stopped every Codex session on the machine from
  starting. ([#2034](https://github.com/mvschwarz/openrig/pull/2034), reported
  by @borfast in [#2029](https://github.com/mvschwarz/openrig/issues/2029))
- After "Trust all" in Codex, the trust survives OpenRig's next launch, and
  OpenRig no longer adds its hook groups again when Codex has moved them.
  ([#2035](https://github.com/mvschwarz/openrig/pull/2035))
- OpenRig finds its own Codex config tables wherever Codex moved them, keeps a
  table of yours that Codex printed between its markers, and refuses a write
  that would change anything beyond its own tables.
  ([#2046](https://github.com/mvschwarz/openrig/pull/2046))
- A Codex resume command now puts the conversation id right after `resume`, so
  a directory with a space in it can't be read as the id.
  ([#2038](https://github.com/mvschwarz/openrig/pull/2038))
- A verified Codex seat started under a shell or launcher gets its generation
  record; a real conversation mismatch is refused with its own message.
  ([#2084](https://github.com/mvschwarz/openrig/pull/2084) by @Aschenbath,
  diagnosed by @fsafey in [#1799](https://github.com/mvschwarz/openrig/issues/1799);
  [#2094](https://github.com/mvschwarz/openrig/pull/2094))

**Terminals, capture and the TUI**
- `rig capture --readable` (120x40) or `--size <WxH>` reads a small seat at a
  readable size and then gives its window back. `--json` adds `readable`.
  ([#2075](https://github.com/mvschwarz/openrig/pull/2075))
- After someone watches a seat in the web terminal, or follows capture's resize
  hint, the window gets its own size and sizing mode back.
  ([#2065](https://github.com/mvschwarz/openrig/pull/2065))
- A TUI running inside cmux opens terminal views in cmux, and a
  `cmux_unavailable` answer names cmux's automation setting.
  ([#2080](https://github.com/mvschwarz/openrig/pull/2080), reported and traced
  by @R14014 in [#1069](https://github.com/mvschwarz/openrig/issues/1069))
- The TUI keeps a registered remote host in the topology tree on every tab, and
  drilling in lists its rigs.
  ([#2052](https://github.com/mvschwarz/openrig/pull/2052), reported by
  @AdamWhitehurst in [#2049](https://github.com/mvschwarz/openrig/issues/2049))
- `rig setup` and `rig doctor` check that tmux can capture a pane, on a
  throwaway server. No tmux version is refused.
  ([#2081](https://github.com/mvschwarz/openrig/pull/2081), from
  [#980](https://github.com/mvschwarz/openrig/issues/980) by @MichelMabinuola)
- New seats keep tmux's `TERM_PROGRAM` and `TERM_PROGRAM_VERSION`, which Claude
  Code uses for Shift+Enter and image paste in tmux, and the first seat on a new
  tmux server gets the scoped environment too.
  ([#2043](https://github.com/mvschwarz/openrig/pull/2043),
  [#2047](https://github.com/mvschwarz/openrig/pull/2047), reported by
  @AdamWhitehurst in [#2041](https://github.com/mvschwarz/openrig/issues/2041))

**Sending and the queue**
- `rig send --wait-for-idle` longer than 300 seconds no longer fails at 300
  seconds, and `rig skill loadout --apply --wait-for-idle` waits as long as asked.
  ([#2020](https://github.com/mvschwarz/openrig/pull/2020),
  [#2024](https://github.com/mvschwarz/openrig/pull/2024))
- A local `rig send` whose connection drops says delivery is unconfirmed,
  not that the message wasn't sent.
  ([#2060](https://github.com/mvschwarz/openrig/pull/2060))
- Claude's "Resume session" picker reads as waiting for a person, and a send
  there refuses with `target_needs_input` instead of typing into its search box.
  ([#2040](https://github.com/mvschwarz/openrig/pull/2040))
- `rig workflow project` past an unanswered human gate says, in its advisories
  and the transition note, that it doesn't record the person's consent, and the
  `messaging-the-human` skill says a response isn't consent.
  ([#2093](https://github.com/mvschwarz/openrig/pull/2093), refs
  [#1710](https://github.com/mvschwarz/openrig/issues/1710) by @george661)
- The delivery digest says why it sent nothing.
  ([#2063](https://github.com/mvschwarz/openrig/pull/2063) by @Coder8124, part
  of [#800](https://github.com/mvschwarz/openrig/issues/800) by @d3fvxl;
  [#2066](https://github.com/mvschwarz/openrig/pull/2066))
- `rig config set feed.subscriptions.<host>.enabled` accepts a host id with
  dots. ([#2062](https://github.com/mvschwarz/openrig/pull/2062), reported by
  @AdamWhitehurst in [#2057](https://github.com/mvschwarz/openrig/issues/2057))

**Seats, launch, export and workspaces**
- A seat's saved settings (permissions, policy, model, effort) can be targeted
  by the node id a client showed; if that node is gone, a same-named
  replacement isn't chosen in its place. `docs/reference/seat-node-targeting.md`
  describes it. ([#2051](https://github.com/mvschwarz/openrig/pull/2051) by
  @bradvin, the first part of
  [#1837](https://github.com/mvschwarz/openrig/issues/1837))
- A runtime switch's handover to Claude Code waits for Claude's input box, and
  sends Enter again while the handover is still in it.
  ([#2054](https://github.com/mvschwarz/openrig/pull/2054))
- `rig export` keeps each pod's startup files.
  ([#2087](https://github.com/mvschwarz/openrig/pull/2087) by @Aschenbath)
- Applying a pod, launching a member or retrying a first start resolves launch
  profiles off the daemon's request thread.
  ([#2067](https://github.com/mvschwarz/openrig/pull/2067) by @Aschenbath, refs
  [#1653](https://github.com/mvschwarz/openrig/issues/1653) by @VltrnOne)
- `rig scope --workspace <path> mission create` creates the first mission in
  that workspace, and refuses a path that doesn't exist; `slice create` no
  longer falls back to the global missions root.
  ([#1093](https://github.com/mvschwarz/openrig/pull/1093) by @Coder8124,
  reported by @kainne44 in [#70](https://github.com/mvschwarz/openrig/issues/70))
- The execution view skips pickup history it doesn't use for blocked rows, and
  large candidate reads let other daemon requests run in between. No overall
  speed-up is claimed. ([#2042](https://github.com/mvschwarz/openrig/pull/2042),
  [#2039](https://github.com/mvschwarz/openrig/pull/2039))

**Messages and docs**
- A Slack channel-map change says to restart the daemon, not to disable and
  enable Slack, which would mark waiting alerts as already posted.
  ([#2072](https://github.com/mvschwarz/openrig/pull/2072))
- A queue verb run outside a managed seat says to set `OPENRIG_SESSION_NAME`,
  instead of naming a flag it ignores.
  ([#2074](https://github.com/mvschwarz/openrig/pull/2074))
- New or corrected docs: what a seat is set to versus what it runs, and a
  newcomer's reading order
  ([#2079](https://github.com/mvschwarz/openrig/pull/2079)); an exact resume
  delivers no startup actions, and a managed Claude seat keeps its session name
  ([#2085](https://github.com/mvschwarz/openrig/pull/2085)); separate work goes
  in a queue row, and `--wait-for-idle` sends nothing if the wait ends busy
  ([#2089](https://github.com/mvschwarz/openrig/pull/2089)); the A2A walkthrough
  ([#2082](https://github.com/mvschwarz/openrig/pull/2082)); one continuing
  Slack conversation keeps its earlier context, whoever writes
  ([#2083](https://github.com/mvschwarz/openrig/pull/2083)); two cases where
  Herdr reads a waiting seat as idle
  ([#2056](https://github.com/mvschwarz/openrig/pull/2056)); the account and
  permission choices in the CLI reference
  ([#2073](https://github.com/mvschwarz/openrig/pull/2073)); and which scope
  commands refuse a missing `--workspace` tree
  ([#2064](https://github.com/mvschwarz/openrig/pull/2064)).
- For contributors: mocked startup tests no longer wait in real time
  ([#2091](https://github.com/mvschwarz/openrig/pull/2091) by @sn1thy), the
  first-run reference check works with Windows paths
  ([#2050](https://github.com/mvschwarz/openrig/pull/2050) by @DeryFerd), and
  test cleanup waits for private tmux children
  ([#2070](https://github.com/mvschwarz/openrig/pull/2070)).

### Behaviour that changed

- A registered person can't settle an ask that was asked of someone else: it's
  refused with `answer_not_recorded`. Using a terminal no longer overrides a
  different registered person's identity; from the TUI, the primary user can.
  ([#2061](https://github.com/mvschwarz/openrig/pull/2061),
  [#2006](https://github.com/mvschwarz/openrig/pull/2006))
- A shared channel is refused for every action on a row, not only for answers
  and approvals, and an act on a channel's ask is recorded as the person at the
  terminal. ([#2068](https://github.com/mvschwarz/openrig/pull/2068))
- With several people registered and no default, the last escalation step reads
  `undeliverable:no-default-person`, and the notice digest waits until a default
  is chosen. ([#1992](https://github.com/mvschwarz/openrig/pull/1992))
- The first seat on a new tmux server no longer inherits the daemon's whole
  environment. ([#2047](https://github.com/mvschwarz/openrig/pull/2047))
- `rig scope --workspace <path> mission create` refuses a path that doesn't
  exist instead of creating it.
  ([#1093](https://github.com/mvschwarz/openrig/pull/1093))
- A send to a Claude seat at its "Resume session" picker refuses
  (`target_needs_input`), and startup there reports `attention_required` at
  once instead of waiting out its timeout.
  ([#2040](https://github.com/mvschwarz/openrig/pull/2040))
- A Codex resume command reads `codex resume <id> --add-dir …`; older process
  lines are still read. ([#2038](https://github.com/mvschwarz/openrig/pull/2038))
- `rig capture`'s small-pane hint points to `--readable`.
  ([#2075](https://github.com/mvschwarz/openrig/pull/2075))
- In the execution view, a blocked row no longer carries a last-activity time.
  ([#2042](https://github.com/mvschwarz/openrig/pull/2042))

### Known issues

- **OpenClaw's interrupted local turns are not recovered.** OpenRig shows the
  seat as needing attention and a send submits a new turn, but it doesn't
  repair or retry the refused one: inspect the pane with `rig capture` first.
  Recognition covers OpenClaw 2026.10.6's local layout with its complete
  two-rule editor; a cropped, changed or ambiguous layout isn't recognised, and
  any other full-width rule in the captured lines leaves a real refusal reading
  unknown. For an unattended seat, use the Gateway preset
  (`openclaw-gateway.yaml`), within what that preset declares. This was checked
  against a retained OpenClaw screen, not yet against a running OpenClaw.
  ([#2092](https://github.com/mvschwarz/openrig/pull/2092))
- **Whether processes a community harness starts outside its pane survive is
  not exercised** by the contract tests. `rig down` stops only the pane.
  ([#2088](https://github.com/mvschwarz/openrig/pull/2088),
  [#2077](https://github.com/mvschwarz/openrig/pull/2077))
- **Hermes:** the example preset doesn't declare `resume`, because reopening a
  named session (and a missing one) hasn't been checked with a real Hermes. The
  remaining real-Hermes checks weren't run, whether a seat's Hermes gateway
  exits once idle is unknown, and the pane-only stop hasn't been checked again
  on 0.7.3. ([#2077](https://github.com/mvschwarz/openrig/pull/2077),
  [#2097](https://github.com/mvschwarz/openrig/pull/2097))
- **`docs/reference/community-harness-presets.md` says a seat's Hermes gateway
  exits once idle** ("Stopping"). That hasn't been checked: whether it exits is
  unknown. Check with `ps` that a stopped seat's gateway has gone before relying
  on it.
- **Shared channels are Slack only.** A binding must be `slack:…`. If
  `participants.yaml` can't be read, no shared channel is known: no channel
  sender is admitted, and `rig slack post-open-asks` can miss asks to channels.
  ([#1992](https://github.com/mvschwarz/openrig/pull/1992),
  [#1998](https://github.com/mvschwarz/openrig/pull/1998),
  [#2086](https://github.com/mvschwarz/openrig/pull/2086))
- **The primary user's authority is attribution, not authentication.** Only a
  current TUI sends it (a request without a seat identity); an older TUI's
  answer on someone else's ask is refused.
  ([#2006](https://github.com/mvschwarz/openrig/pull/2006))
- **A Codex seat's permission settings were enforced natively in our test with
  Codex 0.164.0,** including after a managed restore and a restart. Other Codex
  versions weren't tested. Going back to an older OpenRig keeps them unread (see
  Before you upgrade). The Codex trust fixes stop new duplicate hook groups but
  don't remove existing ones.
  ([#2048](https://github.com/mvschwarz/openrig/pull/2048),
  [#2035](https://github.com/mvschwarz/openrig/pull/2035))
- **The cmux path wasn't tried in a real cmux**, and a remote host's rigs are
  read over HTTP only: an SSH host stays listed, but drilling in can't read it.
  ([#2080](https://github.com/mvschwarz/openrig/pull/2080),
  [#2052](https://github.com/mvschwarz/openrig/pull/2052))
- **`rig` or `rig tui` started in a terminal that reports 0 rows or columns
  crashes on its first frame** (a detached, headless or just-resizing pane).
  It's present since 0.7.2 and fixed on main by
  [#2099](https://github.com/mvschwarz/openrig/pull/2099) for the next release.
  Start the TUI in a terminal with a size.
- **Window sizing:** a browser that closes while the daemon is down leaves the
  window at the browser's size until the next web-terminal visit, and a
  `--readable` capture isn't atomic with a person's own edits to the window.
  ([#2065](https://github.com/mvschwarz/openrig/pull/2065),
  [#2075](https://github.com/mvschwarz/openrig/pull/2075))
- **The runtime-switch handover change** hasn't been shown to cure the
  unsent-handover case that prompted it.
  ([#2054](https://github.com/mvschwarz/openrig/pull/2054))
- The community harness field keeps its name (`communityHarness`) and its
  original database update; renaming them would break a same-database return
  to 0.7.2.
- Not in this release: per-instance tmux isolation
  ([#1260](https://github.com/mvschwarz/openrig/pull/1260)), the read-only
  client submit retry ([#2090](https://github.com/mvschwarz/openrig/pull/2090)),
  the prime-agent runtime
  ([#2069](https://github.com/mvschwarz/openrig/pull/2069)), hosted members on
  a team ([#2095](https://github.com/mvschwarz/openrig/pull/2095)) and grants
  from an external grant service for `rig mcp serve --http`
  ([#2096](https://github.com/mvschwarz/openrig/pull/2096)). The limits listed
  for 0.7.2 still apply unless a change above names them fixed.

### Credits

Thank you to everyone whose work is in this release: @Aschenbath, @Coder8124,
@bradvin, @sn1thy and @DeryFerd.

Thanks also to @AdamWhitehurst, who reported
[#2041](https://github.com/mvschwarz/openrig/issues/2041) (addressed by
[#2043](https://github.com/mvschwarz/openrig/pull/2043) and
[#2047](https://github.com/mvschwarz/openrig/pull/2047)),
[#2049](https://github.com/mvschwarz/openrig/issues/2049) (addressed by
[#2052](https://github.com/mvschwarz/openrig/pull/2052)) and
[#2057](https://github.com/mvschwarz/openrig/issues/2057) (addressed by
[#2062](https://github.com/mvschwarz/openrig/pull/2062)); @borfast, who reported
[#2029](https://github.com/mvschwarz/openrig/issues/2029) (addressed by
[#2034](https://github.com/mvschwarz/openrig/pull/2034)) and the repeated trust
prompt in [#17](https://github.com/mvschwarz/openrig/issues/17), which @jimallen
opened (addressed further by
[#2035](https://github.com/mvschwarz/openrig/pull/2035)); @R14014, who reported
[#1069](https://github.com/mvschwarz/openrig/issues/1069) and traced it through
the code (partly addressed by
[#2080](https://github.com/mvschwarz/openrig/pull/2080)); @kainne44, who
reported [#70](https://github.com/mvschwarz/openrig/issues/70) (addressed by
[#1093](https://github.com/mvschwarz/openrig/pull/1093)); @VltrnOne, who
reported [#1653](https://github.com/mvschwarz/openrig/issues/1653) (worked on in
[#2067](https://github.com/mvschwarz/openrig/pull/2067)); @d3fvxl, who reported
[#800](https://github.com/mvschwarz/openrig/issues/800) (part addressed by
[#2063](https://github.com/mvschwarz/openrig/pull/2063)); @fsafey, who reported and diagnosed
[#1799](https://github.com/mvschwarz/openrig/issues/1799) (addressed by
[#2084](https://github.com/mvschwarz/openrig/pull/2084)); @MichelMabinuola, who
reported [#980](https://github.com/mvschwarz/openrig/issues/980) (addressed by
[#2081](https://github.com/mvschwarz/openrig/pull/2081)); @rakoort, whose
suggestion in [#1679](https://github.com/mvschwarz/openrig/issues/1679) became
[#2086](https://github.com/mvschwarz/openrig/pull/2086); @george661, whose
[#1710](https://github.com/mvschwarz/openrig/issues/1710) led to
[#2093](https://github.com/mvschwarz/openrig/pull/2093).

---

## [0.7.2] - 2026-10-25

Published as `@openrig/cli@0.7.2`, built from the commit tagged `v0.7.2`
(`8b180689`). This entry carries the corrected public notes from the
[GitHub Release](https://github.com/mvschwarz/openrig/releases/tag/v0.7.2).

OpenRig 0.7.2 gives each seat more of its own setup. A seat can run on its own
Claude or Codex account, move to another login or to the other runtime without
leaving its team, and keep its own Claude tool rules in a shared project
folder. Sends are refused less often at seats that are plainly working, and
more reliably at real dialogs, including Pi's. Codex seats can still commit
after a restore, an assistant over MCP can hand work on, and Rex joins Herdr
and cmux as a terminal. It is built from the commit tagged `v0.7.2`. The changes
since 0.7.1:

### Before you upgrade

- **Restart the daemon after installing.** Six database updates apply on its
  first start.
  ```bash
  npm install -g @openrig/cli@0.7.2
  rig daemon stop && rig daemon start
  ```
- **Startup replaces OpenRig's own plugin and skill files** (openrig-core goes
  from 0.1.18 to 0.1.19; the `delegating-work` and `openrig-user` skills
  changed). As in 0.7.1, it first copies each file it replaces under
  `$OPENRIG_HOME/backups/managed-refresh/` and logs where, edited or not. If
  you did edit one, reapply your change from the copy.
- **On Linux, if a seat's tools use the session bus, set the bus address in
  the rig's or member's `env:`.** Seats now start with an address that can't
  connect, even when a shell startup file sets `XDG_RUNTIME_DIR` (see Behaviour
  that changed and Known issues).
  ([#2036](https://github.com/mvschwarz/openrig/pull/2036))
- **Declare a seat's own `CLAUDE_CONFIG_DIR` or `CODEX_HOME` in the rig spec's
  `env:`.** A one-off `rig up --env` no longer applies those two, and says so.
  ([#1945](https://github.com/mvschwarz/openrig/pull/1945))
- **If you might go back to an earlier version, set equivalent native Claude
  rules first.** Code from before #1914 opens the upgraded database but leaves
  per-member Claude tool rules out of launch, so a seat's denies stop applying.
  `docs/reference/rig-spec.md` has the details.
  ([#1914](https://github.com/mvschwarz/openrig/pull/1914))

### What's new and fixed

**A seat's own account and runtime**
- A seat can run on its own Claude or Codex login. Sign in to a separate home
  once, natively, then name it as an absolute `CLAUDE_CONFIG_DIR` or
  `CODEX_HOME` in the member's or rig's `env:`. It applies at the seat's next
  launch, and `rig seat status` and `rig provider status` show which home a
  seat uses and where it comes from.
  ([#1937](https://github.com/mvschwarz/openrig/pull/1937),
  [#1945](https://github.com/mvschwarz/openrig/pull/1945))
- `rig provider switch --seat <seat>` now moves one seat to another
  subscription login on the same conversation. A Codex seat moves to a login
  saved in its own Codex home (`--to-account <name>`, Linux only), after its
  current login is saved as `before-switch-<time>`. A Claude seat moves to its
  own subscription token file (`--token-file <path>`, made with
  `claude setup-token`), and `--stored-login` moves it back; OpenRig keeps only
  the file's path and your label, never the token. `rig provider precheck
  --seat <seat>` shows what a switch would do, changing nothing.
  ([#1972](https://github.com/mvschwarz/openrig/pull/1972),
  [#1980](https://github.com/mvschwarz/openrig/pull/1980),
  [#1991](https://github.com/mvschwarz/openrig/pull/1991))
- `rig seat set-runtime <seat> --runtime claude-code|codex --reason "<why>"`
  moves a live seat between Codex and Claude Code. The successor starts first,
  gets a handover and confirms it before the old runtime stops, and the seat
  keeps its address, queue rows and claims. `--dry-run` shows the settings, what
  is cleared and the costs; `--recover` finishes an interrupted switch. Built
  on @Aschenbath's design in
  [#1214](https://github.com/mvschwarz/openrig/pull/1214).
  ([#1895](https://github.com/mvschwarz/openrig/pull/1895))
- `rig provider status --refresh --provider claude --claude-token-file <path>
  --credential-label <label>` reads a Claude token's usage on request, one
  model turn per refresh.
  ([#1901](https://github.com/mvschwarz/openrig/pull/1901))
- A Claude seat set to the alias `haiku` with the `plan` permission is told at
  launch, at restore and in `rig seat status` that Claude Code answers its
  plan-mode turns with Sonnet, and how to set a full Haiku id.
  ([#1942](https://github.com/mvschwarz/openrig/pull/1942))

**Claude tool rules per member.** Claude members that share a project folder
can keep their own tool rules: `claude_permissions` with `allow` and `deny`
lists in the spec, or `rig seat set-permissions <seat> --rules <file.json>
--reason "<why>"` for an existing seat. A change is audited and applies at the
next managed launch or resume; OpenRig never writes the rules into the
project's Claude settings. Checked natively on Claude Code 2.1.309: two seats
in one folder enforce their own rules, a managed policy wins, and fresh, resume
and fork launches enforce them. See Known issues for what isn't claimed.
([#1914](https://github.com/mvschwarz/openrig/pull/1914))

**Sending to a seat**
- A working Claude seat that quotes approval-prompt text in its own output, such
  as `› 1. Yes, proceed (y)`, no longer has sends and queue wakes refused as if
  it were at a prompt, including when Claude draws its input box high in a tall
  pane. Real permission, question and MCP dialogs still refuse.
  ([#1955](https://github.com/mvschwarz/openrig/pull/1955),
  [#2005](https://github.com/mvschwarz/openrig/pull/2005))
- A draft in a Claude seat's input box that starts with a blank line no longer
  reads as an empty box, so a send isn't typed into it.
  ([#1977](https://github.com/mvschwarz/openrig/pull/1977))
- A draft-aware send to a Claude seat keeps ownership of its paste when Claude's
  footer changes to a hint such as "paste again to expand" (see Known issues
  for #14). ([#1921](https://github.com/mvschwarz/openrig/pull/1921))
- An ordinary `rig send` to an adopted Pi window waiting at a confirmation
  dialog is refused with `target_needs_input` and types nothing, instead of
  choosing the highlighted answer
  ([#2015](https://github.com/mvschwarz/openrig/pull/2015)). A later change
  extends that recognition to Pi's input and editor dialogs, including help
  rows that wrap in an 80-column pane
  ([#2026](https://github.com/mvschwarz/openrig/pull/2026)). A Pi seat that
  OpenRig runs shows an extension dialog in its pane, cancels it and marks the
  seat as needing attention
  ([#1996](https://github.com/mvschwarz/openrig/pull/1996)).
- A queue wake refused at an approval prompt is retried once when the seat's
  attention clears, instead of waiting for the stuck sweep.
  ([#1961](https://github.com/mvschwarz/openrig/pull/1961))
- After a person declines a Claude permission prompt, `rig seat clear-attention
  <seat> --reason "<what you saw>"` clears the prompt the latest hook still
  names, and the send refusal says to.
  ([#1912](https://github.com/mvschwarz/openrig/pull/1912))
- `rig send` to a mid-turn Codex seat says the message joins the running turn
  and may redirect it, and names `--wait-for-idle` for separate work.
  ([#2007](https://github.com/mvschwarz/openrig/pull/2007))
- `rig capture` says when a pane smaller than 80x24 may cut off the prompt a
  seat is at, with the command to resize it.
  ([#1969](https://github.com/mvschwarz/openrig/pull/1969))
- A seat with an unrelated pane beside its own still gets sends and wakes, in
  its recorded pane.
  ([#1616](https://github.com/mvschwarz/openrig/pull/1616), @Vaishnavi220506)

**Codex seats**
- A Codex seat on the default workspace-write sandbox can still commit after a
  resume, fork or restore, and can write its own topology folder, so it keeps
  its `LEARNED.md`. When the sandbox refuses its recap, the daemon saves it.
  ([#2000](https://github.com/mvschwarz/openrig/pull/2000),
  [#2023](https://github.com/mvschwarz/openrig/pull/2023),
  [#2018](https://github.com/mvschwarz/openrig/pull/2018),
  [#2008](https://github.com/mvschwarz/openrig/pull/2008))
- `rig seat restart --keep-conversation` on a Codex seat keeps a writable root
  whose path holds a space, looks for the resumed conversation in the home the
  running Codex uses, and, when it can't prove the resume, says the pane
  restarted instead of "nothing was restarted".
  ([#2003](https://github.com/mvschwarz/openrig/pull/2003),
  [#2037](https://github.com/mvschwarz/openrig/pull/2037),
  [#1950](https://github.com/mvschwarz/openrig/pull/1950),
  [#1958](https://github.com/mvschwarz/openrig/pull/1958))
- When a Codex home has a `hooks.json`, OpenRig puts its activity hooks there
  and moves its own old inline block out of `config.toml`. Your hooks, their
  trust and your disables stay; @fsafey found the mixed-format problem in their
  fork. ([#1957](https://github.com/mvschwarz/openrig/pull/1957)) Inline hook
  trust is keyed by the managed group's actual position.
  ([#2028](https://github.com/mvschwarz/openrig/pull/2028), @dajiaohuang)
- A signed-out Codex seat at the sign-in chooser or API-key entry reports
  `login_required` instead of waiting out the readiness timeout (Codex 0.164.0
  and 0.162.1).
  ([#1967](https://github.com/mvschwarz/openrig/pull/1967), @Aschenbath)
  ([#1983](https://github.com/mvschwarz/openrig/pull/1983))
- A resumed Codex seat is recognized when its footer shows a model with a
  reasoning label, such as `GPT-6.1 Sol medium`, or a versioned non-`gpt`
  model, so `rig up --existing` no longer stops there.
  ([#1944](https://github.com/mvschwarz/openrig/pull/1944))
  ([#1778](https://github.com/mvschwarz/openrig/pull/1778), @Nikhila-Dhevi-R)

**Claude compaction and restore**
- A managed Claude restore reads its own restore files without stopping at a
  Read approval, including on macOS, through a symlinked home or project, and
  for the generic or configured `post-compact-extra.md` and preparation root.
  The grants apply from the seat's next launch or resume.
  ([#1940](https://github.com/mvschwarz/openrig/pull/1940),
  [#1952](https://github.com/mvschwarz/openrig/pull/1952),
  [#1962](https://github.com/mvschwarz/openrig/pull/1962))
- A seat restored with `claude --resume` that stops at Claude's resume chooser
  in a tall pane is reported as waiting for a person's choice instead of
  resumed, and a Codex model chooser there reads as `model_selection_gate`. An
  old chooser above a resumed session no longer reads as live.
  ([#2010](https://github.com/mvschwarz/openrig/pull/2010))
- After a managed compaction, a Claude seat's restore starts on the next poll
  instead of waiting for something to change its screen.
  ([#1971](https://github.com/mvschwarz/openrig/pull/1971))
- `rig compact <seat> --state` and seat status show an owed restore stage and
  its last delivery result, and repeated failures open one queue item for
  whoever can act. ([#1953](https://github.com/mvschwarz/openrig/pull/1953))
- When Claude refuses a startup turn late, for example on an expired login,
  OpenRig checks again before the next startup input's Enter and holds the rest
  as owed. ([#1976](https://github.com/mvschwarz/openrig/pull/1976))
- The model-divergence monitor no longer flags a Claude seat pinned to an
  undated id that answers with its dated snapshot, or to a Bedrock
  inference-profile id.
  ([#1927](https://github.com/mvschwarz/openrig/pull/1927),
  [#1931](https://github.com/mvschwarz/openrig/pull/1931))

**Assistants and other agents**
- OpenRig's MCP server adds `rig_queue_handoff` and `rig_queue_unclaim` (36
  tools), so an assistant can pass held work on, or put it back, in one step.
  ([#1970](https://github.com/mvschwarz/openrig/pull/1970))
- A community-harness preset can set `first_input: true` to hand the harness
  its first startup turn at launch instead of pasting it into the pane. The
  Cursor example uses it and is no longer startup-assisted, and OpenClaw seats
  keep named conversations as a local agent or a Gateway client.
  ([#1987](https://github.com/mvschwarz/openrig/pull/1987),
  [#2017](https://github.com/mvschwarz/openrig/pull/2017),
  [#2009](https://github.com/mvschwarz/openrig/pull/2009))
- `rig stream act <id>` records what a reader did about a stream item:
  `--work <row>`, `--decline "<reason>"` or `--duplicate <id>`.
  `rig stream show` lists each reader's current action.
  ([#1899](https://github.com/mvschwarz/openrig/pull/1899))
- The guide that `rig acp run --help` names now ships:
  `rig context get reference/acp-agents.md`.
  ([#1930](https://github.com/mvschwarz/openrig/pull/1930))

**Running a team**
- Rex is a terminal provider. From a Rex pane, `rig terminal open <view>
  --window` and the TUI open the team's view as a Rex session;
  `--provider rex` selects it.
  ([#1935](https://github.com/mvschwarz/openrig/pull/1935), @vanducng)
- An open rig view keeps a seat's tile when its tmux session is replaced, and a
  fresh replacement prints how to reopen the view.
  ([#1964](https://github.com/mvschwarz/openrig/pull/1964),
  [#1941](https://github.com/mvschwarz/openrig/pull/1941))
- `rig launch <rig> <seat>` first-starts one seat of a team imported with
  `--materialize-only`, without restoring the others.
  ([#1965](https://github.com/mvschwarz/openrig/pull/1965))
- A pod seat that never launched starts fresh from its saved launch recipe after
  a daemon restart, instead of waiting at a shell.
  ([#1503](https://github.com/mvschwarz/openrig/pull/1503), @Vaishnavi220506)
- After a team's tmux server dies, `rig down` settles its seats, so `rig
  archive` and `rig up` can proceed.
  ([#1999](https://github.com/mvschwarz/openrig/pull/1999))
- A team of terminal seats reads fully restored after `rig start`, and
  `rig down` names the terminals it stops.
  ([#1984](https://github.com/mvschwarz/openrig/pull/1984))
- A launch whose tmux made no session fails as `session_not_created` or
  `session_unconfirmed` instead of reading launched.
  ([#1910](https://github.com/mvschwarz/openrig/pull/1910))
- A service bundle install on a machine without Docker Compose v2 stops with
  `compose_missing` before it writes the target or creates the team, and
  `--plan` warns that it would.
  ([#2025](https://github.com/mvschwarz/openrig/pull/2025))
- `rig export` copies the team's culture file and names each seat whose agent
  ref points outside the exported folder.
  ([#1975](https://github.com/mvschwarz/openrig/pull/1975))
- `rig queue resolve <row> --decision "<evidence>"` also releases a row parked
  on a typed blocker such as `external:`, `fold:` or `auth:`.
  ([#1809](https://github.com/mvschwarz/openrig/pull/1809), @dajiaohuang, from
  @BillyOutlast's report)
- `rig queue whoami` resolves a project-tagged row against its catalogued
  project, `rig proof add` finds a slice in another catalogued project, and
  `rig scope mission create` writes the mission's name.
  ([#1526](https://github.com/mvschwarz/openrig/pull/1526), @Vaishnavi220506)
  ([#1938](https://github.com/mvschwarz/openrig/pull/1938),
  [#1936](https://github.com/mvschwarz/openrig/pull/1936))
- A `rig queue create` whose outcome is unknown reads the row back once by its
  ID before reporting, and a cross-host write that times out reads
  INDETERMINATE instead of failed.
  ([#1978](https://github.com/mvschwarz/openrig/pull/1978),
  [#1911](https://github.com/mvschwarz/openrig/pull/1911))
- Slack: every post names its sender first, an escalation names the seat the
  work waits on, a reply from another registered person reaches the agent as
  their own message instead of answering someone else's question, and Slack
  rows name who wrote.
  ([#1960](https://github.com/mvschwarz/openrig/pull/1960),
  [#1893](https://github.com/mvschwarz/openrig/pull/1893))

**Reliability**
- A dead seat's stuck-sweep finding goes to someone who can act, not to the
  dead seat, and says which rule chose them.
  ([#2011](https://github.com/mvschwarz/openrig/pull/2011),
  [#2021](https://github.com/mvschwarz/openrig/pull/2021),
  [#2033](https://github.com/mvschwarz/openrig/pull/2033))
- A seat held at a choice prompt that no hook announces, such as Claude's
  usage-limit dialog, now escalates while it holds work.
  ([#1919](https://github.com/mvschwarz/openrig/pull/1919))
- The parked-owner reminder no longer reaches a seat in the first 5 minutes
  after it starts waiting, such as just after a handoff or a question to a
  person. A seat at an approval or question prompt gets no grace.
  ([#1963](https://github.com/mvschwarz/openrig/pull/1963))
- A Pi or OMP seat's second startup block reaches the running turn instead of
  raising `runtime_error`.
  ([#1943](https://github.com/mvschwarz/openrig/pull/1943), reported by
  @astral-fleet-sessions)
- The daemon starts listening before it works through a backlog of queue
  notifications, so startup doesn't time out behind them.
  ([#1993](https://github.com/mvschwarz/openrig/pull/1993))
- A startup database-conflict check that can't get an answer now says so,
  instead of reading like a clean one.
  ([#1974](https://github.com/mvschwarz/openrig/pull/1974), from @calv-io-n's
  finding)
- Proof-source monitoring watches the missions root, not the whole workspace.
  ([#1951](https://github.com/mvschwarz/openrig/pull/1951))
- Queue views, health reads with long histories and send checks do less
  repeated work. ([#2031](https://github.com/mvschwarz/openrig/pull/2031),
  [#2013](https://github.com/mvschwarz/openrig/pull/2013),
  [#1994](https://github.com/mvschwarz/openrig/pull/1994))
- A stalled-after-claim finding's age counts from the stall, not the claim.
  ([#1959](https://github.com/mvschwarz/openrig/pull/1959))
- From contributors: queued terminal input is dropped after its client
  disconnects ([#1636](https://github.com/mvschwarz/openrig/pull/1636),
  @Vaishnavi220506); TUI focused summaries load their health findings
  ([#1986](https://github.com/mvschwarz/openrig/pull/1986), @Kero-66 and
  @Aschenbath); the TUI keeps the stream's connection state across pages
  ([#2014](https://github.com/mvschwarz/openrig/pull/2014), @Nikhi00718); the
  web dashboard reads a skipped kernel boot as "Boot not tracked", not
  "Unknown" ([#1917](https://github.com/mvschwarz/openrig/pull/1917),
  @Aschenbath, reported by @Kero-66); the compaction-and-restore scenario runs through a launch script, and the test-system docs state the CI job's real counts
  ([#1924](https://github.com/mvschwarz/openrig/pull/1924),
  [#1925](https://github.com/mvschwarz/openrig/pull/1925), @DeryFerd).
- Guidance: the installer guide says what setup and starting Codex seats write
  to your home configuration, and the operator puts project work on a team's
  queue; a Codex user who declines the remembered command rule is offered the
  operator conversation; `rig queue update --help` and its refusal say how to
  cancel a row (`--state done --closure-reason canceled`); `rig skill audit`
  says what its stale and hash findings mean; 14 subcommands that showed a
  blank help summary now have one; the `openrig-user` skill says a queue
  create's request ID isn't the row; `delegating-work` also applies when judging
  a delegated result; and `docs/reference/seat-delivery.md` lists all six
  typing-guard modes.
  ([#2001](https://github.com/mvschwarz/openrig/pull/2001),
  [#1973](https://github.com/mvschwarz/openrig/pull/1973),
  [#1956](https://github.com/mvschwarz/openrig/pull/1956),
  [#1966](https://github.com/mvschwarz/openrig/pull/1966),
  [#1923](https://github.com/mvschwarz/openrig/pull/1923),
  [#1909](https://github.com/mvschwarz/openrig/pull/1909),
  [#2012](https://github.com/mvschwarz/openrig/pull/2012),
  [#1989](https://github.com/mvschwarz/openrig/pull/1989))

### Behaviour that changed

- On Linux, a seat launched by OpenRig now gets the daemon's `XDG_RUNTIME_DIR`,
  with `DBUS_SESSION_BUS_ADDRESS=disabled:`, a session bus address that can't
  connect. Tools whose sockets live in the runtime directory work in seats
  without per-tool setup, and a seat's D-Bus clients don't find or start the
  session bus on their own. A seat's own `XDG_RUNTIME_DIR`, from `env:` for
  example, leaves both as before, and its own bus address is kept. Unchanged:
  macOS, a daemon started without `XDG_RUNTIME_DIR`, and
  `terminal.inherit_tmux_environment` on. See Known issues.
  ([#2036](https://github.com/mvschwarz/openrig/pull/2036), reported by
  @borfast in
  [#2030](https://github.com/mvschwarz/openrig/issues/2030))
- `rig up --env CLAUDE_CONFIG_DIR=…` or `CODEX_HOME=…` isn't applied, and the
  CLI says so; other `--env` values work as before. Name a seat's home in the
  spec's `env:`. ([#1945](https://github.com/mvschwarz/openrig/pull/1945))
- `rig provider switch` acts: it used to answer `failed_safely` every time.
  ([#1972](https://github.com/mvschwarz/openrig/pull/1972),
  [#1980](https://github.com/mvschwarz/openrig/pull/1980))
- A `rig send` to a seat that is switching runtime is held, not typed
  (`outcome: retained`, `reason: runtime_switch_in_progress`); send it again
  after the switch. ([#1895](https://github.com/mvschwarz/openrig/pull/1895))
- `rig seat status --json` always carries `permissions.account.advisories`
  (empty unless there's an advisory).
  ([#1942](https://github.com/mvschwarz/openrig/pull/1942))
- Every Slack post starts with `From <seat> on <machine>`, and an escalation's
  headline reads `Waiting on <seat>: <summary>`; update anything that read the
  sender from the last line.
  ([#1960](https://github.com/mvschwarz/openrig/pull/1960))
- A row OpenRig creates itself, such as a stuck-sweep finding or a workflow
  escalation, wakes its seat from OpenRig's own sender with no reply line, instead
  of from the row's creator. A stuck-sweep closure is recorded as
  `stuck-sweep@system`.
  ([#1905](https://github.com/mvschwarz/openrig/pull/1905))
  ([#1811](https://github.com/mvschwarz/openrig/pull/1811), @Aschenbath)
- With `agents.operator_session` set, a dead seat's finding goes to that agent
  first, then the operator seat (`workspace.operator_seat_name`), then the
  row's creator. Approvals still reach the person. With it unset, routing is as
  before. ([#2021](https://github.com/mvschwarz/openrig/pull/2021))
- An alert for a seat at a choice prompt follows `queue.wake_human_rung`: under
  `explicit-only` it stays with the operator seat as a visible row, unless that
  seat is a person. Only one choice-prompt alert reaches a person at a time on a
  machine; the others wait as visible rows and post when it retires.
  Permission-prompt alerts post as before.
  ([#1919](https://github.com/mvschwarz/openrig/pull/1919))
- On a Codex home with a `hooks.json`, OpenRig's activity hooks go there, and
  its own old inline block moves out of `config.toml`.
  ([#1957](https://github.com/mvschwarz/openrig/pull/1957))
- The recap store refuses to write through a link at `RECAP.md` or
  `recap-superseded/` (`recap_write_refused`), a layout that used to work.
  ([#2018](https://github.com/mvschwarz/openrig/pull/2018))
- Cross-host queue writes wait 15 seconds for the daemon's answer, and a
  timeout reads "queue request got no answer in time" with the ID to reconcile
  by. ([#1911](https://github.com/mvschwarz/openrig/pull/1911))
- The Cursor reference preset is `startup_assisted: false` and passes its first
  prompt at launch. ([#2017](https://github.com/mvschwarz/openrig/pull/2017))
- In a Pi seat that OpenRig runs, an extension `/command` typed mid-turn runs
  at once instead of being refused as a steer.
  ([#1943](https://github.com/mvschwarz/openrig/pull/1943))

### Known issues

- **On Linux, seats now get the runtime directory with a session bus address
  that can't connect.** This is an accepted trade-off, and default hygiene, not
  isolation. A shell startup file that sets only `XDG_RUNTIME_DIR` used to let a
  seat's clients find the session bus; now the seat keeps
  `DBUS_SESSION_BUS_ADDRESS=disabled:`. To use a session bus, set its address in
  the rig's or member's `env:`. `systemctl --user` reaches the person's user
  service manager from a seat, whatever the bus address. A Codex stdio MCP
  server still needs `env_vars = ["XDG_RUNTIME_DIR"]` in Codex's `config.toml`
  to see the variable. ([#2036](https://github.com/mvschwarz/openrig/pull/2036))
- **Per-member Claude tool rules have limits.** Member denies aren't claimed to
  hold in bypass mode (`full_bypass`). Handover and restore carry the rules, but
  aren't proven to keep the same conversation. An allow list doesn't withdraw
  broader inherited grants, and these are Claude's own tool rules, not OS or
  credential isolation. A change applies at the next launch or resume, not in a
  running process. Going back to code from before #1914 drops the stored rules
  from launch (see Before you upgrade).
  ([#1914](https://github.com/mvschwarz/openrig/pull/1914))
- **Pi dialog recognition is a bounded screen check.**
  [#2015](https://github.com/mvschwarz/openrig/pull/2015) refuses ordinary
  sends at an adopted Pi confirmation dialog, and
  [#2026](https://github.com/mvschwarz/openrig/pull/2026) later extended the
  same classifier to Pi's input and editor dialogs and wrapped help rows. Each
  was checked with a real Pi for its own case only. Layouts outside them keep
  the earlier behaviour, so an ordinary send can still type into them: more than
  six rows under a confirmation dialog's border, a widget that draws its own
  border, clipped or incomplete help, more than three wrapped help rows, and
  custom extension UIs. Neither check was repeated on the final 0.7.2 build.
- **Moving a seat's account or runtime has limits.** A conversation saved under
  a seat's earlier home doesn't resume in its new one, and live usage refresh
  still reads only the daemon's own logins. A Codex login switch is Linux only;
  other seats on that Codex home keep their old login until their next token
  refresh, then stop with "signed in to another account" until you run the
  printed `rig seat restart <peer> --keep-conversation` for each. A runtime
  switch starts a new native conversation (only the handover carries over),
  clears the source runtime's model, effort and Codex profile, and doesn't apply
  Claude launch additions such as an agent file or run startup slash commands.
  Selected separate-home restart/restore and useful conversation-continuity
  cases passed. Runtime switching worked in both directions in a minimal setup;
  one direction required an extra Enter. See Verification and remaining limits
  below for the untested paths.
- **A new Claude agent's startup text can stay unsent in its input box.** Press
  Enter in its terminal.
- **Claude seats on a macOS native install can read as needing attention after a
  restore** ([#86](https://github.com/mvschwarz/openrig/issues/86)). Check the
  seat's terminal before acting on it.
- **A Slack channel-mapping change needs a daemon restart.** Don't use
  `rig slack disable` then `enable` for it, which marks waiting alerts as seen.
- **Ubuntu 22.04's tmux 3.2a:** the known crashing query is gone, but a narrower
  race remains. Prefer another tmux.
- **`rig daemon start` can take 20 to 40 seconds before its listener warning,**
  longer than the TUI's 30-second "restore everything" wait. On a slow host, run
  `rig daemon start` yourself first.
- **A Claude seat signed in with a long-lived token (`claude setup-token`) still
  gets no automatic usage reading.** The reader accepts only claude.ai
  subscription logins and reports `not_subscription_login` for any other. Read a
  token's usage on request with `rig provider status --refresh --provider claude
  --claude-token-file <path> --credential-label <label>`; the label is yours,
  not an account the provider confirmed.
- **Managed Claude launch requires `/usr/bin/env` support for `-0` and `-u`**
  (option support checked on GNU coreutils and macOS 15; BusyBox and older macOS
  unverified). Without the required option support, launch stops instead of
  falling back to credential-bearing command-line arguments.
- **In draft-aware mode, an agent's multi-line message to a Claude seat can
  remain unsubmitted when the paste changes Claude's footer hint.** OpenRig
  withholds Enter, leaving the text in the composer and later sends waiting.
  Observed on Claude 2.1.309 with both 0.7.0 and the 0.7.1 pre-cut build. 0.7.2
  reads Claude's recognized footer hints as part of the same composer
  ([#1921](https://github.com/mvschwarz/openrig/pull/1921)), but the original
  failure didn't reproduce in a native check, so
  [#14](https://github.com/mvschwarz/openrig/issues/14) remains open.
- **Prompt-looking text in a seat's recent output can still be mistaken for an
  active approval prompt in some layouts, so OpenRig can refuse sends and queue
  wakes.** 0.7.2 lets sends through to a Claude seat whose running timer row sits
  directly above its empty, framed input box (checked natively on Claude Code
  2.1.309, for the layouts exercised). An idle Claude seat with quoted prompt
  text above its input box, a draft in the box, a mode bar OpenRig doesn't
  recognize (such as `⏸ manual mode on`), an unframed box, and Codex seats are
  unchanged. Inspect the current native prompt and the refusal before retrying;
  do not assume that waiting 15 seconds clears it.
- **The shared-database check needs `lsof`.** Without a working `lsof`, the
  check can't tell whether another live daemon holds the database. The daemon
  now says so at startup and on `/healthz`, but the optional
  `daemon.db_conflict: stop` stops only on a confirmed conflict, so it doesn't
  stop then. The warning for a database outside `OPENRIG_HOME` doesn't depend
  on `lsof`. ([#1974](https://github.com/mvschwarz/openrig/pull/1974))
- **Managed Claude restoration can still ask for approvals.** 0.7.2 lets a seat
  read its own restore files without asking, from its next launch or resume. A
  relative `policies.claude_compaction.message_file_path` still asks once, and a
  packet read can ask after the native conversation changes. In 0.7.1's
  representative test, the restore also asked to run four read-only commands,
  which these grants don't cover. Check the retained restore map and reported
  gaps before treating restoration as complete.
  ([#1940](https://github.com/mvschwarz/openrig/pull/1940),
  [#1952](https://github.com/mvschwarz/openrig/pull/1952),
  [#1962](https://github.com/mvschwarz/openrig/pull/1962)) A native check on Claude
  2.1.309 passed the Read grants with no approval prompt; a complete restore
  with no help isn't claimed.
- **A managed Claude restore can remain owed.** If a seat stays idle after
  compaction, `rig compact <seat> --state` and seat status now show the owed
  stage and its last delivery result; also read its saved restore map. Before
  sending a manual restore request, reconcile the native conversation and
  pending state to avoid a duplicate; do not repeat `/compact` merely because
  the restore request has not arrived.
  ([#1953](https://github.com/mvschwarz/openrig/pull/1953))
- **On Linux, very large trees can still cause severe daemon stalls and
  file-watch-limit failures.** Proof-source monitoring now recurses only at the
  configured missions root, so unrelated checkouts and build trees in the
  workspace aren't watched, but a large missions tree still is, and the stalls'
  cause hasn't been confirmed.
  ([#1813](https://github.com/mvschwarz/openrig/issues/1813),
  [#1951](https://github.com/mvschwarz/openrig/pull/1951))
- **A Claude startup refusal that arrives after OpenRig's last check can still
  race the next startup input's Enter.** When OpenRig withholds Enter, the
  pasted input may stay in the input box: don't resend it, and follow the
  recovery step the seat reports. Recovery after signing in wasn't verified
  natively.
  ([#1976](https://github.com/mvschwarz/openrig/pull/1976))
- **Claude Code answers plan-mode turns with Sonnet when a seat's model is the
  alias `haiku`.** That's Claude Code's own behaviour, and OpenRig now says so.
  Configuring the full id `claude-haiku-5-5` gave a Haiku answer in a plan-mode
  follow-up on Claude Code 2.1.309.
  ([#1942](https://github.com/mvschwarz/openrig/pull/1942))
- **A cross-host queue create can still end with an unknown outcome.** A
  timed-out `rig queue create --host` now reads INDETERMINATE, and the CLI reads
  the row back once by its ID. If it's still unknown, check that host for the
  original row ID before retrying. If the row exists, do not create a
  replacement. If a retry is needed, reuse the same `--id` and payload; an
  unsuccessful read is not proof that the row is absent.
  ([#1911](https://github.com/mvschwarz/openrig/pull/1911),
  [#1978](https://github.com/mvschwarz/openrig/pull/1978))
- **A Codex seat whose queue-state folder or team-workspace path contains a
  space can still be misread on an ordinary resume or restore,** because those
  arguments come before the conversation id. An in-place restart is fixed.
  ([#2037](https://github.com/mvschwarz/openrig/pull/2037))
- **Automatic Codex hook approval needs OpenRig's plugin folder to match what
  shipped.** If `$OPENRIG_HOME/plugins/openrig-core` holds files that didn't
  ship, the Codex plugin still installs or upgrades, but OpenRig approves
  nothing itself: an existing approval stays as it was, and Codex's own hook
  review applies. On a restart without a version change, if a hook file or the
  plugin manifest there differs from what this version shipped, OpenRig doesn't
  install or upgrade its Codex plugin. On a version upgrade, OpenRig's managed
  refresh replaces an edited plugin file with the shipped one and keeps your
  edited copy under `$OPENRIG_HOME/backups/managed-refresh/`; after upgrading,
  inspect those backups and reapply any deliberate customization.
- **Terminal views:** a view opened before 0.7.2 needs closing and reopening to
  keep its tiles through a session replacement, and a replacement that takes
  too long can still need a reopen. This wasn't run in the Herdr, cmux or Rex
  apps or over SSH, so
  [#1939](https://github.com/mvschwarz/openrig/issues/1939) stays open. Rex
  wasn't run on Linux, and a Rex tile that fails 2 to 10 seconds after opening
  is still listed as opened.
  ([#1964](https://github.com/mvschwarz/openrig/pull/1964),
  [#1935](https://github.com/mvschwarz/openrig/pull/1935))
- **Herdr's own status for a seat can read idle or unknown while OpenRig shows
  it waiting** (`needs-input`), because OpenRig doesn't feed Herdr a state. Use
  OpenRig's view or the Feed to find waiting seats. Reopening a view with
  `--provider herdr` adds a workspace each time; from inside Herdr,
  `rig terminal open <view> --window` reuses a matching one.
  ([#2032](https://github.com/mvschwarz/openrig/pull/2032))

### Credits

Thank you to everyone whose work is in this release: @Vaishnavi220506,
@Aschenbath, @dajiaohuang, @DeryFerd, @vanducng, @Nikhila-Dhevi-R, @Nikhi00718
and @Kero-66, and to @borfast, @BillyOutlast, @tianqizhao0704, @calv-io-n,
@george661, @fsafey, @astral-fleet-sessions and the Heretek-AI team, whose
reports, ideas and outside audit led to fixes here.

Thanks also to @alexveli1 and @george661, who reported
[#1764](https://github.com/mvschwarz/openrig/issues/1764) (addressed by
[#1778](https://github.com/mvschwarz/openrig/pull/1778) and
[#1944](https://github.com/mvschwarz/openrig/pull/1944)); @kainne44 and
@bobbiejaxn, who reported [#81](https://github.com/mvschwarz/openrig/issues/81)
(partly addressed by [#1919](https://github.com/mvschwarz/openrig/pull/1919));
@oneandonlydean, who reported
[#1813](https://github.com/mvschwarz/openrig/issues/1813) (partly addressed by
[#1951](https://github.com/mvschwarz/openrig/pull/1951)); @todie, who reported
[#1419](https://github.com/mvschwarz/openrig/issues/1419) (its closure
attribution addressed by
[#1811](https://github.com/mvschwarz/openrig/pull/1811)); @reisalbuquerque, who
reported [#49](https://github.com/mvschwarz/openrig/issues/49) (partly addressed
by [#1503](https://github.com/mvschwarz/openrig/pull/1503)); @jimallen, who
reported [#17](https://github.com/mvschwarz/openrig/issues/17) (partly addressed
by [#2028](https://github.com/mvschwarz/openrig/pull/2028)); @parkingmeter, who
reported [#1933](https://github.com/mvschwarz/openrig/issues/1933) (addressed by
[#1963](https://github.com/mvschwarz/openrig/pull/1963)); @vanducng, who
reported [#1939](https://github.com/mvschwarz/openrig/issues/1939) (addressed by
[#1964](https://github.com/mvschwarz/openrig/pull/1964) and
[#1941](https://github.com/mvschwarz/openrig/pull/1941), open for confirmation);
and @haichongfu and @vadym-abstract-factory, who reported
[#14](https://github.com/mvschwarz/openrig/issues/14) (worked on again in
[#1921](https://github.com/mvschwarz/openrig/pull/1921); still open).

Thanks also to @reco for the runtime-switch request in [#589](https://github.com/mvschwarz/openrig/issues/589); @pr0xc3nt4ur1 for the edge-preservation and update case in [#1193](https://github.com/mvschwarz/openrig/issues/1193); and @m3ac-AllbrittenJ and @lev-gpt for the stall-reporting and age evidence in [#331](https://github.com/mvschwarz/openrig/issues/331).

## Verification and remaining limits

This release's selected checks found no demonstrated regression against published 0.7.1 or data loss. This is not an all-paths pass. The sealed package, installed checks and a real 0.7.1 upgrade passed at their recorded scope; both first-user journeys completed.

- Slack replies can land outside the originating thread when an agent follows the existing reply hint without --reply-to. This round trip failed in testing. The hint predates 0.7.2; the later fix #2055 is not in this release.
- Abrupt power-loss recovery on 0.7.2 was not tested: the fixture hit its disk-growth cap before its power cut. The 0.7.1 comparison passed data and native-conversation recovery, but its separate terminal-team restore was partial. That baseline is not proof of 0.7.2 recovery.
- Native account, home and runtime coverage is partial. Selected separate-home restart/restore and useful conversation-continuity cases passed. Runtime switching worked in both directions in a minimal setup; one direction required an extra Enter. The full home matrix, a second Claude subscription token, same-token handover and stored-home-change cases, native switch edge cases and full-kernel coverage, some Slack button cases, and the right-side agents' useful answers after resume remain untested. Controlled restart cases do not substitute for the full native matrix.
- The named-risk managed compaction and restore exercise completed with useful continuation after about 46 minutes of work, but the adopted Claude home had no OpenRig hooks. Marker, packet and trace paths that depend on those hooks were not exercised by that run.
- Comparable release-level speed, resource-use and provider usage/charge proof remain unavailable. No across-the-board performance improvement is claimed.

The long-paste issue #14 remains open; the Codex model-picker limitation #2010 and ordinary Codex resume/restore with a space in a workspace or queue-state path remain. The fixed in-place restart path is not proof for ordinary restore. Existing Linux session-bus, Claude member-rule, Pi recognition and other documented limits still apply.

Hermes, Cursor's plug-in work and the Codex member-permission counterpart are not included. Follow-up coverage review is scheduled for 2026-10-26 at 12:00 UTC; that is a review date, not a promise that every gap will be closed.

## [0.7.1] - 2026-10-25

Published 2026-10-25 as `@openrig/cli@0.7.1`, built from the commit tagged
`v0.7.1` (`1e392d56`). This entry is its release notes, as published on the
[GitHub Release](https://github.com/mvschwarz/openrig/releases/tag/v0.7.1).

OpenRig 0.7.1 gives you more say over how much your team does on its own. You
choose, per seat, how much automatic input reaches an agent's terminal and how
far other agents may act on it, and you can see the permissions each seat will
launch with. Questions to you land on the TUI's Feed, and Slack can carry every
ask or only urgent ones. Team skills stay out of your project, assistants such
as Claude Desktop can do much more through MCP, and a managed compaction
survives a daemon restart.

### Before you upgrade

- **Restart the daemon after installing.** Eight database updates apply on its
  first start.
  ```bash
  npm install -g @openrig/cli@0.7.1
  rig daemon stop && rig daemon start
  ```
- **Startup replaces OpenRig's own plugin and skill files** (openrig-core goes
  from 0.1.17 to 0.1.18). As in 0.7.0, it first copies each file it replaces
  under `$OPENRIG_HOME/backups/managed-refresh/` and logs where, edited or not.
  If you did edit one, reapply your change from the copy.
- **Claude seats need Claude Code 2.1.280 or newer to see their team skills**
  (`claude --version`).
- **If an earlier version reset your worktree's Claude permission mode, set it
  back once by hand.** Launching a managed Claude seat used to rewrite
  `defaultMode` in `.claude/settings.local.json` to `acceptEdits`; 0.7.1 stops,
  but doesn't repair files already changed.
  ([#1776](https://github.com/mvschwarz/openrig/pull/1776))
- **If you might go back to 0.7.0, undo Slack subscription choices first.**
  0.7.0 can't read a person file that holds one, so its people registry stops
  loading. Save each choice (`rig gateway human show <id> --json > <id>.json`),
  then run `rig gateway human set <id> slack-subscription unset`: someone on
  `urgent-only` gets every ask in Slack again, as 0.7.0 does. Set it again after
  you return to 0.7.1. The unset removes only the Slack subscription, so a
  person file that still holds a `subscriptions:` entry fails on 0.7.0 too.
  Don't restore an older gateway folder or database instead: that can lose newer
  people, bindings and delivery records.
- **If you go back to 0.7.0 and then upgrade again,** old process evidence can
  keep a seat reading `running` instead of being relaunched.
  ([#1906](https://github.com/mvschwarz/openrig/pull/1906))

### What's new and fixed

**How much your team does on its own**
- `rig seat set-typing-guard <seat> --mode off|openrig-urgent|urgent-only|hold`
  sets how much automatic input reaches a seat. `rig send --urgent` or an urgent
  queue row marks a message urgent, naming who marked it. Held input stays
  readable and is never replayed.
  ([#1770](https://github.com/mvschwarz/openrig/pull/1770),
  [#1781](https://github.com/mvschwarz/openrig/pull/1781))
- `rig seat set-terminal-policy <seat> --preset no-peer-interventions|help-within-instructions|full-control`
  sets how far OpenRig and other agents may act on a seat, with exceptions for
  compaction and model changes. Existing seats keep full control.
  ([#1846](https://github.com/mvschwarz/openrig/pull/1846))
- `rig seat status` shows the permissions a seat's next fresh launch will use
  and where each comes from; `rig setup` asks before adding OpenRig's line to
  your shared guidance files.
  ([#1843](https://github.com/mvschwarz/openrig/pull/1843))

**Asks to you.** An ask lands on the TUI's Feed. Every ask still posts to Slack
by default; `rig gateway human set <id> slack-subscription urgent-only` keeps
Slack for asks marked `--alert`, which stand out with a mention.
([#1868](https://github.com/mvschwarz/openrig/pull/1868),
[#1878](https://github.com/mvschwarz/openrig/pull/1878))

**Seats keep their setup out of your project**
- Team skills live in each seat's own storage, not your project's
  `.claude/skills` or `.agents/skills`; `rig skill loadout --seat <seat>` shows
  them. ([#1008](https://github.com/mvschwarz/openrig/pull/1008), @puniserv)
- A Claude member can bring its own agent file, system prompt file, plugin
  folders and Advisor model.
  ([#1737](https://github.com/mvschwarz/openrig/pull/1737),
  [#1736](https://github.com/mvschwarz/openrig/pull/1736), @Aschenbath)
- A seat's role no longer overwrites the others' in a shared `CLAUDE.md` or
  `AGENTS.md`, and `rig down` restores your guidance files byte for byte.
  ([#1840](https://github.com/mvschwarz/openrig/pull/1840),
  [#1854](https://github.com/mvschwarz/openrig/pull/1854),
  [#1859](https://github.com/mvschwarz/openrig/pull/1859),
  [#1867](https://github.com/mvschwarz/openrig/pull/1867))

**Assistants and other agents**
- OpenRig's MCP server grows from 23 to 34 tools, including identity, restore
  status, a rig's team and lead, following a handoff, reading a result and
  deciding inside a person's decision room. `rig mcp serve --http` serves an
  assistant on another machine, each caller acting as its own seat.
  ([#1831](https://github.com/mvschwarz/openrig/pull/1831),
  [#1835](https://github.com/mvschwarz/openrig/pull/1835),
  [#1842](https://github.com/mvschwarz/openrig/pull/1842),
  [#1853](https://github.com/mvschwarz/openrig/pull/1853),
  [#1860](https://github.com/mvschwarz/openrig/pull/1860),
  [#1596](https://github.com/mvschwarz/openrig/pull/1596), @pdurlej)
- `rig acp run <row>` hands a row's task to an ACP agent such as Hermes or
  OpenClaw; a new guide covers A2A agents.
  ([#1823](https://github.com/mvschwarz/openrig/pull/1823),
  [#1829](https://github.com/mvschwarz/openrig/pull/1829))
- Community harnesses can report, name and reopen conversations, with examples
  for Cursor, Hermes and OpenClaw.
  ([#1768](https://github.com/mvschwarz/openrig/pull/1768),
  [#1769](https://github.com/mvschwarz/openrig/pull/1769),
  [#1771](https://github.com/mvschwarz/openrig/pull/1771),
  [#1783](https://github.com/mvschwarz/openrig/pull/1783),
  [#1784](https://github.com/mvschwarz/openrig/pull/1784),
  [#1826](https://github.com/mvschwarz/openrig/pull/1826),
  [#1870](https://github.com/mvschwarz/openrig/pull/1870))

**Running a team**
- A daemon restart, such as an upgrade, picks up a managed compaction where it
  stopped. ([#1866](https://github.com/mvschwarz/openrig/pull/1866))
- `rig edge add` and `rig edge remove` change one edge on a running rig.
  ([#1733](https://github.com/mvschwarz/openrig/pull/1733),
  [#1746](https://github.com/mvschwarz/openrig/pull/1746))
- `rig up <spec> --name <rig>` runs one spec as several rigs.
  ([#1692](https://github.com/mvschwarz/openrig/pull/1692), @klueless-io)
- `rig watchdog update` retunes a job in place; the context watch takes token or
  percent thresholds. ([#1803](https://github.com/mvschwarz/openrig/pull/1803),
  @AdamWhitehurst) ([#1735](https://github.com/mvschwarz/openrig/pull/1735),
  @akushonkamen)
- `policies.claude_compaction.preparation_root` puts restore maps where seats
  may write. ([#1585](https://github.com/mvschwarz/openrig/pull/1585),
  @Aschenbath)
- Herdr: tiles come back after a Herdr restart (one over SSH needs reopening),
  `--session` picks a Herdr session, and the TUI's terminal button works over
  SSH. ([#1796](https://github.com/mvschwarz/openrig/pull/1796),
  [#1076](https://github.com/mvschwarz/openrig/pull/1076), @Aschenbath)
  ([#1748](https://github.com/mvschwarz/openrig/pull/1748))
- New seats get the daemon's `OPENRIG_DB` and `TMUX_TMPDIR`.
  ([#1812](https://github.com/mvschwarz/openrig/pull/1812))
- `rig setup --providers` is remembered (`provider.selected`), so the kernel
  starts seats only for the harnesses you chose.
  ([#1817](https://github.com/mvschwarz/openrig/pull/1817))
- Optional `daemon.db_conflict: stop` keeps a second daemon off a database
  another live daemon holds; the default still only warns.
  ([#1890](https://github.com/mvschwarz/openrig/pull/1890))
- `rig stream subscribe <seat>` and `rig stream read` give a seat bounded pages
  of the observations meant for it, and `rig stream show <id>` says what became
  of one. ([#1891](https://github.com/mvschwarz/openrig/pull/1891),
  [#1888](https://github.com/mvschwarz/openrig/pull/1888))
- Stream retention is on: items emitted after the upgrade are deleted after 30
  days, or beyond the newest 20,000, unless a record names them
  (`retention.stream_days`, `retention.stream_max_items`). History from before
  the upgrade is kept. ([#1891](https://github.com/mvschwarz/openrig/pull/1891),
  [#1897](https://github.com/mvschwarz/openrig/pull/1897))
- Off by default: once decisions are enabled, `rig project wake --decide` lets
  your intake seat route stream observations with one bounded typed decision
  each, and hands anything uncertain back to that seat.
  ([#1879](https://github.com/mvschwarz/openrig/pull/1879),
  [#1882](https://github.com/mvschwarz/openrig/pull/1882),
  [#1894](https://github.com/mvschwarz/openrig/pull/1894))

- Off by default since 0.6.12: with `bundle.services_enabled` on (`rig
  config set bundle.services_enabled true`), a bundle carries its Compose
  file, `rig bundle inspect` shows each service before anything runs, and
  `rig bundle install <bundle> --target <folder>` starts its services, then
  its seats, in that folder. In 0.7.1, `--plan --target` previews the
  services an install would run, the before-install view also names a Claude
  member's own agent, prompt and plugin folders, and the example
  secrets-manager team publishes Vault's port on the host's loopback only.
  Proven on Linux; not run on macOS.
  ([#1474](https://github.com/mvschwarz/openrig/pull/1474),
  [#1848](https://github.com/mvschwarz/openrig/pull/1848),
  [#1745](https://github.com/mvschwarz/openrig/pull/1745),
  [#1845](https://github.com/mvschwarz/openrig/pull/1845))

**Reliability**
- `rig daemon start` waits for a slow daemon instead of stopping it, and warns
  rather than fails when only a secondary listener, such as Tailscale's, can't
  be verified. ([#1716](https://github.com/mvschwarz/openrig/pull/1716),
  @dajiaohuang) ([#1743](https://github.com/mvschwarz/openrig/pull/1743),
  [#1793](https://github.com/mvschwarz/openrig/pull/1793))
- A Claude seat whose startup turn is refused reports its remaining startup
  context as owed; with an expired login, later startup inputs can still be
  submitted first (see Known issues).
  ([#1869](https://github.com/mvschwarz/openrig/pull/1869))
- On Ubuntu 22.04's tmux 3.2a, a closing session no longer sends the query that
  crashes tmux. ([#1755](https://github.com/mvschwarz/openrig/pull/1755))
- A rebuilt Codex seat keeps its narrower sandbox, and read-only Codex profiles
  launch. ([#1779](https://github.com/mvschwarz/openrig/pull/1779),
  [#1791](https://github.com/mvschwarz/openrig/pull/1791),
  [#1825](https://github.com/mvschwarz/openrig/pull/1825), @bradvin)
- Reminders and workflow keepalives survive a seat swap.
  ([#1777](https://github.com/mvschwarz/openrig/pull/1777),
  [#1782](https://github.com/mvschwarz/openrig/pull/1782))
- OpenRig's hooks run without Node on the seat's PATH.
  ([#1727](https://github.com/mvschwarz/openrig/pull/1727),
  [#1728](https://github.com/mvschwarz/openrig/pull/1728),
  [#1729](https://github.com/mvschwarz/openrig/pull/1729))
- After a daemon restart that can't see the seats' tmux server, running agents
  are no longer detached and relaunched beside themselves.
  ([#1906](https://github.com/mvschwarz/openrig/pull/1906))
- Provider credentials and the activity-hook token stay off tmux, shell and
  `env` command lines; @pr0xc3nt4ur1 first raised it in
  [#1360](https://github.com/mvschwarz/openrig/pull/1360).
  ([#1907](https://github.com/mvschwarz/openrig/pull/1907))
- An answer retried from Slack or Steering after an interrupted close is used
  once, and a replayed Slack reply stays absorbed.
  ([#1896](https://github.com/mvschwarz/openrig/pull/1896),
  [#1898](https://github.com/mvschwarz/openrig/pull/1898))
- One stuck row on a removed rig no longer stops the stuck sweep from flagging
  the rest, and stopped watchdog jobs release their old schedules.
  ([#1903](https://github.com/mvschwarz/openrig/pull/1903),
  [#1900](https://github.com/mvschwarz/openrig/pull/1900))
- Health diagnoses still list when an unrelated diagnosis row holds a malformed
  field. ([#1920](https://github.com/mvschwarz/openrig/pull/1920))
- Upgrading OpenRig no longer stops a working Codex seat at "Hooks need review".
  OpenRig can renew approval of its own Codex plugin during an upgrade when the
  prior approval exactly matches the previous shipped bundle, nothing is
  disabled, and the installed bytes match the shipped bundle. Explicit disables
  and unrelated hooks are preserved.
  ([#1948](https://github.com/mvschwarz/openrig/pull/1948))
- A seat waiting at a prompt that only its pane shows, such as a Codex approval
  prompt, is shown as needing attention, with its reason, in the seat view,
  `rig ps`, the compact JSON and the rig count.
  ([#1946](https://github.com/mvschwarz/openrig/pull/1946))
- From contributors: launch probe evidence
  ([#1499](https://github.com/mvschwarz/openrig/pull/1499), @Aschenbath);
  request IDs for creates and checked stops
  ([#1790](https://github.com/mvschwarz/openrig/pull/1790),
  [#1792](https://github.com/mvschwarz/openrig/pull/1792), @bradvin); faster
  cost history, ordered stream replay, kept web-UI drafts and guarded sends at
  Claude's MCP prompts ([#1756](https://github.com/mvschwarz/openrig/pull/1756),
  [#1757](https://github.com/mvschwarz/openrig/pull/1757),
  [#1758](https://github.com/mvschwarz/openrig/pull/1758),
  [#1864](https://github.com/mvschwarz/openrig/pull/1864),
  [#1865](https://github.com/mvschwarz/openrig/pull/1865), @Nikhi00718); a
  non-blocking preflight
  ([#1759](https://github.com/mvschwarz/openrig/pull/1759), @icey-zzz); clearer
  compact-plan output ([#1629](https://github.com/mvschwarz/openrig/pull/1629),
  @taljeri); exports keep culture files
  ([#1657](https://github.com/mvschwarz/openrig/pull/1657), @Totopo27); no flash
  in terminal views ([#1663](https://github.com/mvschwarz/openrig/pull/1663),
  @Vaishnavi220506); pod startup files for added seats
  ([#1701](https://github.com/mvschwarz/openrig/pull/1701), @AdamWhitehurst); Pi
  idle heartbeats ([#1702](https://github.com/mvschwarz/openrig/pull/1702),
  @okle100); the `rig ps` activity column
  ([#1614](https://github.com/mvschwarz/openrig/pull/1614),
  @shravansumanthanan); full workflow trails
  ([#1732](https://github.com/mvschwarz/openrig/pull/1732), @psbanka).

### Behaviour that changed

- `rig ps --nodes` separates every column with a space and adds an ATTN column
  before REASON; update scripts that read columns by position.
  ([#1780](https://github.com/mvschwarz/openrig/pull/1780),
  [#1876](https://github.com/mvschwarz/openrig/pull/1876))
- `rig queue show --json` drops `lastNudgeInputBox`, and send results no longer
  describe the input box.
  ([#1738](https://github.com/mvschwarz/openrig/pull/1738))
- `rig down` asks before stopping the rig you're in; without a terminal it stops
  nothing and prints the `--yes` command.
  ([#1838](https://github.com/mvschwarz/openrig/pull/1838))
- `rig up --plan` no longer starts a stopped daemon; it exits with
  `daemon_not_running`.
  ([#1836](https://github.com/mvschwarz/openrig/pull/1836))
- An urgent or critical row's wake starts with `Urgent (marked by …):`.
  ([#1770](https://github.com/mvschwarz/openrig/pull/1770))
- `rig provider moves` is back with a new job: filing and reading subscription
  move reports. It switches nothing.
  ([#1847](https://github.com/mvschwarz/openrig/pull/1847),
  [#1849](https://github.com/mvschwarz/openrig/pull/1849))
- `rig queue show` and `rig queue whoami` print human notices on stderr.
  ([#1808](https://github.com/mvschwarz/openrig/pull/1808))
- A seat joined with `rig attach` as an outside app stays attached through
  `rig down` and restore.
  ([#1827](https://github.com/mvschwarz/openrig/pull/1827),
  [#1834](https://github.com/mvschwarz/openrig/pull/1834))
- `rig send --dangerously-interact --reason` into a seat's input box stops and
  shows text already typed or pasted there, apart from suggestions, instead of
  pasting over it; clear it and retry, or pass `--type-without-checking`. Keys
  for a recognized native menu are sent as before.
  ([#1892](https://github.com/mvschwarz/openrig/pull/1892))
- `rig send` to a terminal seat types exactly your text, without the From/To
  lines, and queue wakes type nothing into it.
  ([#1100](https://github.com/mvschwarz/openrig/pull/1100))
- A stream body over 16 KiB is stored truncated and marked, and
  `rig stream list --after` from a pruned item returns `stream_cursor_expired`
  instead of an empty list.
  ([#1891](https://github.com/mvschwarz/openrig/pull/1891))
- A send held for a draft in the seat's input box reports
  `inputPhase: "not_reached"`, and a managed compaction prompt held that way
  counts as not sent. ([#1884](https://github.com/mvschwarz/openrig/pull/1884),
  [#1889](https://github.com/mvschwarz/openrig/pull/1889))

### Known issues

- **A new Claude agent's startup text can stay unsent in its input box.** Press
  Enter in its terminal.
- **Claude seats on a macOS native install can read as needing attention after a
  restore** ([#86](https://github.com/mvschwarz/openrig/issues/86)). Check the
  seat's terminal before acting on it.
- **A Slack channel-mapping change needs a daemon restart.** Don't use
  `rig slack disable` then `enable` for it, which marks waiting alerts as seen.
- **Ubuntu 22.04's tmux 3.2a:** the known crashing query is gone, but a narrower
  race remains. Prefer another tmux.
- **`rig daemon start` can take 20 to 40 seconds before its listener warning,**
  longer than the TUI's 30-second "restore everything" wait. On a slow host, run
  `rig daemon start` yourself first.
- **A Claude seat signed in with a long-lived token (`claude setup-token`) gets
  no usage reading.** The reader accepts only claude.ai subscription logins and
  reports `not_subscription_login` for any other.
- **Managed Claude launch requires `/usr/bin/env` support for `-0` and `-u`**
  (option support checked on GNU coreutils and macOS 15; BusyBox and older macOS
  unverified). Without the required option support, launch stops instead of
  falling back to credential-bearing command-line arguments.
- **In draft-aware mode, an agent's multi-line message to a Claude seat can
  remain unsubmitted when the paste changes Claude's footer hint.** OpenRig
  withholds Enter, leaving the text in the composer and later sends waiting.
  Observed on Claude 2.1.309 with both 0.7.0 and the 0.7.1 pre-cut build;
  [#14](https://github.com/mvschwarz/openrig/issues/14) remains open.
- **Prompt-looking text in a seat's recent output can be mistaken for an active
  approval prompt, so OpenRig can refuse sends and queue wakes even while the
  seat is working.** Inspect the current native prompt and the refusal before
  retrying; do not assume that waiting 15 seconds clears it.
- **`rig acp run --help` points to `reference/acp-agents.md`, which is not
  included in this release's reference context pack.** Read
  `daemon/docs/reference/acp-agents.md` inside the installed @openrig/cli
  package instead.
- **The shared-database check needs `lsof`.** #1763's warning that another live
  daemon is using the same database, and the optional
  `daemon.db_conflict: stop`, find that daemon with `lsof`. On a host without a
  working `lsof` (each lsof call times out after 1 s), the check is skipped
  without a message, so neither the warning nor the stop happens. The warning
  for a database outside `OPENRIG_HOME` doesn't depend on `lsof`.
- **Managed Claude restoration can require native approvals.** On a seat without
  bypass permissions, restoration can ask to read OpenRig files outside its
  working directory. In a representative `openrig-core` test on Claude Code
  2.1.309 (`acceptEdits`), the restore and audit completed after three one-time
  Read approvals (the restore marker, post-compaction instructions and
  refocusing skill) plus four approvals for read-only commands. Check the
  retained restore map and reported gaps before treating restoration as
  complete.
- **A managed Claude restore can remain owed without showing why delivery is
  delayed.** If a seat remains idle after compaction, inspect
  `rig compact <seat> --state` and its saved restore map. Before sending a
  manual restore request, reconcile the native conversation and pending state to
  avoid a duplicate; do not repeat `/compact` merely because the restore request
  has not arrived.
- **On Linux, workspaces containing very large checkout or build trees can cause
  severe daemon stalls and file-watch-limit failures.** The recursive
  proof-source watcher covers the workspace root. Keeping large checkout/build
  trees outside that root may reduce exposure; this mitigation has not yet been
  verified. ([#1813](https://github.com/mvschwarz/openrig/issues/1813))
- **A Claude startup with an expired login can still submit later startup inputs
  before noticing the refusal.** The packaged whats-new
  (`reference/whats-new.md`) overstates the hold behavior. Resolve the login and
  follow the seat's reported continuation guidance; this test did not verify
  recovery. ([#1869](https://github.com/mvschwarz/openrig/pull/1869))
- **On Claude Code 2.1.309, a seat configured with the model alias `haiku` and
  the plan permission answered on Sonnet in one observed run.** Configuring the
  full id `claude-haiku-5-5` gave a Haiku answer in the plan-mode follow-up.
- **A Cursor seat's startup is assisted.** It reports `attention_required` and
  needs one operator acknowledgement:
  `rig seat clear-attention <seat> --reason "<why>"`. This wasn't rechecked
  natively on 0.7.1. ([#1870](https://github.com/mvschwarz/openrig/pull/1870))
- **A resumed Codex seat can be misreported as not interactive when its header
  has scrolled off and its footer uses a multi-word model label such as GPT-6.1
  Sol medium; `rig up --existing` can then stop.** Reported on 0.7.0; the same
  recognition checks remain in 0.7.1.
  ([#1764](https://github.com/mvschwarz/openrig/issues/1764))
- **Cross-host queue creation can report failure after the row was created.** A
  `rig queue create --host` request can time out or return failure even though
  the destination host created the row. Check that host for the original row ID
  before retrying. If the row exists, do not create a replacement. If a retry is
  needed, reuse the same `--id` and payload; an unsuccessful read is not proof
  that the row is absent.
- **Automatic Codex hook approval needs OpenRig's plugin folder to match what
  shipped.** If `$OPENRIG_HOME/plugins/openrig-core` holds files that didn't
  ship, the Codex plugin still installs or upgrades, but OpenRig approves
  nothing itself: an existing approval stays as it was, and Codex's own hook
  review applies. On a restart without a version change, if a hook file or the
  plugin manifest there differs from what this version shipped, OpenRig doesn't
  install or upgrade its Codex plugin. On a version upgrade, OpenRig's managed
  refresh replaces an edited plugin file with the shipped one and keeps your
  edited copy under `$OPENRIG_HOME/backups/managed-refresh/`; after upgrading,
  inspect those backups and reapply any deliberate customization.
- **With `CODEX_HOME` set in a seat's environment,
  `rig seat restart --keep-conversation` can report that the resume was not
  proven and that nothing restarted, although the process actually restarted and
  resumed.** Inspect the seat's pane and native `/status` before retrying; a
  failed proof read is not proof that no restart occurred.
- **`rig provider switch` does not switch a seat's account in 0.7.1.** Its
  precheck can refuse an unknown target, and its execution path is not yet
  wired. The separate home-level Codex auth-switch/restart path is not this
  command.

### Credits

Thank you to everyone whose work is in this release: @Aschenbath, @bradvin,
@Nikhi00718, @AdamWhitehurst, @puniserv, @pdurlej, @klueless-io,
@shravansumanthanan, @taljeri, @Totopo27, @Vaishnavi220506, @okle100,
@dajiaohuang, @icey-zzz, @akushonkamen, @psbanka and @adampog, and to @lev-gpt,
@XVVH, @Kero-66, @pr0xc3nt4ur1, @VltrnOne, @BillyOutlast, @gogabrielordonez,
@geoff-dhango, @alexveli1, @aanestesia, @team-sudarshana, @oneandonlydean,
@t1m3fr33d0m, @smota and @z4cc, whose reports and ideas led to fixes here.

Thanks also to @george661, who reported
[#1710](https://github.com/mvschwarz/openrig/issues/1710) (partly addressed by
[#1721](https://github.com/mvschwarz/openrig/pull/1721)); @m3ac-AllbrittenJ, who
reported [#331](https://github.com/mvschwarz/openrig/issues/331) (partly
addressed by [#1801](https://github.com/mvschwarz/openrig/pull/1801)); @shintaii
and @gopinathrimc, who reported
[#27](https://github.com/mvschwarz/openrig/issues/27) (partly addressed by
[#1735](https://github.com/mvschwarz/openrig/pull/1735)); @kainne44 and
@bobbiejaxn, who reported [#81](https://github.com/mvschwarz/openrig/issues/81)
(partly addressed by [#1876](https://github.com/mvschwarz/openrig/pull/1876) and
[#1946](https://github.com/mvschwarz/openrig/pull/1946)); and @haichongfu and
@vadym-abstract-factory, who reported
[#14](https://github.com/mvschwarz/openrig/issues/14) (partly addressed by
[#1871](https://github.com/mvschwarz/openrig/pull/1871)).

## [0.7.0] - 2026-10-23

Published 2026-10-23 as `@openrig/cli@0.7.0`, built from the commit tagged
`v0.7.0` (`c99450f3`). This entry is its release notes.

0.7.0 makes a running team easier to live with. A person can set quiet hours
and modes ("asleep", "out of office") so routine questions wait until they're
back. Agents can pass a rig's name almost everywhere instead of looking up its
id. A machine that reboots brings its kernel back by itself, a rig with one
broken seat still restores the rest, and a busy daemon gets your request
instead of a refusal. Under the hood, the core got smaller and simpler, and a
long list of contributor fixes landed. The changes since 0.6.14:

### Before you upgrade

- Restart the daemon after installing (`npm install -g @openrig/cli@0.7.0`,
  then `rig daemon stop && rig daemon start`). Six database updates apply on
  its first start.
- If you pass accounts or API keys to new agents through tmux's global
  environment (`tmux set-environment -g …`), new agents no longer inherit it.
  Put the values in the seat's `env`, pass `rig up --env KEY=VALUE`, or keep the
  old behaviour with `rig config set terminal.inherit_tmux_environment true`.
  `rig setup` warns when it sees a custom tmux configuration. Running agents
  aren't affected.
- Startup replaces OpenRig's own plugin and skill files with 0.7.0's copies.
  It first copies each file it replaces under
  `$OPENRIG_HOME/backups/managed-refresh/` and logs where, whether or not you
  edited it: about 22 copies on the first start after upgrading from 0.6.14, so
  a copy doesn't mean you changed anything. If you did edit one, your change
  may stop working until you reapply it from the copy; the log line names the
  original file.
- If you write queue rows to another machine by its own id
  (`member@rig@<self-id>`), run `rig host doctor <alias>` once per host so the
  binding learns its address.
- If a script uses `rig provider moves`, change it: the command and its setting
  are gone (see "Behaviour that changed").

### What's new and fixed

Quiet hours and modes for the person:

- `rig gateway human quiet set <id> --daily HH:MM-HH:MM` (or `--until`) holds
  routine asks while the person is away and posts each one once when they're
  back. Escalations still go through
  ([#1584](https://github.com/mvschwarz/openrig/pull/1584),
  [#1606](https://github.com/mvschwarz/openrig/pull/1606),
  [#1649](https://github.com/mvschwarz/openrig/pull/1649),
  [#1720](https://github.com/mvschwarz/openrig/pull/1720)).
- `rig gateway human mode` saves and applies a person's modes, ends them on a
  schedule with `--until`, and reports what each one changed. Inside a mode's
  agreed "decision room", the agent that asked can record a delegated
  decision; permission prompts are never decided this way
  ([#1656](https://github.com/mvschwarz/openrig/pull/1656),
  [#1715](https://github.com/mvschwarz/openrig/pull/1715),
  [#1705](https://github.com/mvschwarz/openrig/pull/1705)).

Rig names everywhere:

- `archive`, `unarchive`, `release`, `shrink`, `expand`, `snapshot`, `export`,
  `restore --rig` and the matching MCP tools take a rig's name. A name two rigs
  share says so ([#1681](https://github.com/mvschwarz/openrig/pull/1681) and
  siblings, @Nikhi00718).

Restore and launch:

- After a reboot, the daemon restores a kernel whose seats are all detached
  ([#1081](https://github.com/mvschwarz/openrig/pull/1081), @haralez).
- A seat missing a startup file no longer blocks the whole rig's restore; the
  other seats come back
  ([#1696](https://github.com/mvschwarz/openrig/pull/1696)).
- Seats added to a running rig get its culture and startup files (rigs created
  on 0.7.0) ([#1632](https://github.com/mvschwarz/openrig/pull/1632)).
- `rig up --env` reaches every launch shape
  ([#1511](https://github.com/mvschwarz/openrig/pull/1511)).
- Before a new Claude agent's first startup message, OpenRig looks briefly (up
  to about five seconds) for Claude's input box, and keeps its checks on the
  submission. It doesn't guarantee delivery; see Known issues
  ([#1730](https://github.com/mvschwarz/openrig/pull/1730)).
- Codex seats that select `openrig-core` get its refocus and skills: OpenRig
  installs the plugin into Codex and, on a first install, trusts its own six
  hooks after checking their files, so a fresh Codex seat starts without
  Codex's hook review. The file check happens only when trust is granted: a
  later edit to the cached hook scripts keeps that trust, as with any hook
  trusted in Codex. The trust covers that Codex home, so your own Codex
  sessions there load the plugin too; its hooks do nothing outside an OpenRig
  seat. A plugin or hook you already disabled, or left untrusted, keeps your
  choice ([#1824](https://github.com/mvschwarz/openrig/pull/1824)).
- A new agent's first startup message says it's OpenRig's identity context, not
  a task, and a seat with nothing else to start with is asked to confirm its
  identity and wait for an assignment
  ([#1754](https://github.com/mvschwarz/openrig/pull/1754)).

Seeing what's happening:

- The TUI's agent table shows each seat's configured effort
  ([#1529](https://github.com/mvschwarz/openrig/pull/1529), @tianxingjian2406).
- `rig queue show --json` says why a wake didn't land
  ([#1555](https://github.com/mvschwarz/openrig/pull/1555), @1solomonwakhungu).
- A long-open TUI says when its build differs from the daemon's, and refreshes
  less often ([#1600](https://github.com/mvschwarz/openrig/pull/1600)).
- `rig ps --rig` and `--host --rig` report an unknown rig and filter correctly
  ([#1690](https://github.com/mvschwarz/openrig/pull/1690),
  [#1698](https://github.com/mvschwarz/openrig/pull/1698),
  [#1706](https://github.com/mvschwarz/openrig/pull/1706), @Nikhi00718).

Reliability:

- A busy daemon gets the real request; the CLI refuses only when it's confirmed
  down, and a timed-out write says its outcome is unknown
  ([#1650](https://github.com/mvschwarz/openrig/pull/1650)).
- `rig compact --cancel` stops a managed compaction that already sent
  `/compact`, with no daemon restart
  ([#1660](https://github.com/mvschwarz/openrig/pull/1660)).
- Watchdog deliveries are recorded as they happened, and repeated refusals at a
  prompt raise an alert
  ([#1713](https://github.com/mvschwarz/openrig/pull/1713)).
- Slack: a thread reply answers only a question posted before it, and a
  rejected message isn't re-posted
  ([#1568](https://github.com/mvschwarz/openrig/pull/1568),
  [#1703](https://github.com/mvschwarz/openrig/pull/1703), @Aschenbath).
- Team agents are asked for permission less often: 15 housekeeping commands no
  longer prompt ([#1665](https://github.com/mvschwarz/openrig/pull/1665)).

### Behaviour that changed

- New agents start from a clean environment, not tmux's global one (above)
  ([#1573](https://github.com/mvschwarz/openrig/pull/1573)).
- `rig provider moves` and `provider.subscription_moves` are removed; report a
  subscription move as a queue item instead. `rig slack verify` lost
  `--reason` and `--actor`
  ([#1672](https://github.com/mvschwarz/openrig/pull/1672),
  [#1674](https://github.com/mvschwarz/openrig/pull/1674)).
- A `done` close can't use `--closure-reason blocked_on`; use
  `rig queue block <id> --on <child>`
  ([#1704](https://github.com/mvschwarz/openrig/pull/1704), @Aschenbath).
- `rig setup` keeps 10,000 rows of tmux history, down from 50,000
  ([#1264](https://github.com/mvschwarz/openrig/pull/1264), @Quentin-M).
- `rig up --plan` waits as long as an apply. `rig seat restart`, and
  `policy permissions apply`, now ask for permission.
- Output shapes: `rig gateway human list` prints `availability`
  (`available|focus|away|off`); `rig attach` prints `Sender:`; a reused
  `deliveryId` no longer deduplicates a send.

### Known issues

- A new Claude agent's startup text can stay in its input box unsent. If a
  fresh Claude seat sits idle with text at its prompt, open its terminal and
  press Enter.
- The TUI's terminal button refuses inside a Herdr pane reached over SSH (also
  in 0.6.14). Start the TUI with
  `env -u SSH_CONNECTION -u SSH_CLIENT -u SSH_TTY rig tui`, or run
  `rig terminal open '<view>' --provider herdr`. A fix is on its way.
- Claude seats on a macOS native install can read as needing attention after a
  restore ([#86](https://github.com/mvschwarz/openrig/issues/86)). A fix is in
  progress and isn't in this release.
- A Slack channel-mapping change needs a daemon restart
  (`rig daemon stop && rig daemon start`). Don't use `rig slack disable` then
  `enable` for it: enabling marks any alerts waiting to post to Slack as
  already seen, so open exchanges miss them.
- Ubuntu 22.04's stock tmux 3.2a can crash its whole server when OpenRig checks
  a pane that has just closed, interrupting the other sessions on that server.
  Avoid tmux 3.2a for OpenRig; check your version with `tmux -V`. A replacement
  version has not been verified against this crash.

### Credits

Thank you to everyone whose work is in this release: @Nikhi00718, @Aschenbath,
@PROACTIVA-US, @jayhemnani9910, @rudycelekli, @markankamaransheogarat-sys,
@haralez, @tianxingjian2406, @1solomonwakhungu, @AdamWhitehurst, @Quentin-M,
@arxh80, @DeryFerd, @okle100, @zichen0116 and @13pgpg.

Tested on our own machines, and with first-time setups on Claude and on Codex,
before release. A first-time setup on a Mac wasn't completed.

## [0.6.14]

0.6.14 is the last planned release of the 0.6 line: a small set of stability
fixes on top of 0.6.13. A seat launched by an older OpenRig that refuses every
send for a missing tmux pane can now be repaired without losing its session, a
manual compaction keeps waiting while its preparation sits at an approval, `rig
ask --wake` refuses runtimes it can't wake, refocus finds notes without starting
the CLI once per ancestor, the docs open with a getting-started page for people,
an optional Mac check, off by default, can stop one account's `rig` commands
from reaching another account's daemon, and the inventory read behind `rig ps`
and TUI refreshes avoids a full event-log scan. It is built from the commit
tagged `v0.6.14`. The changes since 0.6.13:

### Before you upgrade

- Restart the daemon after upgrading the CLI (`rig daemon stop`, then `rig
  daemon start`). No migration runs. One setting is added,
  `transport.local_user_guard`, off by default, and `/healthz` gains an `euid`
  field ([#1566](https://github.com/mvschwarz/openrig/pull/1566)). From 0.6.12
  or earlier, 0.6.13's migration `117` runs first (and from 0.6.11 or earlier,
  0.6.12's twelve before it).
- Expect the bundled openrig-core plugin to go from 0.1.14 to 0.1.15, carrying
  refocus's own notes lookup
  ([#1563](https://github.com/mvschwarz/openrig/pull/1563)).
- Expect `rig ask --wake` to refuse a Pi, custom or unrecorded runtime before
  any wake starts. The CLI and the daemon both need 0.6.14 to catch every case
  ([#1561](https://github.com/mvschwarz/openrig/pull/1561)).
- Expect a manual `rig compact` to wait longer: its preparation has 180 seconds
  (was 120), and the request times out after 240 seconds (was 180)
  ([#1562](https://github.com/mvschwarz/openrig/pull/1562)).

### Highlights

- Repair a seat that refuses every send because an older OpenRig never
  recorded its tmux pane: `rig reconcile-session <seat> --repair-missing-pane
  --no-launch` fills only the missing pane and keeps the seat's session, resume
  token and history. It never adopts and records no event. It refuses, writing
  nothing, when the binding already has a pane, the session has more than one
  pane or window, the pane changes between its two looks, a seat operation is
  running, or typing protection is on; an older daemon refuses the request
  rather than adopting ([#1564](https://github.com/mvschwarz/openrig/pull/1564)).
- Keep a manual `rig compact` waiting when the seat's preparation stops at an
  ordinary approval. OpenRig never answers the approval; someone has to, inside
  the deadline ([#1562](https://github.com/mvschwarz/openrig/pull/1562)).
- Refuse `rig ask --wake` for a runtime it can't wake, instead of silently
  trying a Claude wake ([#1561](https://github.com/mvschwarz/openrig/pull/1561)).
- Resolve each ancestor's notes file inside refocus's trace instead of starting
  `rig scope resolve-notes` once per ancestor, which could use up the trace's
  time on a loaded machine
  ([#1563](https://github.com/mvschwarz/openrig/pull/1563)).
- Read fresh-launch fences through the existing node and type index in the
  fleet inventory read behind `rig ps` and each `rig tui` refresh. The query
  added in 0.6.13 scanned the whole event log, which on a long-lived install
  was slow whenever the database's pages weren't cached; it returns the same
  rows ([#1617](https://github.com/mvschwarz/openrig/pull/1617)).

### Off by default

- Add an optional Mac check, `transport.local_user_guard` (or
  `OPENRIG_TRANSPORT_LOCAL_USER_GUARD`), that makes the CLI refuse a local daemon
  another account runs when the daemon's `/healthz` report and two `ps` readings
  agree. Missing or disagreeing evidence, and an older daemon, keep today's
  behaviour; it isn't authentication. `/healthz` gains `euid` beside `pid`
  whether or not the check is on
  ([#1566](https://github.com/mvschwarz/openrig/pull/1566)).

### Guidance and docs

- Add a getting-started page for people, `docs/reference/quickstart.md`, with a
  glossary; make `getting-started.md` the setup reference for the agent doing
  the setup; lead the README's install section with the `rigs` skill; and show
  what OpenRig changes on your machine before you install
  ([#1565](https://github.com/mvschwarz/openrig/pull/1565)).
- Drop three finished items from the roadmap
  ([#1560](https://github.com/mvschwarz/openrig/pull/1560)).
- Name the missing-pane repair where people meet the problem. The send refusal
  "Managed pane identity unavailable or changed; no input written." now names
  `rig reconcile-session <seat> --repair-missing-pane --no-launch`. The
  compaction refusal for a protected seat with no recorded pane says both fixes
  refuse while typing protection is on, how to turn it off and back on with the
  person's agreement, and that plain reconcile adopts into a new session row.
  The as-built CLI reference and the `openrig-user` skill list
  `--repair-missing-pane`, `rig config --help` lists
  `transport.local_user_guard`, and `rig ask --help`'s exit codes cover the
  `--wake` refusals. Text and help only
  ([#1594](https://github.com/mvschwarz/openrig/pull/1594)).

### Dependency and install-script changes

- The README's skill and install-script commands, getting-started and the
  quickstart's example tag pin `v0.6.14`. No dependency changes.

### Known limitations

- The compaction and refocus fixes are tested without a native compaction or a
  loaded machine. Confirm a compaction by its restore request or the drop in
  context, and check that refocus showed the current work
  ([#1562](https://github.com/mvschwarz/openrig/pull/1562),
  [#1563](https://github.com/mvschwarz/openrig/pull/1563)).
- The pane repair refuses while typing protection is on; the send and
  compaction refusals say so, and protection goes off only if the person
  agrees. It covers a running launched seat whose pane was never recorded, and
  refuses others. A delivery held from before the repair can still refuse
  ([#1564](https://github.com/mvschwarz/openrig/pull/1564),
  [#1594](https://github.com/mvschwarz/openrig/pull/1594)).
- `rig context get reference/quickstart.md` doesn't resolve: the page ships
  under the package's `docs/reference/` but isn't in the reference context pack
  ([#1565](https://github.com/mvschwarz/openrig/pull/1565)).
- On a Mac with more than one user account, a second user's `rig` commands can
  reach the first user's daemon on its default port unless
  `transport.local_user_guard` is on. The check trusts the daemon's own report,
  identity can change between the check and the connection, and direct HTTP
  clients aren't covered ([#1566](https://github.com/mvschwarz/openrig/pull/1566)).
- 0.6.13's other limitations still apply.

## [0.6.13]

0.6.13 is the quick follow-up to 0.6.12: fixes found by running teams on it
every day, plus documentation. A Claude seat handed over in place waits for the
new Claude before its packet is typed, Slack recovers missed messages in mapped
channels, recent threads and relayed channels, Pi seats honour their reasoning
effort, an OMP seat can be retried after a provider hiccup, and an existing seat
can move to a new working folder. It is built from the commit tagged `v0.6.13`.
The changes since 0.6.12:

### Before you upgrade

- Restart the daemon after upgrading the CLI (`rig daemon stop`, then `rig
  daemon start`). Migration `117` runs on every upgrade: it adds an empty,
  Codex-only `provider_account_readings` table, which fills only with
  `provider.usage_windows` on (off by default) and then keeps each resolved
  Codex account's readings across a restart
  ([#1535](https://github.com/mvschwarz/openrig/pull/1535)). There is no
  migration `116`. From 0.6.11 or earlier, 0.6.12's twelve migrations run first.
- Expect the bundled openrig-core plugin to go from 0.1.13 to 0.1.14: generated
  Claude hook commands call the daemon's Node by its absolute path, and existing
  bare-`node` entries refresh automatically
  ([#1545](https://github.com/mvschwarz/openrig/pull/1545)).
- Expect a rig name containing a dot to be refused before anything launches,
  including when you add a member to an existing one or retry its first start,
  because tmux would rename the session
  ([#1500](https://github.com/mvschwarz/openrig/pull/1500)).
- Expect a Pi seat's `effort` to reach Pi as `--thinking` from its next managed
  launch, restore or handover
  ([#1528](https://github.com/mvschwarz/openrig/pull/1528)); managed Claude
  seats to receive `EDITOR`, `VISUAL`, `DISPLAY`, `XAUTHORITY` and an absolute
  `WAYLAND_DISPLAY` from their next launch
  ([#1546](https://github.com/mvschwarz/openrig/pull/1546)); and the shipped
  agent specs' role file to count as the seat's role after a fresh launch
  ([#1522](https://github.com/mvschwarz/openrig/pull/1522)).
- Expect `rig restore-check` to report caveats where it was green for hooks,
  still exiting 0 ([#1537](https://github.com/mvschwarz/openrig/pull/1537)), and
  Slack recovery to scan threads inside its seven-day window once from their
  root on the first start
  ([#1536](https://github.com/mvschwarz/openrig/pull/1536)).
- Expect new output, with nothing removed: a model line per seat after `rig ps
  --nodes`'s table ([#1493](https://github.com/mvschwarz/openrig/pull/1493)), an
  input-box note on `rig capture`'s stderr
  ([#1490](https://github.com/mvschwarz/openrig/pull/1490)), the
  `caller_cancelled` send refusal
  ([#1513](https://github.com/mvschwarz/openrig/pull/1513)), and JSON fields
  `modelObservation`, `inputBox`, `signIn`, the Codex restart report's gate
  fields and `/api/attention` update items
  ([#1508](https://github.com/mvschwarz/openrig/pull/1508),
  [#1502](https://github.com/mvschwarz/openrig/pull/1502),
  [#1054](https://github.com/mvschwarz/openrig/pull/1054)).

### Highlights

- Check a fresh in-place Claude handover's ready result against the current
  screen, so the packet waits for the successor instead of reaching a shell
  ([#1553](https://github.com/mvschwarz/openrig/pull/1553), part of
  [#1544](https://github.com/mvschwarz/openrig/issues/1544)).
- Recover Slack messages in the channel map's channels, replies in tracked
  threads whose root was posted or which closed in the last seven days, and
  channels a hub relays to a machine without its own connection; recovered
  replies land late and never answer a decision, and a rate limit holds its
  method across a restart
  ([#1536](https://github.com/mvschwarz/openrig/pull/1536),
  [#739](https://github.com/mvschwarz/openrig/issues/739)).
- Send a Pi seat's `effort` as `--thinking`, with `rig seat set-effort` and `rig
  seat effort` for Pi ([#1528](https://github.com/mvschwarz/openrig/pull/1528));
  let an OMP seat take an ordinary retry after a typed transient provider
  failure ([#1550](https://github.com/mvschwarz/openrig/pull/1550)).
- Add `rig seat set-cwd <seat> --cwd <absolute-path> --reason <text>` to save an
  existing seat's working folder for its next fresh launch or rebuild handover
  ([#1498](https://github.com/mvschwarz/openrig/pull/1498), finishing
  [#1154](https://github.com/mvschwarz/openrig/pull/1154)).
- Show the model each seat was last seen using in `rig ps --nodes`, `rig roster
  show` and `rig roster find`
  ([#1493](https://github.com/mvschwarz/openrig/pull/1493)).
- Type nothing later for a send whose caller went away before input started
  ([#1513](https://github.com/mvschwarz/openrig/pull/1513)); read Claude Code's
  MCP approval menu ([#1549](https://github.com/mvschwarz/openrig/pull/1549)),
  Codex's current folder-trust panel
  ([#1494](https://github.com/mvschwarz/openrig/pull/1494)) and a Codex pane's
  old menu above an empty composer
  ([#1548](https://github.com/mvschwarz/openrig/pull/1548)) correctly.
- Read Linux processes from `/proc` on a worker thread instead of forking `ps`
  ([#1385](https://github.com/mvschwarz/openrig/pull/1385)).

### Seats, launch and restore

- Prove a Claude launched through a wrapper script by its executable path
  ([#1540](https://github.com/mvschwarz/openrig/pull/1540)); clear a failed
  restore's warning after a ready fresh launch
  ([#1527](https://github.com/mvschwarz/openrig/pull/1527)); read a complete
  idle screen as idle through terminal repaints
  ([#1521](https://github.com/mvschwarz/openrig/pull/1521)).
- Name the Codex startup screen that stopped `rig seat restart
  --keep-conversation`
  ([#1502](https://github.com/mvschwarz/openrig/pull/1502)); print the Pi/OMP
  READY line once per ready transition
  ([#1401](https://github.com/mvschwarz/openrig/pull/1401)); and report a
  guidance block's real file in the node-detail API
  ([#1523](https://github.com/mvschwarz/openrig/pull/1523)).

### Sends, wakes and queue

- Send one message for a seat's parked rows that fall due in the same pass
  ([#1507](https://github.com/mvschwarz/openrig/pull/1507)); route a stuck-item
  finding on a person's item to the agent that closed it
  ([#1495](https://github.com/mvschwarz/openrig/pull/1495), finishing
  [#1177](https://github.com/mvschwarz/openrig/pull/1177)); and trim spaces in
  `rig queue list --state`
  ([#1501](https://github.com/mvschwarz/openrig/pull/1501)).

### Status, TUI and web UI

- Show a sign-in fact on each provider account row
  ([#1508](https://github.com/mvschwarz/openrig/pull/1508)); show open updates
  for a person in the TUI's Feed
  ([#1054](https://github.com/mvschwarz/openrig/pull/1054)); open a seat's
  terminal in the Herdr the shared TUI is viewed from, on Linux
  ([#1356](https://github.com/mvschwarz/openrig/pull/1356)); and show an aborted
  workflow as aborted in the web UI
  ([#1276](https://github.com/mvschwarz/openrig/pull/1276)).
- Keep a Codex account's last reading, its reset and its last observed
  exhaustion across a daemon restart, shown as history rather than a current
  reading, and show an expectation, never a reading, when a window's reset has
  passed ([#1535](https://github.com/mvschwarz/openrig/pull/1535)).

### Workflows, commands and messages

- Clear a redriven workflow's old completion time
  ([#1517](https://github.com/mvschwarz/openrig/pull/1517)); accept a rig name
  in `rig grow` and `rig remove`
  ([#1407](https://github.com/mvschwarz/openrig/pull/1407)); give working cmux
  remedies in `rig doctor`
  ([#1514](https://github.com/mvschwarz/openrig/pull/1514)) and real remedies
  for an edited projected file
  ([#1512](https://github.com/mvschwarz/openrig/pull/1512)); and print the
  daemon's message from `rig provider`
  ([#1510](https://github.com/mvschwarz/openrig/pull/1510)).

### Off by default

- Keep the refocus work packet off for both runtimes, and bound its fields when
  `OPENRIG_REFOCUS_WORK_PACKET=1` turns it on
  ([#1542](https://github.com/mvschwarz/openrig/pull/1542)).

### Guidance and docs

- Correct the README's machine effects
  ([#1510](https://github.com/mvschwarz/openrig/pull/1510)); say one working
  account is enough and list what starting OpenRig writes
  ([#1539](https://github.com/mvschwarz/openrig/pull/1539)); give a standard Mac
  user a user-local Node.js route and say what the registry's checks decide
  ([#1557](https://github.com/mvschwarz/openrig/pull/1557)); explain an adopted
  seat's restart refusal
  ([#1509](https://github.com/mvschwarz/openrig/pull/1509)) and comparing token
  use across machines ([#1505](https://github.com/mvschwarz/openrig/pull/1505));
  and list the community-built Rig HQ viewer
  ([#1515](https://github.com/mvschwarz/openrig/pull/1515)).

### Dependency and install-script changes

- End the one-line installer with `INSTALLED, SETUP NOT COMPLETE` when `rig
  setup` isn't ready, keeping setup's exit status
  ([#1547](https://github.com/mvschwarz/openrig/pull/1547)).

### Tests and repository checks

- Tie managed `/compact` and parked refocus to their hook effects in tests
  ([#1538](https://github.com/mvschwarz/openrig/pull/1538)); remove a test
  fixture's calendar expiry
  ([#1559](https://github.com/mvschwarz/openrig/pull/1559)); and carry 0.6.12's
  versions and release text onto development main
  ([#1558](https://github.com/mvschwarz/openrig/pull/1558)).

### Known limitations

- A fresh in-place Claude handover can still report ready early when the screen,
  pane or process can't be read or proven
  ([#1553](https://github.com/mvschwarz/openrig/pull/1553)).
- Slack recovery doesn't catch up older open threads, doesn't prune its thread
  coverage file yet, and one Slack app across machines hasn't run on two real
  machines ([#1536](https://github.com/mvschwarz/openrig/pull/1536),
  [#1436](https://github.com/mvschwarz/openrig/pull/1436)).
- Managed compaction's 600-character budget rests on one comparison, nothing
  confirms compaction ran, two hook runs for one seat aren't serialized, and the
  plugin's manifest hooks still call bare `node`
  ([#1483](https://github.com/mvschwarz/openrig/pull/1483),
  [#1344](https://github.com/mvschwarz/openrig/pull/1344),
  [#1475](https://github.com/mvschwarz/openrig/pull/1475),
  [#1545](https://github.com/mvschwarz/openrig/pull/1545)).
- `rig seat set-cwd` checks the new folder once, and background work can use it
  before you switch ([#1498](https://github.com/mvschwarz/openrig/pull/1498)).
- `rig policy current` and plain `rig ps` don't show a policy stored with
  `--seat` ([#1285](https://github.com/mvschwarz/openrig/pull/1285)); `rig up
  --env` isn't forwarded for flat-node specs or v1 bundles
  ([#1294](https://github.com/mvschwarz/openrig/pull/1294)); the draft-aware
  guard can delay other work for a seat
  ([#1481](https://github.com/mvschwarz/openrig/pull/1481)).
- On a Mac with more than one user account, a second user's `rig` commands can
  reach the first user's daemon on its default port; this release doesn't change
  that.
- Managed compaction, refocus after a compaction and snapshot restore behave as
  in 0.6.12, and 0.6.12's other carried limitations still apply
  ([#1483](https://github.com/mvschwarz/openrig/pull/1483)).

## [0.6.12]

0.6.12 is a fix release about recovery and everyday operation, most of it from
the community. Restore brings back what you left running and leaves down what
you stopped, a slow Claude start ends as needing attention instead of failed,
managed compaction sends a `/compact` short enough to run again, Claude seats
load the hooks OpenRig ships for them, and you can set one seat's reasoning
effort, give a team environment variables in its spec, change a seat's
permission policy in place, launch a rig by name and read what each seat
reports it costs. It is built from the commit tagged `v0.6.12`. The changes
since 0.6.11:

### Before you upgrade

- Restart the daemon after upgrading the CLI (`rig daemon stop`, then `rig
  daemon start`). Twelve migrations run on the first start, whatever you use:
  `100` typing guard modes
  ([#1481](https://github.com/mvschwarz/openrig/pull/1481)), `104`
  `nodes.effort_choice` ([#1209](https://github.com/mvschwarz/openrig/pull/1209)),
  `105` Claude cost columns on `usage_samples`
  ([#1233](https://github.com/mvschwarz/openrig/pull/1233)), `107` and `108` Pi
  usage tables ([#1237](https://github.com/mvschwarz/openrig/pull/1237),
  [#1244](https://github.com/mvschwarz/openrig/pull/1244)), `109` the mode
  store's index per category
  ([#1274](https://github.com/mvschwarz/openrig/pull/1274)), `110`
  `workflow_instances.scope_json`
  ([#1273](https://github.com/mvschwarz/openrig/pull/1273)), `111`
  `rigs.env_json` and `nodes.env_json`
  ([#1294](https://github.com/mvschwarz/openrig/pull/1294)), `112` two indexes
  for recent queue activity, about 10 to 12 MB on a long-running install
  ([#1326](https://github.com/mvschwarz/openrig/pull/1326)), `113`
  `applied_launch_observations.daemon_opt_out`
  ([#1371](https://github.com/mvschwarz/openrig/pull/1371)), `114`
  `sessions.agent_app` ([#1392](https://github.com/mvschwarz/openrig/pull/1392))
  and `115` the Slack thread map keyed by channel and thread timestamp
  ([#1436](https://github.com/mvschwarz/openrig/pull/1436)). There are no
  migrations `102` or `106`.
- Expect Claude seats whose plugins include `openrig-core` to run its hooks
  (activity relay, compaction save and restore, refocus) from their next
  launch, restore or handover: they start with `CLAUDE_CODE_PLUGIN_DIRS` set,
  which needs Claude Code 2.1.280 or later. openrig-core goes from 0.1.9 to
  0.1.13 ([#1344](https://github.com/mvschwarz/openrig/pull/1344)). The refocus
  hook may take up to 60 seconds instead of 5
  ([#1475](https://github.com/mvschwarz/openrig/pull/1475)).
- Expect `rig start --last` to leave down a rig you stopped on purpose with
  `rig down` or `rig seat stop`, and to print how to bring it back; `--json`
  carries `keptDown`
  ([#1238](https://github.com/mvschwarz/openrig/pull/1238)). After `rig down`,
  `rig ps` reads the rig `stopped`
  ([#1254](https://github.com/mvschwarz/openrig/pull/1254)) and the restore
  hint is `rig up '<name>' --existing`
  ([#1425](https://github.com/mvschwarz/openrig/pull/1425)).
- Expect an ordinary terminal seat to relaunch fresh on restore and re-run its
  startup actions; a missing required startup file for such a seat blocks the
  whole restore before anything launches
  ([#1328](https://github.com/mvschwarz/openrig/pull/1328)). Expect restore to
  stop a seat whose current runtime differs from its snapshot's, before
  launch ([#1190](https://github.com/mvschwarz/openrig/pull/1190)).
- Expect a restored Claude seat that's slow to draw its screen to be watched
  for up to `runtime.readiness_timeout_seconds` and then end
  `attention_required` with its pane and token kept, not `failed`, so a restore
  can take longer ([#1359](https://github.com/mvschwarz/openrig/pull/1359)).
  "Returned to a shell" now means the process tree shows an idle shell
  ([#1357](https://github.com/mvschwarz/openrig/pull/1357),
  [#1395](https://github.com/mvschwarz/openrig/pull/1395),
  [#1373](https://github.com/mvschwarz/openrig/pull/1373),
  [#1364](https://github.com/mvschwarz/openrig/pull/1364)), and a Pi or OMP
  seat at a bare shell reads `attention_required`
  ([#1391](https://github.com/mvschwarz/openrig/pull/1391)).
- Expect a send to a pane in tmux copy or view mode to leave the mode and
  deliver, or be refused with `pane_in_mode` (HTTP 409) with no text typed
  ([#912](https://github.com/mvschwarz/openrig/pull/912)). Expect `rig send
  --dangerously-interact` to type exactly the bytes and keys given, adding
  Enter only for a complete answer staged in a recognised Claude Code or
  Codex input box ([#1366](https://github.com/mvschwarz/openrig/pull/1366)).
- Expect managed `/compact` to be at most 600 characters and sent only to an
  idle seat, with a separate `compact` result (`submitted, unconfirmed`,
  `uncertain`, `not sent`) in `rig compact` and `--state`. `rig compact` exits
  1 (was 2) for `pane_unknown_protected`, and `rig send` exits 1 with HTTP 409
  (was 2 with 500) when a write throws without a code
  ([#1483](https://github.com/mvschwarz/openrig/pull/1483)).
- Expect exit 1 and HTTP 400, not exit 2 and 500, for eleven client-fixable
  `rig queue update` refusals
  ([#1319](https://github.com/mvschwarz/openrig/pull/1319)); exit 1 from `rig
  ask` for an unknown or ambiguous rig
  ([#1202](https://github.com/mvschwarz/openrig/pull/1202)); and up to 120
  seconds of waiting in `rig add`, single-seat `rig launch` and `rig launch
  --seats` ([#1287](https://github.com/mvschwarz/openrig/pull/1287),
  [#1271](https://github.com/mvschwarz/openrig/pull/1271)).
- Expect a runtime `--version` check to give up after 30 seconds: daemon start
  no longer hangs on it, `rig bootstrap` blocks on a runtime that fails or
  times out its check ([#1211](https://github.com/mvschwarz/openrig/pull/1211)),
  and `rig up`'s preflight fails a Claude, Codex or OMP check that doesn't
  answer (a warning for Pi)
  ([#1301](https://github.com/mvschwarz/openrig/pull/1301)).
- Expect `login_required` only for Claude's current login refusal, not for the
  "Not logged in" footer alone
  ([#1417](https://github.com/mvschwarz/openrig/pull/1417)); the `fable` alias
  to name `claude-fable-5-1`, with `[1m]` set aside when comparing
  ([#1482](https://github.com/mvschwarz/openrig/pull/1482)); and pinned Pi
  seats to be checked, accepting a `:high`-style thinking suffix
  ([#1349](https://github.com/mvschwarz/openrig/pull/1349),
  [#1403](https://github.com/mvschwarz/openrig/pull/1403)).
- Expect a custom permission policy saved with CRLF line endings to take
  effect at the next launch or restore instead of falling back to the floor
  ([#1402](https://github.com/mvschwarz/openrig/pull/1402)).
- Expect `rig bundle create` to refuse harness login files, and an existing
  archive holding one without a record to fail verify, unpack and install
  ([#1488](https://github.com/mvschwarz/openrig/pull/1488)).
- Expect `rig scope mission create` to write `status: planned`
  ([#1289](https://github.com/mvschwarz/openrig/pull/1289)), and `--workspace
  <project>` to create and read missions under the project's declared
  `missions.root` ([#1430](https://github.com/mvschwarz/openrig/pull/1430)).
- Expect the daemon to run tmux without `/bin/sh` on Linux and macOS
  (`OPENRIG_TMUX_SHELL=1` keeps the old path)
  ([#1241](https://github.com/mvschwarz/openrig/pull/1241)), and to write
  Codex's `config.toml` only when a Codex seat exists or launches
  ([#1297](https://github.com/mvschwarz/openrig/pull/1297)).
- Expect a person's new message in a rig's own mapped Slack channel to reach
  that rig's representative, and seat posts to name the machine
  ([#1436](https://github.com/mvschwarz/openrig/pull/1436)); the Slack manifest
  adds the `users:read` scope
  ([#1433](https://github.com/mvschwarz/openrig/pull/1433)).
- Expect `rig remove` and `rig shrink` to keep a seat that receives work while
  stopping (409, with the work listed) unless `--fallback` takes it
  ([#1459](https://github.com/mvschwarz/openrig/pull/1459)), and a stale `rig
  unclaim` to be refused with `session_not_current`
  ([#1379](https://github.com/mvschwarz/openrig/pull/1379)).
- Read `Typing guard: on (hold)` in `rig seat status` for hold; its JSON's
  `desired` and `effective` now mean hold only
  ([#1481](https://github.com/mvschwarz/openrig/pull/1481)).
- Read lower `rig usage top` figures where a seat changed conversation or a
  window reset ([#1348](https://github.com/mvschwarz/openrig/pull/1348),
  [#1473](https://github.com/mvschwarz/openrig/pull/1473)), and execution-view
  rows bound to a mission by their exact `mission:` tag
  ([#1304](https://github.com/mvschwarz/openrig/pull/1304)) or a slice by its
  SPEC `id:` ([#1331](https://github.com/mvschwarz/openrig/pull/1331)).

### Highlights

- Launch a rig by name: `rig launch <rig>` takes a name or an ID, and a name
  two active rigs share stops with `rig_ambiguous`
  ([#1312](https://github.com/mvschwarz/openrig/pull/1312)).
- Set one seat's reasoning effort with `rig seat set-effort <seat> --effort
  <level> --reason "<why>"` (or `--clear`), used at its next launch, restore,
  handover or in-place restart, and read it four ways with `rig seat effort`
  ([#1209](https://github.com/mvschwarz/openrig/pull/1209)).
- Change an existing seat's permission policy with `rig policy apply <policy>
  --seat <seat> --reason "<why>"`
  ([#1285](https://github.com/mvschwarz/openrig/pull/1285)).
- Give a team environment variables with `env:` on the rig and members in
  `rig.yaml`, or for one launch with `rig up <spec> --env KEY=VALUE`; the
  values aren't secret ([#1294](https://github.com/mvschwarz/openrig/pull/1294)).
- Keep a Codex fork's startup context when its new conversation ID arrives
  late, with `rig seat continue` to deliver it once
  ([#1438](https://github.com/mvschwarz/openrig/pull/1438)), and complete a
  handover to a Codex fork with the ID pending
  ([#1216](https://github.com/mvschwarz/openrig/pull/1216)).
- Correct a row's subject with `rig queue update <id> --summary` alone
  ([#1270](https://github.com/mvschwarz/openrig/pull/1270)), store an outcome
  with `--resolution` on a close
  ([#1292](https://github.com/mvschwarz/openrig/pull/1292)), and read how a row
  ended in `rig queue show <id> --full`'s `closingTransition`
  ([#1290](https://github.com/mvschwarz/openrig/pull/1290)).
- Hand work to the team from an agent with no shell through five queue tools
  on `rig mcp serve` ([#1441](https://github.com/mvschwarz/openrig/pull/1441)).
- Read what each seat reports it costs with `rig usage cost`, and the same on
  the TUI's System → Cost page; a missing figure is never $0
  ([#1233](https://github.com/mvschwarz/openrig/pull/1233),
  [#1261](https://github.com/mvschwarz/openrig/pull/1261)).
- Start the CLI faster: it loads only the command being run
  ([#1380](https://github.com/mvschwarz/openrig/pull/1380)). The daemon runs
  tmux without a shell, batches transcript captures, skips unchanged
  terminals and reads the queue with far fewer queries
  ([#1241](https://github.com/mvschwarz/openrig/pull/1241),
  [#1242](https://github.com/mvschwarz/openrig/pull/1242),
  [#1262](https://github.com/mvschwarz/openrig/pull/1262),
  [#1263](https://github.com/mvschwarz/openrig/pull/1263),
  [#1326](https://github.com/mvschwarz/openrig/pull/1326),
  [#1369](https://github.com/mvschwarz/openrig/pull/1369),
  [#1384](https://github.com/mvschwarz/openrig/pull/1384),
  [#1389](https://github.com/mvschwarz/openrig/pull/1389)).

### Seats, launch and restore

- Recover a seat whose startup failed for a recoverable reason on its next
  successful send or capture
  ([#1236](https://github.com/mvschwarz/openrig/pull/1236)); keep a periodic
  snapshot taken during `rig down` from replacing the pre-down one
  ([#1147](https://github.com/mvschwarz/openrig/pull/1147)); ignore a context
  reading taken before a seat changed when compacting
  ([#1365](https://github.com/mvschwarz/openrig/pull/1365)); and launch Claude
  sessions with `idleCompaction: false` while managed compaction is on
  ([#1282](https://github.com/mvschwarz/openrig/pull/1282)).
- Say which check a failed process-lineage check found
  ([#1398](https://github.com/mvschwarz/openrig/pull/1398)); retry a staged
  Claude startup prompt twice and recognise more footers
  ([#1295](https://github.com/mvschwarz/openrig/pull/1295)); pass
  `TERM_PROGRAM` to managed Claude seats so Shift+Enter inserts a newline
  ([#1399](https://github.com/mvschwarz/openrig/pull/1399)); and keep
  `--no-daemon` in the printed Codex resume command
  ([#1371](https://github.com/mvschwarz/openrig/pull/1371)).
- Log why a Codex resume token wasn't captured
  ([#1284](https://github.com/mvschwarz/openrig/pull/1284)); write
  `rig seat set-resume-token` to the latest session after a clock change
  ([#1204](https://github.com/mvschwarz/openrig/pull/1204)); and name the live
  older session in `rig seat clean`'s advice
  ([#1206](https://github.com/mvschwarz/openrig/pull/1206)).
- Leave a non-object `.claude/settings.local.json` or `.mcp.json` untouched
  with a warning ([#1311](https://github.com/mvschwarz/openrig/pull/1311)); stop
  rewriting a Claude seat's settings when its status line is in place
  ([#1286](https://github.com/mvschwarz/openrig/pull/1286)); replace a
  read-only collector copy by rename
  ([#1251](https://github.com/mvschwarz/openrig/pull/1251)); and remove the
  launch script with `/bin/rm` or the shell's `rm`
  ([#1310](https://github.com/mvschwarz/openrig/pull/1310)).
- Warn in `daemon.log` when an isolated `OPENRIG_HOME` still carries the real
  `HOME` or `CODEX_HOME` ([#1299](https://github.com/mvschwarz/openrig/pull/1299));
  find Codex sign-in files in the real home when `HOME` is unset
  ([#1418](https://github.com/mvschwarz/openrig/pull/1418)); and treat an empty
  `OPENRIG_HOME` as unset in the TUI socket, terminal token and `rig
  crash-cart` ([#1470](https://github.com/mvschwarz/openrig/pull/1470)).
- Catch up an OMP seat's history past 1 MiB over its RPC protocol v2
  ([#1279](https://github.com/mvschwarz/openrig/pull/1279)); show the first
  usable error field for a failed Pi or OMP turn
  ([#1208](https://github.com/mvschwarz/openrig/pull/1208)); resolve `rig
  bootstrap` and `rig requirements` spec paths from your folder
  ([#1213](https://github.com/mvschwarz/openrig/pull/1213)); add `detail` to a
  failed `rig create --json`
  ([#1378](https://github.com/mvschwarz/openrig/pull/1378)); and add `rig status
  --json` ([#1291](https://github.com/mvschwarz/openrig/pull/1291)).
- OpenRig 0.6.12 adds `rig community-harness list` for installed
  community-harness presets, showing their maintainer and declared limits.
  These harnesses are not tested by OpenRig. Support is launch-only: no resume
  or fork, no resource projection or startup-file delivery, and identity
  remains unconfirmed. A quiet screen is not proof that the seat is idle
  ([#1392](https://github.com/mvschwarz/openrig/pull/1392),
  [#1518](https://github.com/mvschwarz/openrig/pull/1518)).

### Sends, wakes and queue

- Recognise Codex's `»` prompt in input boxes
  ([#635](https://github.com/mvschwarz/openrig/pull/635)) and in `rig send
  --verify` ([#1220](https://github.com/mvschwarz/openrig/pull/1220)), and read
  a Codex seat as needing a person only when a real prompt shows
  ([#943](https://github.com/mvschwarz/openrig/pull/943)).
- Keep a held-back wake from using up a one-shot park timer
  ([#1222](https://github.com/mvschwarz/openrig/pull/1222)); stop a watchdog
  retired mid-check from delivering
  ([#1325](https://github.com/mvschwarz/openrig/pull/1325)) while recording its
  last attempt ([#1439](https://github.com/mvschwarz/openrig/pull/1439)); keep
  a blocker's next wake when it changes mid-send
  ([#1435](https://github.com/mvschwarz/openrig/pull/1435)); and mark a row
  served by its owner's own reminder `servedByOwnReminder`
  ([#1424](https://github.com/mvschwarz/openrig/pull/1424)).
- Point an unverifiable `handed_off_to` close at `rig queue handoff` and flag a
  self-targeted close ([#1358](https://github.com/mvschwarz/openrig/pull/1358));
  stamp a cross-host handoff's close with the sender's identity
  ([#1333](https://github.com/mvschwarz/openrig/pull/1333)); absorb an inbox
  entry in one transaction
  ([#1451](https://github.com/mvschwarz/openrig/pull/1451)); and say to register
  a person when none is
  ([#1219](https://github.com/mvschwarz/openrig/pull/1219)).
- Say `--summary` is a row's subject in help, warnings and skills
  ([#1354](https://github.com/mvschwarz/openrig/pull/1354)), add it to the reply
  hint ([#1355](https://github.com/mvschwarz/openrig/pull/1355)), and show a
  body's first line in the TUI's RECENT when a row has no summary
  ([#1393](https://github.com/mvschwarz/openrig/pull/1393)).

### Status, transcripts and TUI

- Say activity is unknown when `rig capture --lines` cut lines
  ([#1226](https://github.com/mvschwarz/openrig/pull/1226)); note when a `rig
  ps` context filter needs `--nodes`
  ([#1437](https://github.com/mvschwarz/openrig/pull/1437)); stop a stopped
  seat's transcript capture and keep its transcript readable
  ([#1281](https://github.com/mvschwarz/openrig/pull/1281)); report a quiet
  pane as `capture_unchanged`
  ([#1262](https://github.com/mvschwarz/openrig/pull/1262)); and keep the first
  line in `rig transcript --tail`
  ([#1227](https://github.com/mvschwarz/openrig/pull/1227)).
- Label the TUI's proof count `accepted` or `paired`
  ([#1288](https://github.com/mvschwarz/openrig/pull/1288)); keep TUI helpers
  working after the start folder is deleted
  ([#1485](https://github.com/mvschwarz/openrig/pull/1485)); send the window
  width with terminal previews
  ([#1205](https://github.com/mvschwarz/openrig/pull/1205)); find headings with
  combining marks ([#1471](https://github.com/mvschwarz/openrig/pull/1471));
  stop the Help list at its end
  ([#1469](https://github.com/mvschwarz/openrig/pull/1469)); ignore sideways
  swipes ([#1458](https://github.com/mvschwarz/openrig/pull/1458)); and keep
  emoji whole in TUI rows
  ([#1453](https://github.com/mvschwarz/openrig/pull/1453)) and web UI log
  previews ([#1454](https://github.com/mvschwarz/openrig/pull/1454)).
- Read an IPv6 HTTP host as reachable in `GET /api/hosts`
  ([#1457](https://github.com/mvschwarz/openrig/pull/1457)), and take
  `?replay=0|<n>|all` on `GET /api/events`
  ([#1387](https://github.com/mvschwarz/openrig/pull/1387)).

### Workflows, scope and proof

- Stamp `--project`, `--mission`, `--slice` and `--tags` on a workflow's
  packets ([#1273](https://github.com/mvschwarz/openrig/pull/1273)); resolve a
  `member@{rig}` target against the bound rig
  ([#1293](https://github.com/mvschwarz/openrig/pull/1293)); and pick up a
  workflow spec restored with an older modification time
  ([#1363](https://github.com/mvschwarz/openrig/pull/1363)).
- Show a slice parked on an `external:` gate as a waiting lane
  ([#1303](https://github.com/mvschwarz/openrig/pull/1303)); show a `merged:`
  report on the merged rung
  ([#1302](https://github.com/mvschwarz/openrig/pull/1302)); and resolve a
  dependency by a sibling's SPEC `id:`
  ([#1372](https://github.com/mvschwarz/openrig/pull/1372)).
- Read CRLF files like Unix ones in SPEC intents
  ([#1316](https://github.com/mvschwarz/openrig/pull/1316)), checkbox blocks
  ([#1315](https://github.com/mvschwarz/openrig/pull/1315)), `PROGRESS.md`
  ([#1314](https://github.com/mvschwarz/openrig/pull/1314)) and artifact-pool
  reads ([#1322](https://github.com/mvschwarz/openrig/pull/1322)); read folded
  evidence ([#1461](https://github.com/mvschwarz/openrig/pull/1461)) and `1)`
  mini-requirements ([#1460](https://github.com/mvschwarz/openrig/pull/1460))
  in the Scopes view; and refuse a scope-audit mission outside the slices root
  ([#1221](https://github.com/mvschwarz/openrig/pull/1221)).
- Keep a saved mode and a posture side by side, with `rig mode unset
  --category` ([#1274](https://github.com/mvschwarz/openrig/pull/1274)); read
  an unusable preview answer as unknown
  ([#1283](https://github.com/mvschwarz/openrig/pull/1283)); and mark the mode
  fields nothing acts on
  ([#1307](https://github.com/mvschwarz/openrig/pull/1307)).

### Usage, Slack and notifications

- Say when a `rig usage series`
  ([#1305](https://github.com/mvschwarz/openrig/pull/1305)) or `rig bundle
  history` ([#1306](https://github.com/mvschwarz/openrig/pull/1306)) bound
  isn't a date.
- Relay Slack channels across machines with `forwardChannels`
  ([#1436](https://github.com/mvschwarz/openrig/pull/1436)); deliver named bots
  to one seat with `botInbox`
  ([#1433](https://github.com/mvschwarz/openrig/pull/1433)); show a person the
  gate's question, not the agent packet
  ([#1143](https://github.com/mvschwarz/openrig/pull/1143)), even with long
  tags ([#1240](https://github.com/mvschwarz/openrig/pull/1240)); thread
  follow-ups to button answers and resolved reactions
  ([#1228](https://github.com/mvschwarz/openrig/pull/1228)); and say how to
  paste the manifest ([#1207](https://github.com/mvschwarz/openrig/pull/1207)).
- Deliver non-ASCII ntfy titles
  ([#1317](https://github.com/mvschwarz/openrig/pull/1317)), and keep emoji
  whole in shortened notification bodies, slice stories and `rig ask`
  excerpts ([#1472](https://github.com/mvschwarz/openrig/pull/1472)).

### Bundles, specs, packs and requests

- Keep a member's `mechanic` through bundling
  ([#1464](https://github.com/mvschwarz/openrig/pull/1464)); report a blank
  spec list item as a validation error
  ([#1318](https://github.com/mvschwarz/openrig/pull/1318)); read a bare agent
  profile key as empty ([#1320](https://github.com/mvschwarz/openrig/pull/1320));
  accept `..` inside a file name in context packs
  ([#1234](https://github.com/mvschwarz/openrig/pull/1234)) and agent images
  ([#1465](https://github.com/mvschwarz/openrig/pull/1465)); read an empty
  Compose `ps` as no services
  ([#1452](https://github.com/mvschwarz/openrig/pull/1452)); and report bytes
  from macOS's rsync in `rig file copy`
  ([#1232](https://github.com/mvschwarz/openrig/pull/1232)).
- Answer a `null` JSON body with 400
  ([#1342](https://github.com/mvschwarz/openrig/pull/1342)) and an oversized
  limit with 400 ([#1456](https://github.com/mvschwarz/openrig/pull/1456));
  match chat search literally
  ([#1455](https://github.com/mvschwarz/openrig/pull/1455)); fix `rig restore`'s
  hint ([#1466](https://github.com/mvschwarz/openrig/pull/1466)); warn about a
  misread watchdog cadence
  ([#1463](https://github.com/mvschwarz/openrig/pull/1463)); and forward `--full`
  in `rig whoami --host`
  ([#1231](https://github.com/mvschwarz/openrig/pull/1231)).

### Off by default

- `output.compact` now also shortens `rig queue show` and `rig queue
  transitions` (`rig queue transitions --full` is new)
  ([#1224](https://github.com/mvschwarz/openrig/pull/1224)) and bounds `rig
  whoami --json` peers to the new `output.whoami_peers` (default 8;
  `--all-peers` lists all) ([#1225](https://github.com/mvschwarz/openrig/pull/1225),
  [#1248](https://github.com/mvschwarz/openrig/pull/1248)).
- `provider.usage_windows` now also shows Claude's windows, with `--provider
  codex|claude` ([#1197](https://github.com/mvschwarz/openrig/pull/1197)), each
  seat's configured account
  ([#1235](https://github.com/mvschwarz/openrig/pull/1235)) and every
  registered machine's windows with `--all-hosts` or `--hosts`
  ([#1246](https://github.com/mvschwarz/openrig/pull/1246)); the TUI's System →
  Usage and Usage · all hosts pages read them
  ([#1243](https://github.com/mvschwarz/openrig/pull/1243),
  [#1259](https://github.com/mvschwarz/openrig/pull/1259)). A Claude account's
  current availability always reads `unknown`
  ([#1504](https://github.com/mvschwarz/openrig/pull/1504)).
- Add `usage.pi_cost_facts` and `usage.pi_openrouter_charge`: Pi's cost
  estimate and OpenRouter's charge beside it in `rig usage cost`, read at a Pi
  seat's launch or resume
  ([#1237](https://github.com/mvschwarz/openrig/pull/1237),
  [#1244](https://github.com/mvschwarz/openrig/pull/1244)).
- Add `provider.subscription_moves`: `rig provider moves`, `moves show` and
  `moves record` ([#1450](https://github.com/mvschwarz/openrig/pull/1450)).
- Add `bundle.services_enabled`: bundles carry their Compose file and install
  into a lasting target ([#1474](https://github.com/mvschwarz/openrig/pull/1474)).
- Add `transport.verify_input_box`: `--verify` to Claude Code or Codex reads
  verified only when the input box held the text and then emptied
  ([#1267](https://github.com/mvschwarz/openrig/pull/1267)).
- Add the per-seat draft-aware typing guard, `rig seat set-typing-guard <seat>
  --mode draft-aware` ([#1481](https://github.com/mvschwarz/openrig/pull/1481)),
  and `rig bundle create --include-login-files`
  ([#1488](https://github.com/mvschwarz/openrig/pull/1488)).
- Add `OPENRIG_TMUX_CONTROL=1` for one tmux control client
  ([#1383](https://github.com/mvschwarz/openrig/pull/1383)) and
  `OPENRIG_REFOCUS_BUDGET_MS` for a slow refocus
  ([#1475](https://github.com/mvschwarz/openrig/pull/1475)).

### Guidance and docs

- Offer to join the team before the first operator message
  ([#1492](https://github.com/mvschwarz/openrig/pull/1492),
  [#1496](https://github.com/mvschwarz/openrig/pull/1496)); offer Codex users
  one removable rules file
  ([#1467](https://github.com/mvschwarz/openrig/pull/1467)); re-check network
  checks and install through `rig setup`
  ([#1434](https://github.com/mvschwarz/openrig/pull/1434)); brief a peer by its
  model ([#1486](https://github.com/mvschwarz/openrig/pull/1486)); add an opt-in
  wake loop for attached apps
  ([#1444](https://github.com/mvschwarz/openrig/pull/1444)); explain `rig ask
  --wake` targets ([#1426](https://github.com/mvschwarz/openrig/pull/1426)); and
  point the operator at keeping-a-watch, which now teaches a low-allowance
  warning ([#1217](https://github.com/mvschwarz/openrig/pull/1217),
  [#1266](https://github.com/mvschwarz/openrig/pull/1266),
  [#1268](https://github.com/mvschwarz/openrig/pull/1268)).
- Document a newline when Shift+Enter submits
  ([#1404](https://github.com/mvschwarz/openrig/pull/1404)), Codex compaction
  sizing ([#1340](https://github.com/mvschwarz/openrig/pull/1340)), keeping your
  own Claude status line
  ([#1308](https://github.com/mvschwarz/openrig/pull/1308)), `HOME` for Pi
  ([#1335](https://github.com/mvschwarz/openrig/pull/1335)) and pinned per-agent
  `rigs` skill installs ([#1431](https://github.com/mvschwarz/openrig/pull/1431)).
  In the repository: the README's web UI line
  ([#1491](https://github.com/mvschwarz/openrig/pull/1491)) and contributor
  pointer ([#1370](https://github.com/mvschwarz/openrig/pull/1370)), the roadmap
  ([#1423](https://github.com/mvschwarz/openrig/pull/1423)), the skill workflow
  ([#1432](https://github.com/mvschwarz/openrig/pull/1432)) and the coordination
  notes ([#1277](https://github.com/mvschwarz/openrig/pull/1277)).
- User-visible text says "harness" for the agent software around a model, and
  "community harness" for one an outside contributor maintains;
  `docs/reference/topology-naming.md` defines the terms
  ([#1506](https://github.com/mvschwarz/openrig/pull/1506)).

### Dependency and install-script changes

- The daemon declares `string-width` `^8.3.0`, already in the installed tree
  ([#1481](https://github.com/mvschwarz/openrig/pull/1481)), and exports
  `./composer-prompts` ([#635](https://github.com/mvschwarz/openrig/pull/635))
  and `./workflow-scope` ([#1273](https://github.com/mvschwarz/openrig/pull/1273)).
  The same `postinstall` and `node >=22`.

### Tests and repository checks

- Run Linux checks on pushes to main
  ([#1487](https://github.com/mvschwarz/openrig/pull/1487)); regenerate shipped
  skills from one home ([#1396](https://github.com/mvschwarz/openrig/pull/1396));
  add a daemon-restart scenario
  ([#1440](https://github.com/mvschwarz/openrig/pull/1440)); look up the
  snapshot restore source only on a changed seat
  ([#1375](https://github.com/mvschwarz/openrig/pull/1375)); use stub runtimes
  ([#1298](https://github.com/mvschwarz/openrig/pull/1298)); clean up test
  folders ([#1300](https://github.com/mvschwarz/openrig/pull/1300),
  [#1352](https://github.com/mvschwarz/openrig/pull/1352),
  [#1362](https://github.com/mvschwarz/openrig/pull/1362),
  [#1330](https://github.com/mvschwarz/openrig/pull/1330)); wait on conditions
  in timing tests ([#1245](https://github.com/mvschwarz/openrig/pull/1245),
  [#1255](https://github.com/mvschwarz/openrig/pull/1255),
  [#1427](https://github.com/mvschwarz/openrig/pull/1427),
  [#1443](https://github.com/mvschwarz/openrig/pull/1443),
  [#1447](https://github.com/mvschwarz/openrig/pull/1447)); run the native
  transcript suite concurrently
  ([#1377](https://github.com/mvschwarz/openrig/pull/1377)); test cross-host
  usage ([#1265](https://github.com/mvschwarz/openrig/pull/1265)); and fix two
  repository scripts ([#1229](https://github.com/mvschwarz/openrig/pull/1229),
  [#1230](https://github.com/mvschwarz/openrig/pull/1230)).

### Known limitations

- Managed compaction's 600-character budget rests on one comparison on Claude
  Code 2.1.282, and nothing confirms compaction ran
  ([#1483](https://github.com/mvschwarz/openrig/pull/1483)). The plugin hooks
  haven't run through this path in a real session, and two hook runs for one
  seat aren't serialized
  ([#1344](https://github.com/mvschwarz/openrig/pull/1344),
  [#1475](https://github.com/mvschwarz/openrig/pull/1475)).
- One Slack app across machines was simulated in one process, not run on two
  machines ([#1436](https://github.com/mvschwarz/openrig/pull/1436)).
- `rig policy current` and plain `rig ps` don't show a policy stored with
  `--seat` ([#1285](https://github.com/mvschwarz/openrig/pull/1285)).
- The draft-aware guard can delay other work for a seat while it waits for
  idle ([#1481](https://github.com/mvschwarz/openrig/pull/1481)).
- `rig up --env` is not forwarded for flat-node specs or v1 bundles, although
  the launch may succeed. Do not rely on the flag for those formats in this
  release ([#1294](https://github.com/mvschwarz/openrig/pull/1294)).
- `rig seat restart --keep-conversation` supports Linux only. The rig status
  API can still fold a restore forecast into a running rig's status, and a
  constructed Codex usage-limit screen can linger, as in 0.6.11.

Thanks to everyone whose pull requests are in this release; they are listed in
the release notes, with how it was tested.

---

## [0.6.11]

0.6.11 is a fix release about recovery and wasted agent time, most of it from
the community. A send that waits for a seat to go idle no longer holds up every
other send to that seat, a parked seat isn't woken again for rows that haven't
changed, restore stops for a decision instead of starting a seat fresh when an
earlier conversation may still be resumable, a Codex seat at its usage limit
stays marked as limited while its screen redraws, and on Linux a Codex seat can
be restarted in place on the same conversation. It is built from the commit
tagged `v0.6.11`. The changes since 0.6.10:

### Before you upgrade

- Restart the daemon after upgrading the CLI (`rig daemon stop`, then `rig
  daemon start`). One migration runs on the first start: `103` adds one column
  to `sessions`, `intentionally_stopped`, which is 0 for every existing row
  ([#1192](https://github.com/mvschwarz/openrig/pull/1192)). There are no
  migrations `100` or `102`. openrig-core stays at 0.1.9; two of its files
  changed ([#1174](https://github.com/mvschwarz/openrig/pull/1174),
  [#1066](https://github.com/mvschwarz/openrig/pull/1066)).
- Expect a restore to stop a seat at `awaiting-decision` and start nothing when
  the seat wasn't running at the snapshot but an earlier session recorded a
  resume token, because the token doesn't prove that conversation can still
  resume. `rig up --existing` and `rig launch` no longer start it fresh, and
  `rig launch` of such a seat exits 1; the message names the command that
  starts it fresh on purpose
  ([#1141](https://github.com/mvschwarz/openrig/pull/1141)).
- Expect a restore of a rig whose seats are in pods to roll a seat back to
  `awaiting-decision` as unresumable only when Claude, Codex or Pi reports its
  conversation missing, starting nothing and leaving no new pane behind. A rig
  where every seat ends this way reads `partially_restored` instead of
  `failed`, with exit 1 either way. A Claude that exits to its shell for
  another reason is reported failed with its pane kept, as in 0.6.10. Restores
  of rigs without pods keep their earlier handling
  ([#1191](https://github.com/mvschwarz/openrig/pull/1191),
  [#1218](https://github.com/mvschwarz/openrig/pull/1218)).
- Read `outcome: "claimed"` from `rig queue create --verify` for a claimed row
  whose wake wasn't confirmed, instead of `indeterminate`
  ([#1168](https://github.com/mvschwarz/openrig/pull/1168)).
- Expect `rig send --wait-for-idle N` to wait before it takes the seat's
  delivery lease, so other sends and queue wakes to that seat aren't held
  behind it. N is now a deadline from the start of the wait, including any time
  spent waiting for the lease, and a timeout names the wait you asked for
  ([#1103](https://github.com/mvschwarz/openrig/pull/1103),
  [#1183](https://github.com/mvschwarz/openrig/pull/1183)).
- Expect `rig seat launch --fresh --stop` to refuse a seat with a still-live
  older session before it stops the current agent. `--plan` previews a fresh
  launch without changing anything and exits 0 even when it would be blocked;
  `--reason` is required only to execute
  ([#1156](https://github.com/mvschwarz/openrig/pull/1156)).
- Expect a seat stopped with `rig seat stop` to be left out of its rig's state,
  so the rig no longer reads `degraded` for it. `rig ps --nodes --json` carries
  `intentionallyStopped`, and a rig whose seats were all stopped this way reads
  `stopped` ([#1192](https://github.com/mvschwarz/openrig/pull/1192)).
- Read `rig queue whoami --work-candidates` as up to 50 held and 50 next rows,
  with `heldTruncated` and `nextTruncated`; `heldAndNextTruncated` now means
  either list was cut. With `OPENRIG_REFOCUS_WORK_PACKET` on (off by default,
  as in 0.6.10), the refocus work packet lists held and next work separately,
  up to 50 each ([#1066](https://github.com/mvschwarz/openrig/pull/1066)).

### Highlights

- Restart one Codex seat in place on Linux with `rig seat restart <seat>
  --keep-conversation --reason "<why>"`: the same pane and conversation, on
  whatever account its Codex home now holds. It doesn't switch accounts itself.
  It refuses with nothing stopped unless the seat is a Codex seat OpenRig
  launched, in a single pane, with a conversation it can prove and unchanged
  running settings. `--plan` runs every check and stops nothing, and `--verify
  --expect-account <account>` reports `moved` only when a tool turn has
  completed in the same conversation since the restart and Codex's status names
  that account. On macOS, a request that gets as
  far as reading the running process refuses before stopping the seat
  ([#1196](https://github.com/mvschwarz/openrig/pull/1196),
  [#1195](https://github.com/mvschwarz/openrig/pull/1195),
  [#1212](https://github.com/mvschwarz/openrig/pull/1212)).
- Stop waking a parked seat whose occupant is known again for the same rows
  after a wake was delivered, until it updates one of them or one changes
  state. A failed, refused or unrecorded wake still repeats at the next park,
  and a new occupant gets its first wake. Delivered means typed into the
  seat's terminal, not read ([#1142](https://github.com/mvschwarz/openrig/pull/1142)).
- Keep a Codex seat at its usage limit `unknown` with reason `usage_limit` while
  its screen redraws, instead of `running`, with `usage_limit` under REASON in
  `rig ps --nodes`. It clears when a readable screen shows no banner, or when
  Codex shows it's working again
  ([#1185](https://github.com/mvschwarz/openrig/pull/1185)).
- Report the Slack receipt beside the terminal wake from `rig queue create
  --verify` for a registered person who is also a seat with a pane, in a
  `gateway` object (`posted`, `transport-failed`, `never-posted` or
  `still-pending`); posted isn't read. It waits for that receipt up to the
  existing 30-second default, even when Slack isn't set up or the row won't be
  posted, and then reports the Slack side as pending.
  `GET /api/queue/:qitemId` returns `ownerNotificationLevel`
  ([#1085](https://github.com/mvschwarz/openrig/pull/1085)).
- Launch a forked Claude seat (`rig fork`, or `session_source: fork`) with its
  own session ID, so strict restore and clear-attention can verify it as its
  own conversation. Forking a Claude seat needs Claude Code 2.0.73 or later,
  which OpenRig doesn't check; forks launched before this read `mismatch` until
  they're relaunched ([#1144](https://github.com/mvschwarz/openrig/pull/1144)).

### Seats and restore

- Stop passing the launching Claude Code or Herdr session's identity variables,
  such as `CLAUDECODE`, to seats; if removing them fails, the launch goes ahead
  with a warning ([#1151](https://github.com/mvschwarz/openrig/pull/1151),
  finishing [#771](https://github.com/mvschwarz/openrig/pull/771)).
- Warn on stderr when `rig up` chose `/` as the launch folder itself
  ([#1150](https://github.com/mvschwarz/openrig/pull/1150), from
  [#226](https://github.com/mvschwarz/openrig/pull/226)).
- Expand a member `cwd` that is `~`, starts with `~/` or uses `$VAR` or
  `${VAR}`, from the daemon's environment, when the path as written doesn't
  exist
  ([#1153](https://github.com/mvschwarz/openrig/pull/1153)).
- Keep a late readiness result from overwriting a newer launch attempt
  ([#1188](https://github.com/mvschwarz/openrig/pull/1188)).
- Show a Codex seat's `runtimeContext.threadId` in `rig whoami --full --json`
  when its stored conversation ID was verified resumable
  ([#911](https://github.com/mvschwarz/openrig/pull/911)).

### Sends and queue

- Confirm enveloped multi-line messages that the agent's screen indents in
  `rig send --verify` and in queue wakes
  ([#1145](https://github.com/mvschwarz/openrig/pull/1145)).
- Read a Claude footer in auto, bypass or plan mode on the last line as idle
  when no activity hook is reporting
  ([#1179](https://github.com/mvschwarz/openrig/pull/1179)).
- Show the provider's own reason for a failed Pi or OMP turn when it gives one
  ([#1181](https://github.com/mvschwarz/openrig/pull/1181)).
- Give a `handed-off` closure with no visible successor the same custody
  advisory and stuck-sweep finding as a `done` closure
  ([#1189](https://github.com/mvschwarz/openrig/pull/1189)).

### Status and TUI

- Take a rig's running count and status in `rig ps` from the same set of
  sessions as `rig ps --nodes`
  ([#1186](https://github.com/mvschwarz/openrig/pull/1186)).
- Say in the TUI when a queue sample hit its cap or failed to load: counts read
  `N+`, a seat missing from the sample shows `?`, and Pulse no longer lists a
  NEEDS YOU item a second time. The caps count the whole host
  ([#1175](https://github.com/mvschwarz/openrig/pull/1175)).
- Fill the TUI Topology table's Q, WORK and NOW columns again on drilled views
  and on a seat's page ([#1173](https://github.com/mvschwarz/openrig/pull/1173)).

### Slack and ports

- Recover a reply sent with "Also send to channel" in the default channel after
  a connection gap ([#1187](https://github.com/mvschwarz/openrig/pull/1187)).
- Refuse a `daemon.port` outside 0–65535 in `rig config set`, and fall back to
  the file or default with a warning when the environment or `config.json`
  holds one ([#1140](https://github.com/mvschwarz/openrig/pull/1140)); refuse
  one in `rig daemon start --port`, with exit 1
  ([#1201](https://github.com/mvschwarz/openrig/pull/1201)).

### Scope, proof and refused requests

- Give parallel `rig scope slice create` calls different slice numbers. A
  number is never reused, and each create leaves a hidden `slices/.nn-NN` claim
  file ([#1007](https://github.com/mvschwarz/openrig/pull/1007)).
- Take `--project <id>` or a `<project>:` scope prefix in `rig proof show` and
  `rig proof judge`; scope readiness for a project selected in the TUI uses
  that project's own root
  ([#1149](https://github.com/mvschwarz/openrig/pull/1149), finishing
  [#136](https://github.com/mvschwarz/openrig/pull/136)).
- Return 400 before storing anything from the chat send and topic routes for
  payloads that used to fail with 500
  ([#1122](https://github.com/mvschwarz/openrig/pull/1122)); answer a
  fractional or non-numeric generation in `/api/wake-resolve` with the usual
  "does not exist" reply ([#1129](https://github.com/mvschwarz/openrig/pull/1129));
  refuse a watchdog `scan_interval_seconds` that can't be turned into a number,
  such as non-numeric text, a boolean or an empty array
  ([#1131](https://github.com/mvschwarz/openrig/pull/1131)); and match unmanaged
  agent process names exactly, plus `claude.exe` and names cut to 15 or 16
  characters ([#1133](https://github.com/mvschwarz/openrig/pull/1133)).

### Off by default

- Add `output.compact` (or `OPENRIG_OUTPUT_COMPACT`): the seven queue write
  commands print a short receipt instead of the whole row, and `--full` prints
  the whole row. While it's off, their output is unchanged
  ([#1137](https://github.com/mvschwarz/openrig/pull/1137)).
- Add `provider.usage_windows` (or `OPENRIG_PROVIDER_USAGE_WINDOWS` in the
  daemon's environment): `rig provider status --refresh` reads a Codex login's
  usage windows once. While it's off, `--refresh` says how to turn it on and
  exits 1 ([#1194](https://github.com/mvschwarz/openrig/pull/1194)).

### Guidance and docs

- Split the `rigs` and `openrig-skills` skill descriptions by who is asking: a
  person in their own session, or an agent inside a rig
  ([#1174](https://github.com/mvschwarz/openrig/pull/1174)).
- Add a reference page on keeping a watch for a person with today's queue
  commands ([#1064](https://github.com/mvschwarz/openrig/pull/1064)); see Known
  limitations.

### Dependency and install-script changes

- No npm dependency or lockfile change beyond OpenRig's own version, the same
  `postinstall`, and the same `node >=22`.

### Tests and repository checks

- Fix daemon and CLI tests that failed on some Linux machines: ext4 inode
  reuse, dash as `/bin/sh` and a 002 checkout umask
  ([#1148](https://github.com/mvschwarz/openrig/pull/1148), finishing
  [#83](https://github.com/mvschwarz/openrig/pull/83)); clean up after the
  pane-isolation tests ([#1169](https://github.com/mvschwarz/openrig/pull/1169));
  keep the TUI default socket-path test from failing on macOS
  ([#1182](https://github.com/mvschwarz/openrig/pull/1182)); and run the
  portability report when it's started through a symlinked path
  ([#1109](https://github.com/mvschwarz/openrig/pull/1109)).

### Known limitations

- `rig seat restart --keep-conversation` supports Linux only. Its automated
  tests are hermetic: they don't restart a real Codex seat.
- The rig status API (`GET /api/rigs/:id/status`) can call a running rig
  `blocked` because of one seat that isn't running: it folds a restore forecast
  (that seat would stop for a decision) into current status. No seat is halted,
  and `rig status` and the TUI's rig list don't show it for a running rig
  ([#1141](https://github.com/mvschwarz/openrig/pull/1141)).
- A Codex seat can keep reading as at its usage limit when an old banner is
  followed by a submitted prompt and the agent's reply, with no Codex working
  line and no input line below; it's recorded again every five minutes. The
  case was constructed from the source and hasn't been seen in a real session
  ([#1185](https://github.com/mvschwarz/openrig/pull/1185)).
- The keeping-a-watch page says a timer fires once. When the typing guard holds
  a one-shot `--wake-after` wake back (it shows as `retained`), that held-back
  attempt is recorded as the timer's one fire and later wakes aren't, so the
  timer isn't retired: it can wake the owner again at each interval while the
  row stays set aside. A row sharing the timer through `--wake-watchdog`, after
  the original row was handed off or stopped, loses its one wake if that wake
  is held back.

Thanks to everyone whose pull requests are in this release; they are listed in
the release notes, with how it was tested.

## [0.6.10]

0.6.10 is a fix release, most of it from the community. Setup can be told
which agent harnesses a person uses, a resumed Claude seat whose session ID
changed proves and restores, sends reach Codex seats behind a launcher and
Claude seats showing a suggested prompt, restore puts back the guidance `rig
down` removed, and attach commands name the tmux server the daemon actually
uses. It is built from the commit tagged `v0.6.10`. The changes since 0.6.9:

### Before you upgrade

- Restart the daemon after upgrading the CLI (`rig daemon stop`, then `rig
  daemon start`). Two migrations run on the first start. `099` adds one partial
  index to the queue table (`idx_queue_items_recovery_tags`)
  ([#1073](https://github.com/mvschwarz/openrig/pull/1073)). `101` adds four
  empty columns to `sessions` for a resumed Claude conversation's new ID
  ([#1080](https://github.com/mvschwarz/openrig/pull/1080)). Neither changes
  existing data, and there is no migration `100`. openrig-core goes from 0.1.8
  to 0.1.9 ([#1080](https://github.com/mvschwarz/openrig/pull/1080)).
- Read `rig capture --lines N` as the last N lines, with stderr saying how
  many earlier lines were cut. In `--json`, `lines` is then the count returned,
  with new `requestedLines` and `omittedLines`. `--history-plus-pane` keeps the
  old N history lines plus the whole pane, and the old JSON without those two
  fields; without `--lines` nothing changes
  ([#1136](https://github.com/mvschwarz/openrig/pull/1136)).
- Expect compact `rig queue list`, `overdue` and `undelivered` rows to carry
  `summary`, and to leave out `body`, `evidenceRef`, `humanDetail`, `waiting`,
  `chainOfRecord`, `replyTo`, `humanQuestions` and `humanAnswers` entirely,
  instead of `null` or `""`. `fieldsElided` names them
  ([#1096](https://github.com/mvschwarz/openrig/pull/1096)).
- Expect `rig launch <rigId> <seat>` (or `--seats`) on a seat whose agent
  exited to a shell in its kept pane to return `attention_required` and exit
  1, naming the ways back, instead of reporting it already running
  ([#1070](https://github.com/mvschwarz/openrig/pull/1070)).
- Expect `rig up <rig> --existing` to report the rig `partially_restored` and
  exit 1 when a seat is still missing part of its OpenRig guidance; the node
  lists `guidanceGaps` ([#1068](https://github.com/mvschwarz/openrig/pull/1068)).
- Read `lastNudgeResult` as `claimed` on a claimed row whose wake wasn't
  confirmed; the recorded value is in the new `lastNudgeWireResult`
  ([#1094](https://github.com/mvschwarz/openrig/pull/1094)).
- Expect `rig chatroom history` without `--after` or `--since` to return the
  newest messages, still listed oldest first; `--after` and `--since` still
  page forward ([#1057](https://github.com/mvschwarz/openrig/pull/1057)).

### Highlights

- Choose the harnesses at setup with `rig setup --providers claude`, `codex`,
  `both` or a comma list. One not chosen isn't installed or checked and reads
  `skipped`, never failed. The first hour also stops echoing tmux's
  "error connecting to …" at daemon start, and the next steps say the remaining
  steps are part of the install ([#1065](https://github.com/mvschwarz/openrig/pull/1065)).
- Prove a resumed Claude seat whose conversation continued under a new
  session ID, when its first SessionStart hook from the launched process
  reports `source: "resume"`. It restores as `resumed` and sends without the
  "launch identity differs" warning. Resume commands now carry
  `OPENRIG_RESUME_LAUNCH`, and the plugin must be 0.1.9
  ([#1080](https://github.com/mvschwarz/openrig/pull/1080)).
- Deliver `rig send` and queue wakes to a Codex seat whose `codex` is a
  launcher that starts Codex as a child; the deepest `codex` on one process
  chain counts as the seat ([#1088](https://github.com/mvschwarz/openrig/pull/1088)).
- Treat Claude's faint suggested prompt in an empty input box as empty, not
  as a person's draft, so a send to that idle seat isn't refused as
  `prompt_draft`. Typed text is still refused
  ([#1139](https://github.com/mvschwarz/openrig/pull/1139)).
- Put back the OpenRig guidance blocks `rig down` removed from `CLAUDE.md`,
  `CLAUDE.local.md` or `AGENTS.md` before a resumed seat starts, without
  touching the person's own text ([#1068](https://github.com/mvschwarz/openrig/pull/1068)).
- Name the daemon's tmux server in every printed attach command (`-L <name>`
  or `-S <path>`) when it runs on a non-default socket; the default server's
  commands are unchanged ([#1083](https://github.com/mvschwarz/openrig/pull/1083)).
- Report a seat's wake result and any claim from `rig queue create --verify`
  as soon as one is recorded, as `outcome`, `wakeResult` and `claim`, instead
  of `still-pending` after 30 seconds
  ([#1029](https://github.com/mvschwarz/openrig/pull/1029)).
- Start the daemon for the first time after a timed-out health probe when the
  port is free, as on WSL2; refuse only when the port is really held, naming
  `--port` ([#1061](https://github.com/mvschwarz/openrig/pull/1061)).

### Seats and restore

- Show a seat whose tmux session is confirmed gone as `detached`, with
  activity reason `session_missing`, and say in `rig ps --nodes` and `rig seat
  status` to restore or relaunch it; the stored status isn't rewritten
  ([#1074](https://github.com/mvschwarz/openrig/pull/1074)).
- Read a Codex usage-limit banner as activity `unknown` with reason
  `usage_limit` instead of idle; `rig provider signals` can show a
  provider-event signal for that seat's account that allows a switch decision
  ([#973](https://github.com/mvschwarz/openrig/pull/973)).
- Accept a rig name in `rig add`, as `rig down` does; a name shared by two
  active rigs is refused with `rig_ambiguous` and the candidates
  ([#1027](https://github.com/mvschwarz/openrig/pull/1027)).
- Say why `rig start` skipped an existing kernel and how to bring it back
  (`rig up kernel --existing`) ([#1060](https://github.com/mvschwarz/openrig/pull/1060)).
- Refuse a restore's proof from a launcher that isn't Claude when the Claude
  it starts names a different conversation; such a seat reads `attention_required`
  instead of a false resume ([#1091](https://github.com/mvschwarz/openrig/pull/1091)).
- Keep a Codex seat's last context reading when the newest usage record holds
  only quota numbers ([#1124](https://github.com/mvschwarz/openrig/pull/1124)).
- Keep git metadata paths that end in a space or tab in a fresh Codex launch's
  `--add-dir` ([#1134](https://github.com/mvschwarz/openrig/pull/1134)).

### Sends and queue

- Stop the queue's recovery and stuck-sweep lookups scanning every row
  ([#1073](https://github.com/mvschwarz/openrig/pull/1073)).
- Match `rig view show <lens> --rig <name>` as a literal session suffix, so
  `_` and `%` in a rig name are no longer wildcards, in all seven lenses
  that filter by rig
  ([#1126](https://github.com/mvschwarz/openrig/pull/1126),
  [#1165](https://github.com/mvschwarz/openrig/pull/1165)).
- Match `rig ask` chat keywords such as `config.json` or `C++` literally
  ([#1127](https://github.com/mvschwarz/openrig/pull/1127)).
- Read CRLF queue files in `rig heartbeat`
  ([#1120](https://github.com/mvschwarz/openrig/pull/1120)), and pick its
  latest proof with a timestamp that names no zone read as UTC
  ([#1121](https://github.com/mvschwarz/openrig/pull/1121)).

### Slack

- Reply once in the thread when a decision click isn't recorded, saying why
  and, where it helps, to answer in words. A recorded click still gets its
  usual reply. Best effort; it needs the Slack bot token
  ([#1067](https://github.com/mvschwarz/openrig/pull/1067)).

### Terminal and attach

- Open a terminal view in cmux when a caller of the daemon's terminal API
  names no provider and Herdr isn't available, and say so. `rig terminal open`
  without `--provider`, and the TUI's "Open terminals", still open Herdr, or
  plain tmux when Herdr is missing, never cmux; the TUI's preview now asks for
  the same provider as the window it opens
  ([#1071](https://github.com/mvschwarz/openrig/pull/1071), [#1167](https://github.com/mvschwarz/openrig/pull/1167)).
- Recognise a tmux started inside a Herdr pane by Herdr's own markers, so
  `rig terminal open --window` opens in the current Herdr
  ([#1130](https://github.com/mvschwarz/openrig/pull/1130)).

### CLI output

- Return 400, not 500, for a `?limit=` that isn't a number
  ([#586](https://github.com/mvschwarz/openrig/pull/586)).
- Print the daemon's error as JSON from `rig usage top --json` and `rig usage
  series --json` ([#1075](https://github.com/mvschwarz/openrig/pull/1075)), and
  have `rig usage top` read every sample in its window
  ([#1116](https://github.com/mvschwarz/openrig/pull/1116)).
- Show the instance and packet the daemon returns in `rig workflow
  instantiate` and `rig workflow project`
  ([#1102](https://github.com/mvschwarz/openrig/pull/1102)).
- Keep a line ending in `%`, and drop a repeated prompt, in `rig transcript
  --tail` ([#1104](https://github.com/mvschwarz/openrig/pull/1104)).
- Ignore `--json` after `--` when printing an error
  ([#1106](https://github.com/mvschwarz/openrig/pull/1106)), and print the
  daemon's error from `rig env` instead of a JavaScript one
  ([#1115](https://github.com/mvschwarz/openrig/pull/1115)).
- End a truncated file read at a whole UTF-8 character, with
  `truncatedAtBytes` saying where ([#1119](https://github.com/mvschwarz/openrig/pull/1119)).

### TUI

- Count CR+LF as one Enter ([#1111](https://github.com/mvschwarz/openrig/pull/1111)),
  keep an emoji whole at a wrap ([#1112](https://github.com/mvschwarz/openrig/pull/1112)),
  page directory listings in Local reading by 10 with PageUp and PageDown
  ([#1113](https://github.com/mvschwarz/openrig/pull/1113)), and skip fenced
  examples when opening a file at a heading
  ([#1114](https://github.com/mvschwarz/openrig/pull/1114)).

### Scope and progress

- Add a progress row only under a matching `##` heading
  ([#1107](https://github.com/mvschwarz/openrig/pull/1107)), and update
  frontmatter only inside its exact `---` delimiters
  ([#1110](https://github.com/mvschwarz/openrig/pull/1110)).
- Report a capability delta expired only when its successor is a readable
  file ([#1123](https://github.com/mvschwarz/openrig/pull/1123)).
- Ignore headings and checkboxes inside fenced examples in a slice's detail
  panes ([#1125](https://github.com/mvschwarz/openrig/pull/1125)) and in the
  progress tree ([#1128](https://github.com/mvschwarz/openrig/pull/1128)).

### Guidance

- Keep a team's own first steps and checks from stopping for approval: plain
  `rig` commands, the file tool instead of a heredoc, and the project's test
  command first ([#1082](https://github.com/mvschwarz/openrig/pull/1082)).
- Have the operator say what launching a team into the person's folder
  changes for their own agent there, before they agree
  ([#1086](https://github.com/mvschwarz/openrig/pull/1086)), and tell the person
  which seat is waiting on a prompt and what it asks
  ([#1087](https://github.com/mvschwarz/openrig/pull/1087)).
- Look for a managed guidance block's closing marker only after its opening
  one in `rig package install`
  ([#1135](https://github.com/mvschwarz/openrig/pull/1135)).

### Off by default

- Add `queue.wake_human_rung`: `explicit-only` keeps the wake ladder's last
  escalation off the person's Slack unless the row is addressed to a person;
  the default, `always`, changes nothing
  ([#1090](https://github.com/mvschwarz/openrig/pull/1090)).

### Dependency and install-script changes

- No npm dependency or lockfile change beyond OpenRig's own version, the same
  `postinstall`, and the same `node >=22`.

### Tests and repository checks

- Add a scenario for the `rig up` round trip
  ([#1092](https://github.com/mvschwarz/openrig/pull/1092)); keep the docs guard
  exact on unusual file names ([#1105](https://github.com/mvschwarz/openrig/pull/1105))
  and the portability report on header-shaped added text
  ([#1108](https://github.com/mvschwarz/openrig/pull/1108)); list same-second
  bootstrap runs newest first in `GET /api/bootstrap`
  ([#1132](https://github.com/mvschwarz/openrig/pull/1132)).

## [0.6.9]

0.6.9 is a quick fix release for what people meet in their first hour and in
the Slack channel: a Slack connection that stops delivering is caught and
replaced, a typed Slack answer is kept, Slack status shows what waits to be
retried, a kernel that recovered reads ready, and a cross-host send or a long
chatroom wait no longer reports failure when the work went through. It is
built from the commit tagged `v0.6.9`. The changes since 0.6.8:

### Before you upgrade

- Restart the daemon after upgrading the CLI (`rig daemon stop`, then `rig
  daemon start`). Migration `098` adds an index on `(qitem_id, transition_id)`
  to the queue's transition history, and openrig-core stays at 0.1.8.
- Stamp the work tree named by `rig scope <tier> approve --workspace <path>`,
  and refuse a named workspace with no `missions/` folder instead of stamping
  the configured one ([#997](https://github.com/mvschwarz/openrig/pull/997)).
- Give a cross-host `rig send --host` to an http-registered host a 30-second
  request budget, plus any `--wait-for-idle` time, and report a send that may have arrived as
  `remote-outcome-unknown` ("Delivery UNCONFIRMED", exit 1) with the check to
  run before any resend; only a host never reached reads as unreachable
  ([#1048](https://github.com/mvschwarz/openrig/pull/1048)).

### Highlights

- Keep a typed Slack reply to a decision with structured questions in
  `humanAnswers`, as a tagged typed reply placed under the first unanswered
  question; typed text that matches an option's ID is never read as a click,
  and closing still isn't approval ([#1045](https://github.com/mvschwarz/openrig/pull/1045)).
- Show in `rig slack status` how many retained inbound retry records wait,
  covering messages, reactions and click answers, or that the count is unknown
  and why ([#1036](https://github.com/mvschwarz/openrig/pull/1036)).
- Drop a retained Slack alert, replayed at gateway start, whose row has left
  the active states, and record why on the row; open rows' alerts,
  decision-resolved notices and digests still post ([#1051](https://github.com/mvschwarz/openrig/pull/1051)).
- Detect a Slack Socket Mode connection that stays open while events stop,
  by server pings and by the echo of OpenRig's own posts, and replace it,
  opening the new connection first and at most once every 5 minutes. Name the
  delivery state beside "connected" in `rig slack status` and the connections
  view ([#1052](https://github.com/mvschwarz/openrig/pull/1052)).
- Report a kernel ready once every declared seat recovered from a failed start,
  with the earlier failure on its own line in `rig status` and as
  `last_boot_failure` from `/api/kernel/status`; list each kernel seat once
  ([#1044](https://github.com/mvschwarz/openrig/pull/1044)).
- Keep a long `rig chatroom wait` going through a slow or restarting daemon
  until its `--timeout` ([#1047](https://github.com/mvschwarz/openrig/pull/1047)).

### Dependency and install-script changes

- No npm dependency or lockfile change beyond OpenRig's own version, the same
  `postinstall`, and the same `node >=22`.

### Seats

- Recognise a Nix-wrapped Claude Code as the seat runtime, so its seats read
  `running` ([#1053](https://github.com/mvschwarz/openrig/pull/1053)).

### Off by default

- Add the refocus work packet, off by default; no change unless enabled
  ([#1043](https://github.com/mvschwarz/openrig/pull/1043)).

### Docs

- Say that `rig launch` takes a rig ID, from `rig ps --json`, in the capability
  map and the what-changed note.

## [0.6.8]

0.6.8 is mostly fixes, most of them from the community: one skill being edited
in the managed catalog no longer stops every seat's skills, a launch plan can
never start a seat, Slack replies stay in their thread, and a workflow that
could never finish is caught at validate. It is built from the commit tagged
`v0.6.8`. The changes since 0.6.7:

### Before you upgrade

- Restart the daemon after upgrading the CLI (`rig daemon stop`, then `rig
  daemon start`). There are no migrations, and openrig-core stays at 0.1.8.
- Move the TUI's footer toggle to `F`, and the selected Scopes view's
  mini-requirements and narrative keys to `M` and `N`, so `find`, `feed`,
  `mission`, `narrative` and `needs` type whole on an empty command line
  ([#1020](https://github.com/mvschwarz/openrig/pull/1020)). Move the selection down and up with `j` and `k` on an empty
  line ([#1019](https://github.com/mvschwarz/openrig/pull/1019)).
- Report `step_cannot_finish` from `rig workflow validate`, and refuse to
  instantiate, when no allowed exit can finish a step or route onward. An
  allowed mapped exit is valid; in a dependency graph, `handoff` can finish a
  sink without a next step. A spec that validated on 0.6.7 can be refused now
  ([#1012](https://github.com/mvschwarz/openrig/pull/1012)).
- Report a selected skill skipped for uncommitted catalog content with exit 1
  from `rig context work-install --runtime <runtime>` and `rig skill loadout
  --runtime <runtime>`. Inspection is the default; applying with
  `--apply-skills` or `--apply`, respectively, still reconciles the remaining
  clean skills ([#1031](https://github.com/mvschwarz/openrig/pull/1031)).
- Refuse `rig launch --plan` against a daemon older than 0.5.9, which would
  ignore the plan and launch ([#1024](https://github.com/mvschwarz/openrig/pull/1024)).

### Highlights

- Skip a managed catalog skill with uncommitted or untracked content by itself,
  with a named warning, instead of making the whole catalog unavailable for `rig
  context work-install`, `rig up`, launch and restore preflight. A seat keeps
  the copy it already has until the catalog change is committed or restored and
  a later applied projection refreshes it, no runtime gets the uncommitted
  files, and launch only warns. Uncommitted `catalog.yaml` still makes the
  catalog unavailable ([#1031](https://github.com/mvschwarz/openrig/pull/1031)).
- Preview a single seat's launch with `rig launch <rig> <seat> --plan`, locally
  or over `--host` ([#1023](https://github.com/mvschwarz/openrig/pull/1023)). Read the daemon's version before any plan, and
  exit non-zero, naming `rig ps --nodes -A`, when an answer isn't a plan but
  shows the daemon acted ([#1024](https://github.com/mvschwarz/openrig/pull/1024)).
- Post an agent's `--human-intent update --reply-to <reply row>` answer in the
  Slack thread where the person replied; the `messaging-the-human` skill says
  how ([#1021](https://github.com/mvschwarz/openrig/pull/1021)). Wait out a Slack rate limit of 10 seconds or less and retry
  the post once ([#1026](https://github.com/mvschwarz/openrig/pull/1026)). Keep the bot token on Slack's hosts inside the
  private-file download itself ([#1006](https://github.com/mvschwarz/openrig/pull/1006)).
- Deliver the turn boundary, restore request and read-depth audit to a Claude
  seat that stays quiet after a managed `/compact`, instead of waiting for its
  next turn. Each stage still waits for an idle screen ([#1035](https://github.com/mvschwarz/openrig/pull/1035)).

### Dependency and install-script changes

- No npm dependency or lockfile change beyond OpenRig's own version, the same
  `postinstall`, and the same `node >=22`.
- Finish the CLI and TUI build output with `scripts/prepare-workspace-build.mjs`
  instead of `chmod`, `mkdir` and `cp`, so building from source no longer needs
  POSIX shell tools; not yet run on Windows. Originally contributed by
  @dajiaohuang in #956 ([#1033](https://github.com/mvschwarz/openrig/pull/1033)).

### Launch, seats, queue and scope

- Confirm a Claude seat's identity when it was launched with `--remote-control`
  ([#1025](https://github.com/mvschwarz/openrig/pull/1025)). Save `rig down`'s recovery snapshot even when finding one seat's
  resume details fails ([#1030](https://github.com/mvschwarz/openrig/pull/1030)).
- Show a handed-off task's summary, on one line of up to 120 characters, in its
  wake ([#1028](https://github.com/mvschwarz/openrig/pull/1028)).
- Accept slice folders numbered 100 and above in `rig scope audit` ([#1016](https://github.com/mvschwarz/openrig/pull/1016)).
  Keep a leading UTF-8 byte-order mark in `rig proof add --file` ([#270](https://github.com/mvschwarz/openrig/pull/270)).

### Docs

- Add a topology naming reference and point the rig spec, bundle and authoring
  guides to it ([#1000](https://github.com/mvschwarz/openrig/pull/1000)). Bring the architecture and CLI reference docs to
  0.6.7 ([#1015](https://github.com/mvschwarz/openrig/pull/1015)).

## [0.6.7]

0.6.7 is about the first hour: after install or start, the agent opens the
OpenRig TUI and the kernel's operator for you, laid out for your terminal, and
the operator asks fewer permission questions. It is built from the commit
tagged `v0.6.7`. The changes since 0.6.6:

### Before you upgrade

- Restart the daemon after upgrading the CLI (`rig daemon stop`, then `rig
  daemon start`). The first start runs two migrations, the team install folder
  ([#901](https://github.com/mvschwarz/openrig/pull/901)) and the Slack thread-part map ([#947](https://github.com/mvschwarz/openrig/pull/947)); installs openrig-core 0.1.8,
  which running seats pick up at their next launch ([#928](https://github.com/mvschwarz/openrig/pull/928), [#965](https://github.com/mvschwarz/openrig/pull/965), [#972](https://github.com/mvschwarz/openrig/pull/972), [#975](https://github.com/mvschwarz/openrig/pull/975)); and
  copies the `rigs` and `refocusing` skills into `~/.claude/skills` and
  `~/.agents/skills`, refreshed on every upgrade, leaving a skills.sh copy of
  `rigs` alone ([#967](https://github.com/mvschwarz/openrig/pull/967), [#928](https://github.com/mvschwarz/openrig/pull/928)).
- Install herdr by default in `rig setup` on macOS and Linux with herdr's own
  installer (`--no-herdr` declines; a failed install falls back to plain tmux),
  offer Ghostty on a Mac (`--ghostty`, `--no-ghostty`), and stop installing or
  configuring cmux. `rig setup --json` drops `cmux_install` and adds
  `herdr_install` and `ghostty_install` ([#936](https://github.com/mvschwarz/openrig/pull/936)).
- Open a desktop window by default from `rig terminal open <view>`; pass
  `--provider herdr|cmux` to add tiles to an open workspace ([#954](https://github.com/mvschwarz/openrig/pull/954)). Lay out the
  default `saved:kernel` view by terminal width; a saved `kernel` view still
  wins ([#978](https://github.com/mvschwarz/openrig/pull/978), [#998](https://github.com/mvschwarz/openrig/pull/998)). Use a personal herdr config unchanged ([#969](https://github.com/mvschwarz/openrig/pull/969), [#998](https://github.com/mvschwarz/openrig/pull/998)).
- Check Claude Code and Codex installs, and a login or configured provider
  credential, in `rig doctor`, with four new rows, and exit 1 when either is
  missing or has neither, including an unused harness. A pass means a local
  credential is available ([#924](https://github.com/mvschwarz/openrig/pull/924)).
- Default `agents.advisor_session` to the kernel's advisor seat, and target the
  seat's own rig in `rig restore-packet write` ([#937](https://github.com/mvschwarz/openrig/pull/937)). Name bundles after
  `rig.yaml`'s `name` in `rig bundle create` and `rig up <link>` ([#985](https://github.com/mvschwarz/openrig/pull/985)). Fire a
  periodic reminder one interval after registration ([#860](https://github.com/mvschwarz/openrig/pull/860)). Resolve `rig
  package` paths and `--target .` from the caller's folder ([#754](https://github.com/mvschwarz/openrig/pull/754)). Turn off
  Codex's startup update check for managed launches ([#986](https://github.com/mvschwarz/openrig/pull/986)).
- Rewrite a Claude seat's status-line command with quoted paths ([#852](https://github.com/mvschwarz/openrig/pull/852)) and move
  its activity relay to `$OPENRIG_HOME/state/claude-activity-hooks/` ([#870](https://github.com/mvschwarz/openrig/pull/870)) at
  its next launch. Add a command hook to Claude team seats' launch settings
  ([#927](https://github.com/mvschwarz/openrig/pull/927)) and to the kernel's Claude seats, with a wider allowance ([#983](https://github.com/mvschwarz/openrig/pull/983)); no
  settings file is written.

### Highlights

- Open the OpenRig TUI and operator as the step after install or start, with
  `rig terminal open saved:kernel --window`: the operator leads under 120
  columns, the dashboard and operator share the first tab from 120, and the
  advisor has its own tab ([#978](https://github.com/mvschwarz/openrig/pull/978), [#998](https://github.com/mvschwarz/openrig/pull/998)). Open in the caller's terminal: a herdr
  `openrig kernel` space, a new Terminal window copying your front window's size
  when available, a Ghostty tab, or from Claude Desktop, iTerm or VS Code on a
  Mac a new Ghostty or Terminal window at the app's default size; on Linux GNOME
  Terminal, Konsole or xterm at a readable size ([#952](https://github.com/mvschwarz/openrig/pull/952), [#970](https://github.com/mvschwarz/openrig/pull/970), [#998](https://github.com/mvschwarz/openrig/pull/998)). Reuse an
  open herdr view ([#957](https://github.com/mvschwarz/openrig/pull/957)) and never resize existing windows ([#958](https://github.com/mvschwarz/openrig/pull/958)). Without a
  display, say why and print the command to run ([#954](https://github.com/mvschwarz/openrig/pull/954), [#970](https://github.com/mvschwarz/openrig/pull/970)). Use the same
  launcher for the TUI's **Open terminals**, with attach commands when no window
  can open ([#959](https://github.com/mvschwarz/openrig/pull/959)). Point help, setup and onboarding at the command ([#950](https://github.com/mvschwarz/openrig/pull/950)).
- Carry the install-to-operator route in the `rigs` skill: finish the install,
  hand over the goal, folder and branch, relay the operator's questions, and
  give a command when no window opens; drop the macOS-prompt warning ([#909](https://github.com/mvschwarz/openrig/pull/909),
  [#964](https://github.com/mvschwarz/openrig/pull/964), [#971](https://github.com/mvschwarz/openrig/pull/971), [#982](https://github.com/mvschwarz/openrig/pull/982), [#988](https://github.com/mvschwarz/openrig/pull/988)).
- Publish a one-command install with a stable link and a `--dry-run` preview
  ([#917](https://github.com/mvschwarz/openrig/pull/917)). Tell an installing agent to show a refusal from its own permission
  rules instead of reporting a failure ([#950](https://github.com/mvschwarz/openrig/pull/950)).
- Run lifecycle help (`--help`, `-h`) and common spellings of allowed commands
  without a prompt in Claude team seats; lifecycle actions still ask ([#927](https://github.com/mvschwarz/openrig/pull/927)).
  Allow the kernel operator's routine inspection commands and WebFetch ([#983](https://github.com/mvschwarz/openrig/pull/983)),
  read `/rigs` pages with WebFetch ([#994](https://github.com/mvschwarz/openrig/pull/994)), and run first-boot checks as separate
  commands ([#932](https://github.com/mvschwarz/openrig/pull/932)). Match setup's permission text to the team default ([#916](https://github.com/mvschwarz/openrig/pull/916)), and
  point prompt-weary users to the workshop team ([#939](https://github.com/mvschwarz/openrig/pull/939)).
- Refuse a `rig send` or wake to a Claude seat whose unrecognised screen follows
  a hook saying it is waiting for a person, and escalate the wake ([#1001](https://github.com/mvschwarz/openrig/pull/1001)). Keep
  a seat waiting at an approval counted as needing attention after a daemon
  restart ([#885](https://github.com/mvschwarz/openrig/pull/885)).
- Add `rig slack channel-map list|set|remove` for a channel per rig or seat,
  checked by `rig slack verify` and shown in the TUI ([#944](https://github.com/mvschwarz/openrig/pull/944)). Deliver an emoji
  reaction on any message posted for an ask to the asking seat ([#931](https://github.com/mvschwarz/openrig/pull/931), [#947](https://github.com/mvschwarz/openrig/pull/947)).
  Post a long ask as numbered thread replies, and tell the seat when it still
  can't be posted ([#929](https://github.com/mvschwarz/openrig/pull/929)). Route "Also send to #channel" replies ([#910](https://github.com/mvschwarz/openrig/pull/910)). Retry a
  Slack socket that fails or stalls while opening ([#942](https://github.com/mvschwarz/openrig/pull/942)).
- Ship a what-changed note for agents, `rig context get reference/whats-new.md`,
  read by the `openrig-upgrade` skill's last step ([#934](https://github.com/mvschwarz/openrig/pull/934), [#1010](https://github.com/mvschwarz/openrig/pull/1010)). Refresh the
  capability map for 0.6.6 ([#905](https://github.com/mvschwarz/openrig/pull/905)) and 0.6.7 ([#1010](https://github.com/mvschwarz/openrig/pull/1010)).
- Let `rig seat handover` run again on the same seat ([#987](https://github.com/mvschwarz/openrig/pull/987)). Teach seats to
  write their recap with `rig context recap-write` before a handover ([#1002](https://github.com/mvschwarz/openrig/pull/1002)),
  and include a Codex predecessor's messages in the recap ([#848](https://github.com/mvschwarz/openrig/pull/848)). Deliver
  refocus with the restore request, also when wrapped as pasted text, and post
  one stream issue after three failures in a row ([#928](https://github.com/mvschwarz/openrig/pull/928), [#972](https://github.com/mvschwarz/openrig/pull/972), [#975](https://github.com/mvschwarz/openrig/pull/975)). Move a
  finished restore map into place from the daemon ([#965](https://github.com/mvschwarz/openrig/pull/965)).
- Publish the built-in starter and factory leads' rosters at first start ([#918](https://github.com/mvschwarz/openrig/pull/918)).
  Show each first-team choice's graph in the shared TUI ([#948](https://github.com/mvschwarz/openrig/pull/948)). Name the file in
  each `rig bundle check` finding ([#985](https://github.com/mvschwarz/openrig/pull/985)). Retrieve shallowly by default in `rig
  context add --git`, falling back to a full clone with a warning when the
  server refuses, and name `openrig-registry` for submissions ([#951](https://github.com/mvschwarz/openrig/pull/951)).

### Behaviour changes

- Back up and replace conflicting files on a bundle reinstall only in the team's
  recorded install folder ([#901](https://github.com/mvschwarz/openrig/pull/901)). Always run the bundle safety check, even with
  `--skip-version-check --force` ([#876](https://github.com/mvschwarz/openrig/pull/876)). Return HTTP 400 with a `code` for a
  conflicting-file install refusal, and 409 with codes for the others ([#926](https://github.com/mvschwarz/openrig/pull/926)).
- Clear a claimed task's blocker; `rig queue update <id> --state blocked`
  without `--blocked-on` reuses it ([#761](https://github.com/mvschwarz/openrig/pull/761)). Show a parked task's real wake time,
  never 1970 ([#946](https://github.com/mvschwarz/openrig/pull/946)). Print an error for an invalid `--wake-after` such as `7d`
  ([#945](https://github.com/mvschwarz/openrig/pull/945)).
- Rerun the steps that depend on a sent-back step when it completes again
  ([#817](https://github.com/mvschwarz/openrig/pull/817)). Refuse `rig workflow resume --occurrence` with no matching failure
  ([#757](https://github.com/mvschwarz/openrig/pull/757)). Exit 3 from `rig workflow run` and `watch` for an aborted run ([#847](https://github.com/mvschwarz/openrig/pull/847)).
  Use the workflow file in the caller's folder ([#845](https://github.com/mvschwarz/openrig/pull/845)).
- Exit 2 from `rig down --host` when the remote teardown reports errors ([#756](https://github.com/mvschwarz/openrig/pull/756)),
  and print each agent's last known activity before human-mode `rig down` stops
  them ([#922](https://github.com/mvschwarz/openrig/pull/922)). Exit 1 from `rig chatroom wait` at its deadline ([#968](https://github.com/mvschwarz/openrig/pull/968)). Refuse a
  `rig chatroom history --since` value SQLite can't read ([#930](https://github.com/mvschwarz/openrig/pull/930)), and escape C1
  control characters in its error ([#991](https://github.com/mvschwarz/openrig/pull/991)). Pass `rig skill audit` on a clean
  install, with new `--json` fields ([#807](https://github.com/mvschwarz/openrig/pull/807)). Report malformed pods, members and
  edges as validation errors ([#846](https://github.com/mvschwarz/openrig/pull/846)). Say OpenRig supports one configured human
  in `rig gateway human` messages ([#961](https://github.com/mvschwarz/openrig/pull/961)).
- Read `attention_required` for a running seat whose pane fails its identity
  check, keep the stored result in `storedStartupStatus`, and name the verdict
  in `rig restore-check` ([#940](https://github.com/mvschwarz/openrig/pull/940)).
- End a context section at an empty heading, and stop an inline triple-backtick
  span from hiding later headings ([#962](https://github.com/mvschwarz/openrig/pull/962)).
- Check a mission's folded rung against `arrangement.source.integration_ref`
  when `mission.yaml` declares it ([#682](https://github.com/mvschwarz/openrig/pull/682)).

### Dependency and install-script changes

- npm dependencies: none added, removed or changed; only OpenRig's own versions
  moved to 0.6.7 ([#1005](https://github.com/mvschwarz/openrig/pull/1005)). Node requirement unchanged (`node >=22`).
- Install scripts: unchanged (`postinstall: node scripts/check-abi.mjs`).
- `rig setup` runs herdr's installer (`curl -fsSL https://herdr.dev/install.sh |
  sh`) unless `--no-herdr`, runs `brew install --cask ghostty` only with
  `--ghostty`, and no longer installs cmux ([#936](https://github.com/mvschwarz/openrig/pull/936)).
- The repository's `scripts/install.sh` (not in the package) is published with a
  stable link ([#917](https://github.com/mvschwarz/openrig/pull/917)); its closing and plan text changed ([#916](https://github.com/mvschwarz/openrig/pull/916), [#950](https://github.com/mvschwarz/openrig/pull/950)).
- Database: migrations `096_rig_install_root` ([#901](https://github.com/mvschwarz/openrig/pull/901)) and `097_thread_part_map`
  ([#947](https://github.com/mvschwarz/openrig/pull/947)).
- Bundled plugin: openrig-core 0.1.8 ([#928](https://github.com/mvschwarz/openrig/pull/928), [#965](https://github.com/mvschwarz/openrig/pull/965), [#972](https://github.com/mvschwarz/openrig/pull/972), [#975](https://github.com/mvschwarz/openrig/pull/975)).
- Files written outside the project: the `rigs` and `refocusing` skills ([#967](https://github.com/mvschwarz/openrig/pull/967),
  [#928](https://github.com/mvschwarz/openrig/pull/928)), a refocus health file under `$OPENRIG_HOME/refocus/` ([#928](https://github.com/mvschwarz/openrig/pull/928)), the Claude
  activity relay under `$OPENRIG_HOME/state/claude-activity-hooks/` ([#870](https://github.com/mvschwarz/openrig/pull/870)), and
  a private herdr config only when you have none ([#998](https://github.com/mvschwarz/openrig/pull/998)). Exclude generated
  `.codex/plugins/shared:openrig-core/` files in `.git/info/exclude` ([#919](https://github.com/mvschwarz/openrig/pull/919)).

### Kernel, setup and first run

- Explain a Codex seat that needs a newer Codex and offer to update it ([#916](https://github.com/mvschwarz/openrig/pull/916)).
  Give the order for stopping everything, kernel last, then `rig daemon stop`
  ([#932](https://github.com/mvschwarz/openrig/pull/932)). Drop retired team names from help and guides ([#935](https://github.com/mvschwarz/openrig/pull/935)).

### Claude, Codex and Pi

- Read a Claude seat's session correctly with inline permission settings, fixing
  0.6.6's known issue [#921](https://github.com/mvschwarz/openrig/issues/921) ([#933](https://github.com/mvschwarz/openrig/pull/933)). Quote the Claude resume token ([#798](https://github.com/mvschwarz/openrig/pull/798)). Keep
  `$$` and similar literal in rewritten managed blocks ([#908](https://github.com/mvschwarz/openrig/pull/908)).
- Report a late Codex sign-in or client notice at restore, and retry fresh on a
  late "no saved session" ([#759](https://github.com/mvschwarz/openrig/pull/759)). Find a Codex conversation when its home path
  has spaces ([#851](https://github.com/mvschwarz/openrig/pull/851)).
- Report the Pi version and a seat's credential readiness before launch ([#938](https://github.com/mvschwarz/openrig/pull/938)).
  Forward `MINIMAX_API_KEY` to `minimax/<id>` Pi seats when allowlisted ([#891](https://github.com/mvschwarz/openrig/pull/891)).

### Launch, seats and terminal

- Restore a fresh-launched seat after a clean `rig down` ([#955](https://github.com/mvschwarz/openrig/pull/955)). Keep a plugin
  skill copy whose remembered source can no longer be projected, with a
  `plugin_skill_kept` warning, instead of failing the launch; a seat selecting
  that plugin refreshes it at its next launch ([#819](https://github.com/mvschwarz/openrig/pull/819)). Look up names containing
  `%` correctly ([#844](https://github.com/mvschwarz/openrig/pull/844)). Keep tmux session names with `|` or edge spaces ([#752](https://github.com/mvschwarz/openrig/pull/752)),
  and read launch settings from the exact session ([#755](https://github.com/mvschwarz/openrig/pull/755)). Wait up to 45 seconds
  for `rig terminal open` ([#758](https://github.com/mvschwarz/openrig/pull/758)). Close a failed terminal attach without
  stopping the daemon ([#907](https://github.com/mvschwarz/openrig/pull/907)).

### Chat, usage, transcripts and retention

- Keep `rig chatroom watch` messages in order ([#760](https://github.com/mvschwarz/openrig/pull/760)). Scope `rig usage top` to
  each seat's own run ([#835](https://github.com/mvschwarz/openrig/pull/835)) and compare `rig usage series` cutoffs as moments
  ([#840](https://github.com/mvschwarz/openrig/pull/840)). Read a consistent transcript copy during replacement ([#843](https://github.com/mvschwarz/openrig/pull/843)). Keep the
  right watchdog history entries at tied timestamps ([#753](https://github.com/mvschwarz/openrig/pull/753)), and prune long
  snapshot histories in one query ([#836](https://github.com/mvschwarz/openrig/pull/836)).

### Scope, projects and TUI

- Handle workspace paths starting with `-` ([#974](https://github.com/mvschwarz/openrig/pull/974)), keep mission membership on
  failed moves ([#976](https://github.com/mvschwarz/openrig/pull/976)), check slice edits by literal path ([#1003](https://github.com/mvschwarz/openrig/pull/1003)), copy text
  literally into new missions and slices ([#977](https://github.com/mvschwarz/openrig/pull/977)), update frontmatter by its real
  YAML key ([#979](https://github.com/mvschwarz/openrig/pull/979)), and resolve a hinted slice past an unrelated folder ([#1004](https://github.com/mvschwarz/openrig/pull/1004)).
- Prefer the deeper project over one declared at `/` ([#857](https://github.com/mvschwarz/openrig/pull/857)).
- Resolve a rig, host, pod or agent address from any TUI page ([#984](https://github.com/mvschwarz/openrig/pull/984)).

### Docs

- Bring the reference guides ([#903](https://github.com/mvschwarz/openrig/pull/903)) and architecture docs ([#902](https://github.com/mvschwarz/openrig/pull/902)) to 0.6.6, and
  add the 0.6.6 changelog section ([#906](https://github.com/mvschwarz/openrig/pull/906)). Cover kernel seats failing at first
  start on a crashing tmux ([#999](https://github.com/mvschwarz/openrig/pull/999)). Name WSL2 as the Windows route, with one
  user's working setup and both Pi credential routes ([#960](https://github.com/mvschwarz/openrig/pull/960), [#963](https://github.com/mvschwarz/openrig/pull/963)). Bring the
  README and reference guides to 0.6.7 ([#1009](https://github.com/mvschwarz/openrig/pull/1009)).

## [0.6.6]

0.6.6 is about getting to your agents fast: after install, the kernel's operator
asks what you want to build, offers three teams and launches one, and teams can
be shared and installed from a GitHub folder link. It is built from main at
`2620dea8` (after [#900](https://github.com/mvschwarz/openrig/pull/900)). Work merged to main after that point isn't included.
The changes since 0.6.5:

### Before you upgrade

- Restart the daemon after upgrading the CLI (`rig daemon stop`, then
  `rig daemon start`). The first start adds the saved non-interruptive choice
  to rigs ([#737](https://github.com/mvschwarz/openrig/pull/737)) and installs openrig-core 0.1.4, which running seats pick up at
  their next launch ([#685](https://github.com/mvschwarz/openrig/pull/685), [#829](https://github.com/mvschwarz/openrig/pull/829)).
- Rename the built-in teams: `starter` (a Claude Code builder and a Codex
  reviewer; `first-project` is an alias), `factory`, `code-review` (was
  `adversarial-review`), `research` (was `research-team`) and `pm` (was
  `pm-team`), with no alias for the last three. Remove `conveyor`, `demo`,
  `implementation-pair`, `product-team`, `first-project-claude`,
  `first-project-mixed` and `factory-rsi` from the shelf; keep `secrets-manager`
  and the kernel. Existing rigs created from removed specs keep restoring. Stop
  loading test-driven-development by default ([#864](https://github.com/mvschwarz/openrig/pull/864), [#866](https://github.com/mvschwarz/openrig/pull/866), [#868](https://github.com/mvschwarz/openrig/pull/868)).
- Give Claude Code and Codex seats outside the kernel, with no member or rig
  `permission_policy`, no saved seat choice and no named Codex profile, a team
  default at their next launch: Claude Code runs `rig`, project reads and common
  test commands without prompts and asks before lifecycle commands; Codex can
  also write the workspace folder and its pod's state folder. Set an explicit
  policy, such as `permission_policy: none`, to keep the old behaviour ([#893](https://github.com/mvschwarz/openrig/pull/893)).
- Give seats of the rig named `kernel`, with no explicit choice, policy or Codex
  profile, an operational default: Claude Code in `acceptEdits` with an allow list
  for file tools, reads under home and operational commands; Codex with
  `-s danger-full-access -a never` ([#820](https://github.com/mvschwarz/openrig/pull/820), [#858](https://github.com/mvschwarz/openrig/pull/858)).
- Derive a new rig's default Docker Compose project from its rig ID, not its name;
  existing rigs keep theirs. Bring a newly started project down (never with
  volumes) when boot fails, refuse conflicting replaced generations with
  `compose_project_conflict`, and exit 2 from `rig down` when it keeps a project a
  live same-name rig still uses ([#481](https://github.com/mvschwarz/openrig/pull/481)).
- Leave a launch-created `AGENTS.md` or `CLAUDE.md` visible to Git, with a
  warning naming the exclude line, and exclude new files under
  `.codex/plugins/openrig-core/` in a marked `info/exclude` block ([#721](https://github.com/mvschwarz/openrig/pull/721), [#727](https://github.com/mvschwarz/openrig/pull/727)).
- Set a once-only Slack recovery checkpoint per channel on the first start, and
  deliver top-level messages missed during a gap as "Recovered after a gap" tasks
  ([#742](https://github.com/mvschwarz/openrig/pull/742)).
- Write managed compaction restore maps in the seat's launch folder under
  `.openrig/compaction/`, git-ignored, with the OpenRig home as a fallback ([#685](https://github.com/mvschwarz/openrig/pull/685)).

### Highlights

- Have the kernel's operator greet first, ask the goal once, offer starter,
  workshop and factory with one recommendation and a drawing, adapt the team to
  the providers present, launch on a yes, show the team and hand the goal to the
  lead ([#858](https://github.com/mvschwarz/openrig/pull/858), [#862](https://github.com/mvschwarz/openrig/pull/862), [#880](https://github.com/mvschwarz/openrig/pull/880), [#884](https://github.com/mvschwarz/openrig/pull/884), [#890](https://github.com/mvschwarz/openrig/pull/890)). Read the workshop pin fresh from the
  registry's raw file ([#900](https://github.com/mvschwarz/openrig/pull/900)). Start the lead from that goal, with one light
  mission and slice for continuing work ([#865](https://github.com/mvschwarz/openrig/pull/865)). Keep the kernel when an agent
  installs OpenRig and pass the goal to the operator ([#873](https://github.com/mvschwarz/openrig/pull/873)); print the operator
  handoff after every setup result ([#859](https://github.com/mvschwarz/openrig/pull/859), [#886](https://github.com/mvschwarz/openrig/pull/886)). Stop assuming macOS in the
  advisor's startup context ([#770](https://github.com/mvschwarz/openrig/pull/770)).
- Open a new terminal space with the kernel's TUI, advisor and operator after
  install ([#821](https://github.com/mvschwarz/openrig/pull/821)). Provide a default `saved:kernel` view showing all three for
  every kernel runtime mix ([#830](https://github.com/mvschwarz/openrig/pull/830), [#854](https://github.com/mvschwarz/openrig/pull/854)). Give exact tmux or `ssh -t` attach
  commands when herdr or cmux isn't available ([#831](https://github.com/mvschwarz/openrig/pull/831), [#833](https://github.com/mvschwarz/openrig/pull/833), [#878](https://github.com/mvschwarz/openrig/pull/878)). Open the TUI's
  work views without a running rig ([#818](https://github.com/mvschwarz/openrig/pull/818)), and show rig specs as graphs with
  Launch ([#867](https://github.com/mvschwarz/openrig/pull/867), [#874](https://github.com/mvschwarz/openrig/pull/874)).
- Accept public GitHub folder links in `rig up` and `rig bundle create`,
  `inspect` and `install`, pinned to one commit ([#708](https://github.com/mvschwarz/openrig/pull/708)). Declare and pick bundle
  configurations with `rig bundle configurations`, `--preset` and `--seat`
  ([#704](https://github.com/mvschwarz/openrig/pull/704)). Show what a bundle will do before install: posture, files, startup
  actions, writes, domains, preconditions and per-seat facts ([#710](https://github.com/mvschwarz/openrig/pull/710), [#717](https://github.com/mvschwarz/openrig/pull/717), [#723](https://github.com/mvschwarz/openrig/pull/723),
  [#738](https://github.com/mvschwarz/openrig/pull/738), [#892](https://github.com/mvschwarz/openrig/pull/892)). Route bundle contents before seats launch, add
  `rig bundle install --cwd` ([#692](https://github.com/mvschwarz/openrig/pull/692), [#705](https://github.com/mvschwarz/openrig/pull/705), [#720](https://github.com/mvschwarz/openrig/pull/720), [#722](https://github.com/mvschwarz/openrig/pull/722)), check bundles with
  `rig bundle check` ([#708](https://github.com/mvschwarz/openrig/pull/708)), and carry a context pack or a project with
  `--context-pack` and `--project-dir` ([#694](https://github.com/mvschwarz/openrig/pull/694), [#700](https://github.com/mvschwarz/openrig/pull/700), [#716](https://github.com/mvschwarz/openrig/pull/716)). Record the real
  assembler version ([#718](https://github.com/mvschwarz/openrig/pull/718)). Offer use, replace or cancel when a team is already
  installed, backing up a stopped team's edited files ([#877](https://github.com/mvschwarz/openrig/pull/877)). Install
  `.rigbundle` files through `rig bootstrap` ([#709](https://github.com/mvschwarz/openrig/pull/709)). Document the v1 bundle
  formats and the publishing guide ([#702](https://github.com/mvschwarz/openrig/pull/702), [#750](https://github.com/mvschwarz/openrig/pull/750), [#751](https://github.com/mvschwarz/openrig/pull/751), [#777](https://github.com/mvschwarz/openrig/pull/777), [#810](https://github.com/mvschwarz/openrig/pull/810)).
- Save `--non-interruptive` on the rig for full-bypass seats, clear it with
  `--no-non-interruptive`, default it with `launch.non_interruptive`, and accept
  `non_interruptive:` in a rig spec ([#737](https://github.com/mvschwarz/openrig/pull/737), [#741](https://github.com/mvschwarz/openrig/pull/741), [#892](https://github.com/mvschwarz/openrig/pull/892)). Continue a Claude seat's
  startup after its bypass warning with `rig seat continue` ([#740](https://github.com/mvschwarz/openrig/pull/740), [#748](https://github.com/mvschwarz/openrig/pull/748)). Add the
  `builtin:auto` policy ([#680](https://github.com/mvschwarz/openrig/pull/680), [#733](https://github.com/mvschwarz/openrig/pull/733)) and describe every built-in policy ([#713](https://github.com/mvschwarz/openrig/pull/713)).
  Accept `--operator` on `rig seat set-permissions` ([#689](https://github.com/mvschwarz/openrig/pull/689)).
- Copy a selected plugin's skills into Claude Code and Codex seats' skill folders
  ([#815](https://github.com/mvschwarz/openrig/pull/815), [#823](https://github.com/mvschwarz/openrig/pull/823)).
- Add `rig roster list`, `show` and `find` ([#697](https://github.com/mvschwarz/openrig/pull/697)), and
  `rig telemetry events`, `transitions` and `tenures` ([#696](https://github.com/mvschwarz/openrig/pull/696)).
- Pick the `rig context work-install` project by rig, then working folder, then
  the only unclaimed project, with candidate commands when still ambiguous ([#690](https://github.com/mvschwarz/openrig/pull/690),
  [#688](https://github.com/mvschwarz/openrig/pull/688), [#772](https://github.com/mvschwarz/openrig/pull/772)), and list a project's declared worlds ([#691](https://github.com/mvschwarz/openrig/pull/691)). Use the same catalog
  and selection in operating posture ([#693](https://github.com/mvschwarz/openrig/pull/693), [#712](https://github.com/mvschwarz/openrig/pull/712)).
- Type `rig send --dangerously-interact` answers as keystrokes, so numbered menus
  get the digit ([#663](https://github.com/mvschwarz/openrig/pull/663)).

### Behaviour changes

- Return `rig queue create`, `handoff` and `handoff-and-complete` once saved; the
  wake follows, and `--verify` waits for it ([#776](https://github.com/mvschwarz/openrig/pull/776)).
- End `rig doctor` by naming what it didn't check instead of "System checks look
  good." ([#855](https://github.com/mvschwarz/openrig/pull/855)).
- Print setup's next steps before the permission menu and add `nextSteps` to
  `--json` ([#886](https://github.com/mvschwarz/openrig/pull/886)); list each failed step with its fix ([#842](https://github.com/mvschwarz/openrig/pull/842)); report macOS-only
  steps as skipped in a Linux dry run ([#769](https://github.com/mvschwarz/openrig/pull/769)).
- Report attention when a bundled prompt reveals a provider gate ([#684](https://github.com/mvschwarz/openrig/pull/684)), and
  `bypass_consent_gate` until `rig seat continue` ([#740](https://github.com/mvschwarz/openrig/pull/740)).
- Send Claude seats a short startup-proof line after their startup text ([#719](https://github.com/mvschwarz/openrig/pull/719),
  [#743](https://github.com/mvschwarz/openrig/pull/743), [#747](https://github.com/mvschwarz/openrig/pull/747)), check later Claude startup files the same way, and surface
  staged or unverified startup text as warnings ([#736](https://github.com/mvschwarz/openrig/pull/736)).
- Read idle Claude panes under warning rows in every permission mode, and live
  work beside the mode bar as working ([#735](https://github.com/mvschwarz/openrig/pull/735), [#814](https://github.com/mvschwarz/openrig/pull/814)); recognise tall question
  pickers ([#745](https://github.com/mvschwarz/openrig/pull/745)).
- Never merge a bundle's context pack into an installed one ([#694](https://github.com/mvschwarz/openrig/pull/694)); refuse unsafe
  entries in `rig bundle inspect` ([#695](https://github.com/mvschwarz/openrig/pull/695)); record the configuration ID and
  assembler in every `bundle.yaml` ([#708](https://github.com/mvschwarz/openrig/pull/708)); refuse an escaping legacy `project`
  block ([#716](https://github.com/mvschwarz/openrig/pull/716)); prefer a profile's selected skill over a differing catalog copy,
  with a warning ([#720](https://github.com/mvschwarz/openrig/pull/720), [#722](https://github.com/mvschwarz/openrig/pull/722)).
- Refuse package skill or agent names that would write outside the install
  target ([#725](https://github.com/mvschwarz/openrig/pull/725)).
- Warn instead of failing preflight when `pi` isn't on the daemon's PATH ([#655](https://github.com/mvschwarz/openrig/pull/655)).
- Pass an allowlisted provider base URL to OMP seats of that provider ([#744](https://github.com/mvschwarz/openrig/pull/744)).
- Keep guidance files a surviving seat still uses when `rig down` can't stop it
  ([#662](https://github.com/mvschwarz/openrig/pull/662)).
- Delete service volumes through the API only for a JSON boolean `volumes: true`
  ([#668](https://github.com/mvschwarz/openrig/pull/668)).
- Cap an infinite or overflowing `rig host pair --timeout` at about 25 days
  ([#734](https://github.com/mvschwarz/openrig/pull/734)).
- Open rig specs on the TUI's graph tab ([#867](https://github.com/mvschwarz/openrig/pull/867)).
- Split `rig seat set-permissions` errors ([#689](https://github.com/mvschwarz/openrig/pull/689)), and print the permission source
  in `rig seat status` ([#680](https://github.com/mvschwarz/openrig/pull/680)).

### Dependency and install-script changes

- No npm dependency changes; `node >=22` and the postinstall check are unchanged.
- Add the optional repository script `scripts/install.sh`, not in the package
  and not yet documented ([#832](https://github.com/mvschwarz/openrig/pull/832), [#841](https://github.com/mvschwarz/openrig/pull/841), [#853](https://github.com/mvschwarz/openrig/pull/853)).
- On macOS, the daemon may run `/usr/bin/osascript` to verify a version-named
  Claude process ([#724](https://github.com/mvschwarz/openrig/pull/724), [#730](https://github.com/mvschwarz/openrig/pull/730)).
- Run the user's `git` for GitHub link import ([#708](https://github.com/mvschwarz/openrig/pull/708)) and generated-file hygiene
  ([#721](https://github.com/mvschwarz/openrig/pull/721), [#727](https://github.com/mvschwarz/openrig/pull/727)).
- Add one database migration ([#737](https://github.com/mvschwarz/openrig/pull/737)), and ship openrig-core 0.1.4 ([#685](https://github.com/mvschwarz/openrig/pull/685), [#829](https://github.com/mvschwarz/openrig/pull/829)).

### Kernel, setup and first run

- Say `--no-kernel` skips the operator too ([#873](https://github.com/mvschwarz/openrig/pull/873)); offer the kernel view before
  a team ([#859](https://github.com/mvschwarz/openrig/pull/859)); use the new team names in shipped text ([#866](https://github.com/mvschwarz/openrig/pull/866)); explain what
  stopping or restarting a live team does ([#895](https://github.com/mvschwarz/openrig/pull/895)).
- Document `rig seat continue`, startup attention, readiness timeouts, Claude's
  bypass warning and `builtin:auto` in getting started and the help guide ([#779](https://github.com/mvschwarz/openrig/pull/779));
  document Node 22 or 24 on Linux, npm 11's postinstall warning and macOS-only
  cmux ([#839](https://github.com/mvschwarz/openrig/pull/839)).

### Claude, Codex, Pi and Oh My Pi

- Verify shell-wrapped, version-named Claude processes by executable path ([#724](https://github.com/mvschwarz/openrig/pull/724),
  [#730](https://github.com/mvschwarz/openrig/pull/730)). Keep Claude activity hooks across `rig up --existing` ([#731](https://github.com/mvschwarz/openrig/pull/731)) and warn
  when a restore can't reapply them ([#746](https://github.com/mvschwarz/openrig/pull/746)). Quote the fork parent ID ([#773](https://github.com/mvschwarz/openrig/pull/773)).
- Recognise Codex 0.160's update menu header ([#861](https://github.com/mvschwarz/openrig/pull/861)).
- Keep Pi seats' daemon routing ([#666](https://github.com/mvschwarz/openrig/pull/666)), explain Pi credential errors ([#667](https://github.com/mvschwarz/openrig/pull/667)) and
  incompatible flags ([#655](https://github.com/mvschwarz/openrig/pull/655)), and report how OMP exited at startup ([#646](https://github.com/mvschwarz/openrig/pull/646)).

### Launch, queue and Slack

- Add `runtime.readiness_timeout_seconds` ([#643](https://github.com/mvschwarz/openrig/pull/643)). Name the reached daemon when
  `rig whoami` can't find the seat ([#660](https://github.com/mvschwarz/openrig/pull/660)). Trace inventory requests that carry a
  diagnostic header ([#726](https://github.com/mvschwarz/openrig/pull/726)).
- Clarify `rig queue block --on` and external gates ([#664](https://github.com/mvschwarz/openrig/pull/664)). Sort less for the
  TUI's recent queue activity ([#816](https://github.com/mvschwarz/openrig/pull/816)).
- Keep Slack gateway records after an interrupted write ([#669](https://github.com/mvschwarz/openrig/pull/669)), and show live
  connection and recovery state in `rig slack status` ([#742](https://github.com/mvschwarz/openrig/pull/742)).

### CLI, services and terminal

- Start a stopped local daemon for `rig context add` ([#784](https://github.com/mvschwarz/openrig/pull/784)); find a context-pack
  folder created after startup ([#686](https://github.com/mvschwarz/openrig/pull/686)); accept `.mjs` and `.py` pack helpers
  ([#706](https://github.com/mvschwarz/openrig/pull/706)).
- Accept `--actor` on `rig project shadow-drain` and `shadow-stop` ([#665](https://github.com/mvschwarz/openrig/pull/665)); refuse
  FIFO inputs in `rig project experimental` ([#670](https://github.com/mvschwarz/openrig/pull/670)); show empty `rig capture`
  panes as empty ([#671](https://github.com/mvschwarz/openrig/pull/671)); close `rig mcp serve` at end of input ([#674](https://github.com/mvschwarz/openrig/pull/674)) and keep
  its reached daemon address ([#676](https://github.com/mvschwarz/openrig/pull/676)); quote mission names in `NOTES.md` ([#768](https://github.com/mvschwarz/openrig/pull/768)).
- Keep `rig env logs --tail 0` ([#673](https://github.com/mvschwarz/openrig/pull/673)); survive a corrupt cached service receipt
  in `rig env status` ([#675](https://github.com/mvschwarz/openrig/pull/675)); start terminal tiles with the daemon's tmux and
  report panes that exit at once ([#715](https://github.com/mvschwarz/openrig/pull/715)); apply backspace runs in transcripts
  ([#677](https://github.com/mvschwarz/openrig/pull/677)).

### Skills

- Point `rig compact-plan` at `claude-compaction-restore` and drop dangling skill
  references ([#683](https://github.com/mvschwarz/openrig/pull/683)); send agents changing OpenRig to `developing-openrig` ([#829](https://github.com/mvschwarz/openrig/pull/829)).
- Add the `rigs` skill to the repository, for `npx skills add mvschwarz/openrig
  --skill rigs` ([#872](https://github.com/mvschwarz/openrig/pull/872), [#881](https://github.com/mvschwarz/openrig/pull/881)).

### Docs

Refresh the developer documentation for this release, checking each claim
against the code at the time; a final pass against the release commit lands
separately.

- Refresh the README, CONTRIBUTING, SUPPORT and SECURITY ([#782](https://github.com/mvschwarz/openrig/pull/782)).
- Refresh the reference pages for specs, projects, bundles, operations and process
  ([#777](https://github.com/mvschwarz/openrig/pull/777), [#783](https://github.com/mvschwarz/openrig/pull/783), [#785](https://github.com/mvschwarz/openrig/pull/785), [#788](https://github.com/mvschwarz/openrig/pull/788), [#789](https://github.com/mvschwarz/openrig/pull/789), [#791](https://github.com/mvschwarz/openrig/pull/791), [#795](https://github.com/mvschwarz/openrig/pull/795), [#797](https://github.com/mvschwarz/openrig/pull/797), [#823](https://github.com/mvschwarz/openrig/pull/823), [#825](https://github.com/mvschwarz/openrig/pull/825)).
- Refresh the architecture pages and regenerate the CLI reference ([#775](https://github.com/mvschwarz/openrig/pull/775), [#778](https://github.com/mvschwarz/openrig/pull/778),
  [#781](https://github.com/mvschwarz/openrig/pull/781), [#787](https://github.com/mvschwarz/openrig/pull/787), [#790](https://github.com/mvschwarz/openrig/pull/790), [#792](https://github.com/mvschwarz/openrig/pull/792), [#793](https://github.com/mvschwarz/openrig/pull/793), [#794](https://github.com/mvschwarz/openrig/pull/794), [#799](https://github.com/mvschwarz/openrig/pull/799), [#804](https://github.com/mvschwarz/openrig/pull/804), [#805](https://github.com/mvschwarz/openrig/pull/805), [#826](https://github.com/mvschwarz/openrig/pull/826), [#856](https://github.com/mvschwarz/openrig/pull/856)), and update
  ARCHITECTURE, DESIGN and the TUI README ([#796](https://github.com/mvschwarz/openrig/pull/796), [#803](https://github.com/mvschwarz/openrig/pull/803), [#806](https://github.com/mvschwarz/openrig/pull/806)).
- Use `npm ci` in contributor setup ([#714](https://github.com/mvschwarz/openrig/pull/714)); ask contributors whether an agent
  could do a behaviour before adding code, and point them at the capability map
  ([#827](https://github.com/mvschwarz/openrig/pull/827), [#828](https://github.com/mvschwarz/openrig/pull/828)).

Thanks to everyone whose pull requests are in this release; they are listed in
the release notes. See [0.6.6 release notes](https://github.com/mvschwarz/openrig/releases/tag/v0.6.6) for how it
was tested and known issues.

## [0.6.5]

0.6.5 collects what was merged to main since 0.6.4. It is built from main at
`b345706b` (after [#651](https://github.com/mvschwarz/openrig/pull/651)), plus eight changes merged to main afterwards: [#652](https://github.com/mvschwarz/openrig/pull/652),
[#653](https://github.com/mvschwarz/openrig/pull/653), [#654](https://github.com/mvschwarz/openrig/pull/654), [#656](https://github.com/mvschwarz/openrig/pull/656), [#657](https://github.com/mvschwarz/openrig/pull/657), [#658](https://github.com/mvschwarz/openrig/pull/658), [#679](https://github.com/mvschwarz/openrig/pull/679) and [#681](https://github.com/mvschwarz/openrig/pull/681) (ported as [#687](https://github.com/mvschwarz/openrig/pull/687)). Work merged to
main after that point isn't included.
The changes since 0.6.4:

### Before you upgrade

- If your shell rc sets a `CODEX_HOME` different from the daemon's, align them
  (or unset the daemon's explicit selection) before upgrading. Managed resume
  now uses the daemon-selected home and does not search the other home for an
  earlier thread. With `CODEX_HOME` unset, a second install still shares
  `~/.codex`; set an absolute `CODEX_HOME` when starting a daemon to give it its
  own Codex home ([#638](https://github.com/mvschwarz/openrig/pull/638)).
- Restart the daemon after upgrading the CLI (`rig daemon stop`, then
  `rig daemon start`); the running daemon keeps its old build. The first start
  updates the database, including two new usage-sample indexes whose build time
  on very large histories hasn't been measured ([#569](https://github.com/mvschwarz/openrig/pull/569)), and installs openrig-core
  0.1.3, which running seats pick up at their next launch ([#568](https://github.com/mvschwarz/openrig/pull/568), [#591](https://github.com/mvschwarz/openrig/pull/591)).
- Give Codex seats on the default `workspace-write` sandbox network access
  inside the sandbox unless your Codex config or a managed requirement says
  otherwise; set `network_access = false` under `[sandbox_workspace_write]` to
  keep it off ([#608](https://github.com/mvschwarz/openrig/pull/608)).
- Re-apply the daemon's OpenRig settings and its matching `rig` at every seat
  launch, so shell startup files can't redirect a seat ([#618](https://github.com/mvschwarz/openrig/pull/618)).

### Highlights

- Set reasoning effort per seat with `effort` on a pod member, in profile
  `preferences` or in agent `defaults`; passed to Claude as `--effort` and to
  Codex as `model_reasoning_effort`, unchecked, and ignored by Pi ([#320](https://github.com/mvschwarz/openrig/pull/320)).
  Recognize `--effort` in Claude identity proof, so an effort-set seat passes
  the exact identity check without an unverified-identity warning ([#681](https://github.com/mvschwarz/openrig/pull/681)).
- Let Codex seats reach the local daemon under the default sandbox, after a
  short read of the Codex configuration (about 0.1 to 1.5 seconds; network stays
  off if it takes over 4 seconds). Not checked with real logins, managed policy
  bundles or on Linux ([#608](https://github.com/mvschwarz/openrig/pull/608), toward [#275](https://github.com/mvschwarz/openrig/issues/275)). Name a blocked daemon connection as
  blocked instead of advising a new daemon ([#504](https://github.com/mvschwarz/openrig/pull/504)).
- Save the current Claude conversation before shutdown, so `rig down` and
  `rig up` after `/clear` restore it. For an archived rig, the refresh skips
  another rig's live namesake and the archived row keeps its own saved
  conversation. Shutdown adds two process checks and a small file read, and a
  stalled process listing or file system can delay it. `/clear` followed
  immediately by `rig down` with no new message was checked with a real Claude
  session on Linux; a change between that read and shutdown is unverified
  ([#658](https://github.com/mvschwarz/openrig/pull/658)).
- Record the assigned session ID for fresh Claude launches ([#656](https://github.com/mvschwarz/openrig/pull/656)); confirm
  wrapped and natively installed Claude seats from the native process and the
  saved conversation ID during restore, readiness, identity checks and
  `rig seat clear-attention` ([#264](https://github.com/mvschwarz/openrig/pull/264), [#335](https://github.com/mvschwarz/openrig/pull/335), [#520](https://github.com/mvschwarz/openrig/pull/520), [#554](https://github.com/mvschwarz/openrig/pull/554)); show acknowledged
  continuity as unverified without strict restore proof ([#652](https://github.com/mvschwarz/openrig/pull/652), [#651](https://github.com/mvschwarz/openrig/pull/651)); deliver to
  Claude launcher shim chains ([#567](https://github.com/mvschwarz/openrig/pull/567)).
- Wait for an attempt-specific restore map before managed Claude compaction
  sends `/compact`: up to 25 minutes for automatic compaction, after which that
  attempt stops and automatic compaction stays off until `rig compact` runs
  again. Add `rig compact --state`, `--cancel` and `--skip-map` ([#610](https://github.com/mvschwarz/openrig/pull/610), [#633](https://github.com/mvschwarz/openrig/pull/633)).
  Stop with `occupant_generation_unavailable` when the occupant is unknown
  ([#645](https://github.com/mvschwarz/openrig/pull/645)). Teach the bundled restore skill a ranked restore map ([#591](https://github.com/mvschwarz/openrig/pull/591)). Load a
  post-compaction profile without a seat recap, with a warning ([#597](https://github.com/mvschwarz/openrig/pull/597)). Act only
  on fresh context readings ([#464](https://github.com/mvschwarz/openrig/pull/464)). Not tested against a real Claude compaction.
- Add `rig ps --resources` for host load and transcript capture cost, back idle
  capture off to once every 6 seconds, and apply transcript line and interval
  settings to running seats without a restart ([#556](https://github.com/mvschwarz/openrig/pull/556), [#624](https://github.com/mvschwarz/openrig/pull/624), [#536](https://github.com/mvschwarz/openrig/pull/536)).
- Batch tmux reads in the activity, identity and structural sweeps ([#293](https://github.com/mvschwarz/openrig/pull/293), [#309](https://github.com/mvschwarz/openrig/pull/309)).
  Defer full queue views in Slack sweeps until an item needs a post: much faster
  on a synthetic 200-row queue with few posts, about 11% slower when none had
  been posted, and still a scan of active rows. Based on [korallis/agent-stack#139](https://github.com/korallis/agent-stack/pull/139)
  by korallis and Lee ([#642](https://github.com/mvschwarz/openrig/pull/642)). Find the latest usage sample through an index,
  based on [korallis/agent-stack#137](https://github.com/korallis/agent-stack/pull/137) ([#569](https://github.com/mvschwarz/openrig/pull/569)). Run execution-view Git checks
  without blocking the daemon ([#557](https://github.com/mvschwarz/openrig/pull/557)), start fewer processes in the refocus hook
  ([#499](https://github.com/mvschwarz/openrig/pull/499)), and keep each session-boundary marker once ([#545](https://github.com/mvschwarz/openrig/pull/545)).
- Add clickable Slack questions on human decisions; older Slack apps must turn
  on Interactivity by hand ([#195](https://github.com/mvschwarz/openrig/pull/195)). Thread follow-up updates with
  `rig queue create --human-intent update --reply-to <id>` ([#155](https://github.com/mvschwarz/openrig/pull/155)). Upload local
  evidence files again, and attach video and PDF up to 50 MiB ([#298](https://github.com/mvschwarz/openrig/pull/298), [#305](https://github.com/mvschwarz/openrig/pull/305)).
  Tested against a simulated Slack only.
- Add the Oh My Pi runtime (`runtime: omp`) with per-seat state; no live
  provider session was run, and full-restore recovery of OMP seats is still open
  ([#35](https://github.com/mvschwarz/openrig/pull/35), [#41](https://github.com/mvschwarz/openrig/issues/41)).
- Check the real queue store and selected Claude hooks in `rig restore-check`
  ([#328](https://github.com/mvschwarz/openrig/pull/328)), run restore's own pre-checks against the snapshot it would use ([#636](https://github.com/mvschwarz/openrig/pull/636)),
  and report an unlocated rig spec as yellow "not checked" ([#631](https://github.com/mvschwarz/openrig/pull/631)).
- Pick and print the queue create ID before sending, and warn when a same-ID
  retry's body wasn't saved ([#495](https://github.com/mvschwarz/openrig/pull/495)). Accept `--source` outside a seat as a
  self-declared source ([#440](https://github.com/mvschwarz/openrig/pull/440)). Name the daemon asked when a queue ID isn't found
  ([#654](https://github.com/mvschwarz/openrig/pull/654)).
- Teach the route to the current project's context in onboarding and the
  bundled restore and reorientation skills: `rig context work-install` lists
  what the project declares, `--deliver` prints it all, and with several
  projects it stops with `project_required` until `--project <id>` picks one.
  Add placement guidance for project knowledge ([#679](https://github.com/mvschwarz/openrig/pull/679)).
- Validate rig specs locally without a daemon ([#566](https://github.com/mvschwarz/openrig/pull/566)).

### Behaviour changes

- Deliver a Claude send with an "unverified conversation" warning when the only
  objection is one mismatched launch token, such as after `/clear` ([#607](https://github.com/mvschwarz/openrig/pull/607)).
- Refuse `@` in pod and member IDs; `rig spec validate` can still pass such a
  spec, so run `rig spec preflight` ([#473](https://github.com/mvschwarz/openrig/pull/473)).
- Print a request-ID line to stderr on every `rig queue create` ([#495](https://github.com/mvschwarz/openrig/pull/495)).
- Exit 1 or 2 on failed daemon reads in `rig bootstrap`, `rig requirements`
  ([#202](https://github.com/mvschwarz/openrig/pull/202)), `rig env status` ([#382](https://github.com/mvschwarz/openrig/pull/382)), `rig plugin list`, `rig agent-image list`,
  `rig context list`, `rig specs ls` ([#577](https://github.com/mvschwarz/openrig/pull/577)), `rig start --all` ([#578](https://github.com/mvschwarz/openrig/pull/578)),
  `rig mode cite` ([#426](https://github.com/mvschwarz/openrig/pull/426)), `rig chatroom history` and `wait` ([#476](https://github.com/mvschwarz/openrig/pull/476)),
  `rig config reset` ([#284](https://github.com/mvschwarz/openrig/pull/284)) and `rig compact-plan` ([#579](https://github.com/mvschwarz/openrig/pull/579)); refuse
  `rig gateway human remove` when its queue lookup fails ([#531](https://github.com/mvschwarz/openrig/pull/531)); exit 1 from
  `rig plugin used-by` for an unknown plugin ([#262](https://github.com/mvschwarz/openrig/pull/262)).
- Refuse blank, non-numeric or negative `rig chatroom wait --timeout` values; a
  suffix is not a unit, so `30s` is 30 seconds and `2m` is 2 seconds ([#355](https://github.com/mvschwarz/openrig/pull/355),
  [#650](https://github.com/mvschwarz/openrig/pull/650)). Validate `rig ask --wake-timeout` ([#356](https://github.com/mvschwarz/openrig/pull/356)).
- Keep the rig record and block `--delete` when `rig down` can't confirm a
  session is absent ([#513](https://github.com/mvschwarz/openrig/pull/513)).
- Detach terminals viewing a seat session that ends, even with
  `detach-on-destroy off` ([#187](https://github.com/mvschwarz/openrig/pull/187)).
- Write Claude onboarding and trust to `<CLAUDE_CONFIG_DIR>/.claude.json` for
  permission-mode launches ([#565](https://github.com/mvschwarz/openrig/pull/565)) and to both files for classic launches when
  the daemon has `CLAUDE_CONFIG_DIR` set ([#592](https://github.com/mvschwarz/openrig/pull/592)); leave an already-provisioned
  file unwritten ([#595](https://github.com/mvschwarz/openrig/pull/595)) and a malformed one untouched ([#565](https://github.com/mvschwarz/openrig/pull/565)).
- Keep a user's own Claude status line and an unparseable settings file; such a
  seat reports unknown context usage and skips resume-token capture ([#497](https://github.com/mvschwarz/openrig/pull/497),
  [#500](https://github.com/mvschwarz/openrig/pull/500)).
- Take Claude terminal and locale variables from the seat's pane ([#326](https://github.com/mvschwarz/openrig/pull/326)), and
  pass `USER` and `LOGNAME` to seats ([#564](https://github.com/mvschwarz/openrig/pull/564)).
- Rename restore-check `seat.<s>.queue-file` to `seat.<s>.queue-store` ([#328](https://github.com/mvschwarz/openrig/pull/328));
  move an unlocated spec from red to yellow ([#631](https://github.com/mvschwarz/openrig/pull/631)); add the
  `rig.<name>.restore-preconditions` check ([#636](https://github.com/mvschwarz/openrig/pull/636)).
- Flag `handed_off_to` closures to a seat with no linked successor in a fixed
  24-hour window ([#604](https://github.com/mvschwarz/openrig/pull/604), [#341](https://github.com/mvschwarz/openrig/pull/341)); record one `closure-overdue` transition per claim
  ([#593](https://github.com/mvschwarz/openrig/pull/593)); warn on queue writes to unknown local seats ([#337](https://github.com/mvschwarz/openrig/pull/337)).
- Evaluate the 200 busiest families and mark `rig health` PARTIAL instead of
  failing ([#357](https://github.com/mvschwarz/openrig/pull/357)); name failed health sources as unavailable ([#626](https://github.com/mvschwarz/openrig/pull/626)).
- Turn notifications off with a warning for an invalid ntfy or webhook URL, and
  move URL credentials into a Basic Authorization header ([#149](https://github.com/mvschwarz/openrig/pull/149)).
- Refuse rig files that resolve outside the rig folder through a symlink when
  bundling ([#507](https://github.com/mvschwarz/openrig/pull/507)); refuse backslash-traversal and drive-letter entries and skip
  links when unpacking ([#292](https://github.com/mvschwarz/openrig/pull/292)); warn about missing or unreadable declared skills
  ([#259](https://github.com/mvschwarz/openrig/pull/259), [#274](https://github.com/mvschwarz/openrig/pull/274)).
- Bind a second TUI's control socket separately ([#205](https://github.com/mvschwarz/openrig/pull/205)); activate TUI controls
  on primary clicks only ([#549](https://github.com/mvschwarz/openrig/pull/549)).
- Parse local context pack names as YAML ([#370](https://github.com/mvschwarz/openrig/pull/370)); treat `my.host:/path` as remote
  for registered dotted hosts ([#368](https://github.com/mvschwarz/openrig/pull/368)); resolve single-quoted Slack secrets ([#376](https://github.com/mvschwarz/openrig/pull/376));
  give colon-version workflows new Library IDs ([#441](https://github.com/mvschwarz/openrig/pull/441)); stop writing kernel seat
  roles into shared `CLAUDE.md` or `AGENTS.md` ([#562](https://github.com/mvschwarz/openrig/pull/562)); keep blank lines in
  `rig transcript` ([#639](https://github.com/mvschwarz/openrig/pull/639)); print full rig names with `rig ps --full` ([#600](https://github.com/mvschwarz/openrig/pull/600)).

### Messaging and delivery

- Submit with tmux's named `Enter` key instead of `C-m` ([#540](https://github.com/mvschwarz/openrig/pull/540)).
- Retry an unreadable observation until the wait-for-idle deadline ([#603](https://github.com/mvschwarz/openrig/pull/603)), and
  report only observed facts in the `producer-link:` advisory ([#606](https://github.com/mvschwarz/openrig/pull/606)).
- Write pasted text through an owner-only temporary file ([#292](https://github.com/mvschwarz/openrig/pull/292)).
- Find panes whose working folder contains `|` ([#216](https://github.com/mvschwarz/openrig/pull/216)).
- Deliver subscriber-generated events once and in order ([#527](https://github.com/mvschwarz/openrig/pull/527)).
- Answer malformed JSON request bodies with 400 ([#587](https://github.com/mvschwarz/openrig/pull/587)).
- Compare `rig chatroom history --since` as instants ([#208](https://github.com/mvschwarz/openrig/pull/208)), and keep truncated
  ntfy titles ASCII ([#217](https://github.com/mvschwarz/openrig/pull/217)).

### Queue

- Escalate prompt-blocked work as one operator alert and resume wake retries
  once the prompt clears; keep unresolved operator routes for re-resolution
  instead of exhausting them ([#619](https://github.com/mvschwarz/openrig/pull/619), [#644](https://github.com/mvschwarz/openrig/pull/644)).
- Keep the retry path for an unclaimed baton whose wake the typing guard held
  ([#623](https://github.com/mvschwarz/openrig/pull/623)).
- Preserve shared watchdogs across park transitions ([#505](https://github.com/mvschwarz/openrig/pull/505)), and record fired
  receipts only for the latest park ([#210](https://github.com/mvschwarz/openrig/pull/210)).
- Skip stuck findings for asks already posted to their person ([#518](https://github.com/mvschwarz/openrig/pull/518)).
- Report unverified handoff custody on rows closed without a local successor
  ([#341](https://github.com/mvschwarz/openrig/pull/341)).
- Report a remote body cut off mid-response as an unknown outcome ([#336](https://github.com/mvschwarz/openrig/pull/336)).
- Keep writes addressed to this daemon's own host ID local ([#588](https://github.com/mvschwarz/openrig/pull/588)).
- Report a human-closed alert's real delivery outcome ([#296](https://github.com/mvschwarz/openrig/pull/296)).
- Retire stopped-session activity evidence ([#288](https://github.com/mvschwarz/openrig/pull/288)).
- Answer a non-numeric `whoami` recent limit with 400 ([#647](https://github.com/mvschwarz/openrig/pull/647)).

### Seats, launch and restore

- Skip damaged snapshots ([#207](https://github.com/mvschwarz/openrig/pull/207)), and order same-second snapshots and
  checkpoints by insertion ([#206](https://github.com/mvschwarz/openrig/pull/206), [#601](https://github.com/mvschwarz/openrig/pull/601)).
- Use the whole readiness allowance before timing out ([#530](https://github.com/mvschwarz/openrig/pull/530)).
- Relaunch a rig's last seat after `rig seat stop` ended the tmux server ([#325](https://github.com/mvschwarz/openrig/pull/325)).
- Remove members whose session already exited in `rig shrink` ([#431](https://github.com/mvschwarz/openrig/pull/431)).
- Address tmux sessions by exact name ([#449](https://github.com/mvschwarz/openrig/pull/449), [#614](https://github.com/mvschwarz/openrig/pull/614), [#625](https://github.com/mvschwarz/openrig/pull/625)), including sessions
  literally named `=name` ([#515](https://github.com/mvschwarz/openrig/pull/515)).
- Report failed Compose teardown ([#533](https://github.com/mvschwarz/openrig/pull/533)), and keep capture until a seat's
  termination is confirmed ([#538](https://github.com/mvschwarz/openrig/pull/538)).
- Keep periodic snapshot intervals longer than about 24.8 days ([#548](https://github.com/mvschwarz/openrig/pull/548)).
- Report a mutating handover's timeout as an unknown outcome ([#198](https://github.com/mvschwarz/openrig/pull/198)).
- Resolve `rig seat status` by canonical name ([#340](https://github.com/mvschwarz/openrig/pull/340)).
- Skip non-object transcript lines in `rig restore-packet write` ([#291](https://github.com/mvschwarz/openrig/pull/291)).
- Keep the previous recap when a recap write fails ([#209](https://github.com/mvschwarz/openrig/pull/209)).
- Report the identity hook's `tokenPersisted` from stored state ([#40](https://github.com/mvschwarz/openrig/pull/40)).

### Claude, Codex and Pi

- Press Enter once more on a visibly staged Claude startup prompt, and start
  with a warning instead of failing ([#598](https://github.com/mvschwarz/openrig/pull/598)); distinguish an unrecognized input
  box from a text mismatch ([#634](https://github.com/mvschwarz/openrig/pull/634), [#617](https://github.com/mvschwarz/openrig/pull/617)).
- Report the later reset when both Claude limits are used up ([#455](https://github.com/mvschwarz/openrig/pull/455)).
- Recognize the Codex 0.157 and 0.158 empty composer as idle, and a far
  status row as active ([#295](https://github.com/mvschwarz/openrig/pull/295)).
- Stage long Pi commands outside the terminal line limit ([#212](https://github.com/mvschwarz/openrig/pull/212)), reject failed
  Pi startup responses ([#213](https://github.com/mvschwarz/openrig/pull/213)), and run runtime version probes from a valid
  folder with a stated failure reason ([#471](https://github.com/mvschwarz/openrig/pull/471)).

### Slack

- Render ordinary https evidence links as links ([#89](https://github.com/mvschwarz/openrig/pull/89)).
- Search up to 10 history pages before re-posting an ambiguous post ([#395](https://github.com/mvschwarz/openrig/pull/395)).
- Warn about missing optional scopes in `rig slack verify` ([#334](https://github.com/mvschwarz/openrig/pull/334)), and explain
  an unavailable person registry in `rig slack enable` ([#332](https://github.com/mvschwarz/openrig/pull/332)).
- Redact upload titles ([#302](https://github.com/mvschwarz/openrig/pull/302)), and stop private downloads at their size bound
  ([#333](https://github.com/mvschwarz/openrig/pull/333)).
- Scope inbound deduplication by channel ([#452](https://github.com/mvschwarz/openrig/pull/452)), keep concurrent dead-letter
  work ([#377](https://github.com/mvschwarz/openrig/pull/377)), and settle a stopped socket loop ([#387](https://github.com/mvschwarz/openrig/pull/387)).

### TUI

- Back off repeated stream drops ([#380](https://github.com/mvschwarz/openrig/pull/380)), bound stream header waits ([#546](https://github.com/mvschwarz/openrig/pull/546)),
  follow standard SSE framing ([#535](https://github.com/mvschwarz/openrig/pull/535)), and close refused or late streams ([#204](https://github.com/mvschwarz/openrig/pull/204),
  [#543](https://github.com/mvschwarz/openrig/pull/543)).
- Recognize application-cursor arrow keys ([#429](https://github.com/mvschwarz/openrig/pull/429)), keep command argument
  whitespace ([#443](https://github.com/mvschwarz/openrig/pull/443)), and decode control-socket UTF-8 across chunks ([#203](https://github.com/mvschwarz/openrig/pull/203)).
- Keep the local reader's selection in range ([#434](https://github.com/mvschwarz/openrig/pull/434)).
- Label retired and deferred slices ([#350](https://github.com/mvschwarz/openrig/pull/350)), show the served wave-map source
  ([#428](https://github.com/mvschwarz/openrig/pull/428)), show daemon adoption as N/A for a selected project ([#552](https://github.com/mvschwarz/openrig/pull/552)), and list
  current evidence before retained proof rounds ([#553](https://github.com/mvschwarz/openrig/pull/553)).

### CLI and hosts

- Count pane-only permission prompts in the `rig ps` attention total ([#180](https://github.com/mvschwarz/openrig/pull/180)).
- Say the daemon didn't respond, instead of calling it stopped, in `rig status`
  ([#349](https://github.com/mvschwarz/openrig/pull/349)), `rig start` ([#437](https://github.com/mvschwarz/openrig/pull/437)), `rig bootstrap`, `rig discover`, `rig workflow`
  and `rig workspace` ([#439](https://github.com/mvschwarz/openrig/pull/439)).
- Bound kernel readiness waits ([#363](https://github.com/mvschwarz/openrig/pull/363)) and workflow stream connection waits
  ([#381](https://github.com/mvschwarz/openrig/pull/381)).
- Keep remote daemon health verdicts in `rig host doctor` ([#396](https://github.com/mvschwarz/openrig/pull/396)), render remote
  `rig up` errors ([#329](https://github.com/mvschwarz/openrig/pull/329)), print `rig terminal open` HTTP errors ([#229](https://github.com/mvschwarz/openrig/pull/229)), and
  keep remote terminal session quoting ([#369](https://github.com/mvschwarz/openrig/pull/369)).
- Refuse out-of-range `rig usage top` windows ([#483](https://github.com/mvschwarz/openrig/pull/483)), and report seats with
  missing counters as unknown ([#582](https://github.com/mvschwarz/openrig/pull/582)).
- Refuse self-dependencies ([#286](https://github.com/mvschwarz/openrig/pull/286)) and stale mission composition plans ([#339](https://github.com/mvschwarz/openrig/pull/339)),
  warn about dangling dependencies after a slice move ([#263](https://github.com/mvschwarz/openrig/pull/263)), read CRLF
  frontmatter ([#378](https://github.com/mvschwarz/openrig/pull/378)), and stop seeding progress checkboxes ([#338](https://github.com/mvschwarz/openrig/pull/338)).

### Files, transfer and context

- Write config files atomically where the folder allows ([#576](https://github.com/mvschwarz/openrig/pull/576)), and keep the
  saved `rig.yaml` when `rig export` fails ([#640](https://github.com/mvschwarz/openrig/pull/640)).
- Stage local context packs before publishing them ([#583](https://github.com/mvschwarz/openrig/pull/583)).
- Recognize headings indented up to three spaces ([#584](https://github.com/mvschwarz/openrig/pull/584)), and keep fenced
  examples intact in the shipped address script ([#388](https://github.com/mvschwarz/openrig/pull/388)).
- Canonicalize context root aliases ([#436](https://github.com/mvschwarz/openrig/pull/436)), and report dangling symlinks only
  when they are ([#585](https://github.com/mvschwarz/openrig/pull/585)).
- Publish complete agent images, manifest last ([#580](https://github.com/mvschwarz/openrig/pull/580)).
- Make transcript tail reads progress on damaged UTF-8 ([#581](https://github.com/mvschwarz/openrig/pull/581)).
- Explain an unresolved refocus work node and fall back to the project chain
  ([#484](https://github.com/mvschwarz/openrig/pull/484)), and use `topology.root` in the shipped `compose.py` ([#486](https://github.com/mvschwarz/openrig/pull/486)).

### Specs, bundles, proof and workflows

- Preserve file modes ([#321](https://github.com/mvschwarz/openrig/pull/321)), handle read-only sources ([#575](https://github.com/mvschwarz/openrig/pull/575)) and create output
  folders ([#258](https://github.com/mvschwarz/openrig/pull/258)) in `rig bundle create`.
- Include built-in libraries in `rig plugin used-by` ([#262](https://github.com/mvschwarz/openrig/pull/262)).
- Resolve `openrig-home:` plugin paths ([#620](https://github.com/mvschwarz/openrig/pull/620)), and load the built-in core plugin
  from a custom `OPENRIG_HOME` ([#627](https://github.com/mvschwarz/openrig/pull/627)).
- Add `orientation: role` startup files and a role line in
  `rig queue whoami --json` and the refocus hook ([#562](https://github.com/mvschwarz/openrig/pull/562)).
- Support nested mission folders in lifecycle compilation ([#211](https://github.com/mvschwarz/openrig/pull/211)), proof
  evidence ([#394](https://github.com/mvschwarz/openrig/pull/394)) and the proof watcher ([#373](https://github.com/mvschwarz/openrig/pull/373)); include mission status in
  readiness revisions ([#366](https://github.com/mvschwarz/openrig/pull/366)); count slice-local review records ([#427](https://github.com/mvschwarz/openrig/pull/427)); include
  `README.md` nodes in execution views ([#438](https://github.com/mvschwarz/openrig/pull/438)); remove temporary receipts after
  failed proof writes ([#383](https://github.com/mvschwarz/openrig/pull/383)).
- Keep cached workflow versions through parse errors ([#508](https://github.com/mvschwarz/openrig/pull/508)) and while
  unfinished work uses them ([#512](https://github.com/mvschwarz/openrig/pull/512)), recover repaired rows in place ([#442](https://github.com/mvschwarz/openrig/pull/442)),
  detect same-second edits ([#435](https://github.com/mvschwarz/openrig/pull/435), [#572](https://github.com/mvschwarz/openrig/pull/572)), and keep cache removal within the
  scanned folder ([#433](https://github.com/mvschwarz/openrig/pull/433)).
- Probe bracketed IPv6 service targets ([#215](https://github.com/mvschwarz/openrig/pull/215)), and require every Compose
  replica to be healthy ([#218](https://github.com/mvschwarz/openrig/pull/218)).
- Treat folders starting with two dots as inside their parent ([#459](https://github.com/mvschwarz/openrig/pull/459), [#524](https://github.com/mvschwarz/openrig/pull/524)).

### Platform and setup

- Bracket IPv6 daemon hosts in CLI ([#461](https://github.com/mvschwarz/openrig/pull/461)) and daemon ([#509](https://github.com/mvschwarz/openrig/pull/509)) URLs, and probe
  IPv6 registered hosts ([#398](https://github.com/mvschwarz/openrig/pull/398)).
- End open event streams after a short grace period in `rig daemon stop`
  ([#324](https://github.com/mvschwarz/openrig/pull/324)).
- Sanitize pairing requester names and prune expired pairing requests ([#149](https://github.com/mvschwarz/openrig/pull/149)).

### Docs and skills

- Ship the README in the npm package ([#272](https://github.com/mvschwarz/openrig/pull/272)), and describe OpenRig as a network
  of agents ([#297](https://github.com/mvschwarz/openrig/pull/297), [#304](https://github.com/mvschwarz/openrig/pull/304)).
- Correct the help guide's known problems, the capability page and the rig-spec
  runtime list ([#468](https://github.com/mvschwarz/openrig/pull/468)); document Pi seat folders, models and environment ([#469](https://github.com/mvschwarz/openrig/pull/469))
  and HTTP readiness ([#214](https://github.com/mvschwarz/openrig/pull/214)).
- Remove unshipped references from shipped skills ([#467](https://github.com/mvschwarz/openrig/pull/467), [#510](https://github.com/mvschwarz/openrig/pull/510)), route simple
  seat additions to `rig grow` ([#406](https://github.com/mvschwarz/openrig/pull/406)), and explain attention checks and token
  correction ([#651](https://github.com/mvschwarz/openrig/pull/651)).
- Clarify help for `rig seat handover` ([#351](https://github.com/mvschwarz/openrig/pull/351)), `rig gateway human add` ([#354](https://github.com/mvschwarz/openrig/pull/354)),
  `rig broadcast --pod` ([#322](https://github.com/mvschwarz/openrig/pull/322)) and `rig context trace --seat` ([#323](https://github.com/mvschwarz/openrig/pull/323)).
- Explain cmux's socket mode change in the README ([#609](https://github.com/mvschwarz/openrig/pull/609)).
- Add contributor architecture maps, a `developing-openrig` skill and a roadmap
  ([#282](https://github.com/mvschwarz/openrig/pull/282), [#539](https://github.com/mvschwarz/openrig/pull/539)).

### Web UI

- Keep terminal UTF-8 intact across reads ([#456](https://github.com/mvschwarz/openrig/pull/456)).
- Write `metadata.status: complete` when completing a mission ([#386](https://github.com/mvschwarz/openrig/pull/386)).
- Show the newest recent observations ([#506](https://github.com/mvschwarz/openrig/pull/506)), report unobserved CLI versions as
  unknown ([#523](https://github.com/mvschwarz/openrig/pull/523)), and return 400 for unknown audit verbs ([#501](https://github.com/mvschwarz/openrig/pull/501)).

Thanks to everyone whose pull requests are in this release; they are listed in
the release notes. See [0.6.5 release notes](https://github.com/mvschwarz/openrig/releases/tag/v0.6.5) for known
issues.

## [0.6.4]

0.6.4 is the code tested and published as the 0.6.4-rc.1 release candidate, now the normal release. Only its version and these notes changed.

```
npm install -g @openrig/cli
```

It was cut from main at `afde814f`, and since then it has changed only by the bounded changes described here: the repairs below, the web UI default, and browser access with its docs page. If something breaks for you, please open an issue.

### Two changes you might notice

**The web UI is off by default.** The daemon no longer serves the web UI's pages or its terminal connection unless you turn it on with `rig config set ui.enabled true` and then stop and start the daemon. While it's off, opening the page shows those steps, and `rig ui open` prints them. The web UI is in maintenance mode; the CLI and the TUI are the supported ways to use OpenRig.

**The daemon checks which address and which web page a request comes from.** Nothing changes for the CLI, the TUI, agents, the queue, Slack, or other OpenRig hosts that reach this machine by its IP address, its own hostname or its own Tailscale name. Two cases now need one setting:

- If you reach the daemon by a custom DNS name, an `/etc/hosts` alias or a reverse-proxy domain, add that name to `OPENRIG_ALLOWED_HOSTS`.
- If a local app or development server on another port calls the daemon from a browser, add its origin to `OPENRIG_ALLOWED_ORIGINS`.

Each refusal says which setting to add, and both need a daemon restart. The details are in [Browser access and allowed addresses](https://github.com/mvschwarz/openrig/blob/v0.6.4/docs/reference/browser-access.md) ([#358](https://github.com/mvschwarz/openrig/pull/358), [#372](https://github.com/mvschwarz/openrig/pull/372)).

### Repairs made after the candidate was cut

These repairs went into the candidate after it was cut.

- **Bundles keep binary files intact.** `rig bundle create` re-encoded binary files in agent packages ([#245](https://github.com/mvschwarz/openrig/issues/245), [#257](https://github.com/mvschwarz/openrig/pull/257)).
- **Local commands reach the daemon you started.** A daemon started with `rig daemon start --port` is now the one other commands talk to ([#246](https://github.com/mvschwarz/openrig/issues/246), [#266](https://github.com/mvschwarz/openrig/pull/266)).
- **A rig's only seat can be relaunched fresh.** `rig seat launch --fresh --stop` on a single-seat rig no longer refuses after stopping the seat ended the tmux server ([#265](https://github.com/mvschwarz/openrig/issues/265), [#267](https://github.com/mvschwarz/openrig/pull/267)).
- **More time for Claude's capability check.** A managed Claude launch with an explicit permission mode first reads `claude --help`. That check now gets five seconds instead of one. Answers arriving within the longer budget can succeed; a timeout can still refuse the launch. Slow answers were reported when several seats started at once ([#260](https://github.com/mvschwarz/openrig/issues/260), [#271](https://github.com/mvschwarz/openrig/pull/271)).
- **Seats launch after an upgrade removes the old version.** Fresh launches and restores use the running version's built-in startup files instead of failing on paths into the removed install ([#261](https://github.com/mvschwarz/openrig/issues/261), [#269](https://github.com/mvschwarz/openrig/pull/269)).
- **Claude seats take messages after a full down and up.** When a managed Claude seat resumes in auto mode, it accepts ordinary messages again once OpenRig confirms the same Claude process is running in its pane. A resume it can't confirm asks for your attention instead of starting a fresh conversation ([#287](https://github.com/mvschwarz/openrig/pull/287), toward [#273](https://github.com/mvschwarz/openrig/issues/273)).
- **Natively installed Claude is recognized.** OpenRig recognizes a native Claude install behind its managed shell wrapper, including versioned install paths. When it can't observe the runtime, ordinary delivery goes ahead with a warning; a pane that is plainly an idle shell, or the wrong recipient, is still refused ([#310](https://github.com/mvschwarz/openrig/pull/310), a follow-up to [#197](https://github.com/mvschwarz/openrig/issues/197)).
- **Restoring an older Claude seat keeps an uncertain launch.** If the resume check can't tell whether the conversation came back, the restore keeps the new session and asks for attention instead of closing it ([#345](https://github.com/mvschwarz/openrig/issues/345), [#346](https://github.com/mvschwarz/openrig/pull/346)).
- **Replacing proof files doesn't write through links.** `rig proof add --replace` now swaps in a new file, so a symlinked or hard-linked artifact no longer overwrites the other path's contents ([#307](https://github.com/mvschwarz/openrig/pull/307)).
- **Slack keeps long messages, and retry errors stay contained.** A message from a registered person is stored with its complete text; before, anything past 1,800 characters was lost. A storage error while the gateway retries undelivered events is now logged instead of escaping ([#361](https://github.com/mvschwarz/openrig/issues/361), [#375](https://github.com/mvschwarz/openrig/issues/375), [#404](https://github.com/mvschwarz/openrig/pull/404)).

### Everything else since 0.6.3

**Messaging and delivery.** An unverified runtime is reported separately from a stopped agent ([#240](https://github.com/mvschwarz/openrig/pull/240)). tmux reads use printable separators and a shell-free command path ([#179](https://github.com/mvschwarz/openrig/pull/179), [#167](https://github.com/mvschwarz/openrig/pull/167)). Native process checks no longer depend on your locale ([#239](https://github.com/mvschwarz/openrig/pull/239)). Event subscriptions cancelled during replay are released ([#233](https://github.com/mvschwarz/openrig/pull/233)). CLI request deadlines cover the whole response, and a body that fails after its headers is reported as an unknown outcome ([#201](https://github.com/mvschwarz/openrig/pull/201)).

**Queue, seats and rigs.** A blocked row keeps its park timer through a seat handover, and a rerouted row's periodic timer is retired ([#242](https://github.com/mvschwarz/openrig/pull/242)). Closed queue items show the right pickup state ([#176](https://github.com/mvschwarz/openrig/pull/176)). Discovery claims survive background rescans ([#237](https://github.com/mvschwarz/openrig/pull/237)). A seat launch that times out reports an unknown outcome ([#191](https://github.com/mvschwarz/openrig/pull/191)). Attaching accepts runtime guards for existing nodes ([#228](https://github.com/mvschwarz/openrig/pull/228)). Kernel Claude seats get the shared activity hooks ([#178](https://github.com/mvschwarz/openrig/pull/178)). An unset native Claude config selection stays unset ([#225](https://github.com/mvschwarz/openrig/pull/225)). Importing YAML over a stopped rig with the same name archives the old one and shows its ID and unarchive command ([#196](https://github.com/mvschwarz/openrig/pull/196)).

**Files, transfer and context.** SSH, rsync and Herdr output keeps UTF-8 intact across chunks ([#230](https://github.com/mvschwarz/openrig/pull/230), [#241](https://github.com/mvschwarz/openrig/pull/241)). Local rsync directory operands are preserved ([#231](https://github.com/mvschwarz/openrig/pull/231)). Atomic file edits keep the executable bit ([#235](https://github.com/mvschwarz/openrig/pull/235)). File-shaped entries are projected instead of failing ([#185](https://github.com/mvschwarz/openrig/pull/185)). Oversized suffix ranges are clamped ([#234](https://github.com/mvschwarz/openrig/pull/234)). Headings inside fenced examples aren't treated as context addresses ([#236](https://github.com/mvschwarz/openrig/pull/236)). `rig env status` says when a service receipt is stale ([#232](https://github.com/mvschwarz/openrig/pull/232)).

**Platform and setup.** Codex readiness works with providers other than OpenAI ([#222](https://github.com/mvschwarz/openrig/pull/222)). Removing Codex activity hooks leaves the rest of your config untouched ([#186](https://github.com/mvschwarz/openrig/pull/186)). Daemon liveness on Windows no longer uses `ps` ([#173](https://github.com/mvschwarz/openrig/pull/173)). Module URLs and transcript paths are portable ([#168](https://github.com/mvschwarz/openrig/pull/168)). `ps` rows whose command name contains spaces are kept ([#82](https://github.com/mvschwarz/openrig/pull/82)).

**Onboarding and repository.** The onboarding text that new seats read now covers both ways a build goes wrong, and the skills router says a project, rig or machine may add its own skills ([#303](https://github.com/mvschwarz/openrig/pull/303)). Release checks skip tag diffs when old tags are absent ([#152](https://github.com/mvschwarz/openrig/pull/152)), and security and integration PRs are asked for practical scenarios ([#224](https://github.com/mvschwarz/openrig/pull/224)).

Fixes merged to main after this candidate was cut, including many community contributions, aren't in this release. They'll ship in the next release, with their credits.

### How it was tested

Most installed and real-agent results below come from earlier builds of this candidate. The final package received the package-content/stock check and the affected Slack component checks; unchanged-path evidence was carried forward through checked package deltas.

- **Required checks:** the integrated release changes passed their recorded CI runs. The release checks cover build and packaging, types, repository checks, package test suites and an installed-package scenario.
- **Scripted checks without real agents:** installed copies of candidate builds ran the repository's scripted checks. Three known failures remain: two cases in plugin usage reporting ([#251](https://github.com/mvschwarz/openrig/issues/251), fixed on main for the next release), and `rig proof add --file` dropping a leading byte order mark from the stored file ([#250](https://github.com/mvschwarz/openrig/issues/250)).
- **A fresh first-time install** ran Claude-only, Codex-only and mixed teams through useful work, with seats handing work and review results to each other, then a warm resume and a graceful reboot. The tester approved the providers' ordinary permission prompts as a first-time user would.
- **Real Claude Code agents on a test server:** after a full down and up, a Claude seat took and answered an ordinary message, carried on with its own queue work, and kept its conversation through a daemon restart.
- **The final package's Slack checks:** tests of the installed Slack components kept long inbound messages whole. In both retry-fault cases, the gateway logged the error, kept running and delivered the event once on the next automatic retry. These used synthetic connections on Linux with the package's existing dependencies. They aren't a live Slack test or a fault trial of the whole daemon.

**Tested environments**, from the run receipts. Unlisted versions are not established by this summary.

| Run | Platform | Versions |
|---|---|---|
| Fresh install | macOS on Apple silicon | Claude Code 2.1.286, then 2.1.287 after the warm resume (the launcher version changed between phases); Codex 0.159.3; Node 24.21.0 |
| Test server | Ubuntu Linux, x86-64 | Claude Code 2.1.220, Codex 0.145.0 |
| Final Slack checks | Linux, x86-64 | Node 22.22.1; no providers |

The tested release-candidate package's SHA-256 is `5344a48a747629f71d4427ce52d24e6e1034e9097b4d5d34ec125d5396fa66b6`; 0.6.4 differs from it only in its version and release notes. The 0.6.4 package SHA-256 is `251f3622587eef7f84289292a90547dec3cc5b53a89c93600c3296da91d7445f`.

### Known limits

- **A restore can report a problem with a seat that works.** In the test-server run, `rig up` after a full down exited with an error, reporting that the Claude seat needed attention, while that seat went on to take and answer an ordinary message. `rig restore-check` also reported a failure for that rig ([#273](https://github.com/mvschwarz/openrig/issues/273)).
- **Codex under its default sandbox.** In the test-server run, Codex 0.145.0 under its default workspace-write sandbox could not reach the local daemon, blocking its queue work ([#275](https://github.com/mvschwarz/openrig/issues/275)). That run did not prove cross-seat queue handoffs; its successful queue continuation was Claude working its own row.
- **After a reboot** the daemon doesn't come back on its own. Start it with `rig daemon start`, then bring your rig back with `rig up <name>`.
- **Stopping the daemon** can report a timeout while closing connections ([#166](https://github.com/mvschwarz/openrig/issues/166)).
- **Setup's optional cmux step** can report an error.
- **Browser access** protects against unknown web pages and names. It isn't complete browser isolation, so keep the daemon on loopback or your tailnet. The browser-access page lists its other limits.
- **Windows** wasn't tested.

### Thanks

To the people whose pull requests are in this release: [@rudycelekli](https://github.com/rudycelekli), [@nvtoan0201-swe](https://github.com/nvtoan0201-swe), [@MTG-Thomas](https://github.com/MTG-Thomas), [@hobostay](https://github.com/hobostay), [@hoklims](https://github.com/hoklims), [@mvdpoel](https://github.com/mvdpoel), [@oodadoudou](https://github.com/oodadoudou) and [@Coder8124](https://github.com/Coder8124).

And to the people whose reports shaped it: [@m3ac-AllbrittenJ](https://github.com/m3ac-AllbrittenJ) for [#260](https://github.com/mvschwarz/openrig/issues/260) and [#261](https://github.com/mvschwarz/openrig/issues/261), [@rudycelekli](https://github.com/rudycelekli) for [#361](https://github.com/mvschwarz/openrig/issues/361) and [#375](https://github.com/mvschwarz/openrig/issues/375) and their fixes, [@korallis](https://github.com/korallis) for the park-timer finding in [korallis/agent-stack#61](https://github.com/korallis/agent-stack/pull/61), and [@dmelo](https://github.com/dmelo) for [#197](https://github.com/mvschwarz/openrig/issues/197).

## [0.6.3]

- Recognize running managed Claude Code seats behind OpenRig's shell wrappers
  using pane lineage, foreground process and native session identity checks.
  This repairs the 0.6.2 messaging refusal reported by
  [@dmelo](https://github.com/dmelo) in
  [#197](https://github.com/mvschwarz/openrig/issues/197)
  ([#220](https://github.com/mvschwarz/openrig/pull/220)).
- Clean up unusable snapshot helpers when their ownership is proven, instead
  of accumulating them on repeated attempts. Thanks to
  [@z4cc](https://github.com/z4cc) for
  [#188](https://github.com/mvschwarz/openrig/issues/188)
  ([#189](https://github.com/mvschwarz/openrig/pull/189)).
- Keep archived duplicate rigs out of seat-reference resolution and preserve
  another live seat's session and queue work when removing a stale node.
  Thanks to [@Farkinell](https://github.com/Farkinell) for
  [#174](https://github.com/mvschwarz/openrig/issues/174)
  ([#181](https://github.com/mvschwarz/openrig/pull/181)).

- Protect proof media from artifact writes: reject binary artifact bodies and
  require an explicit `--replace` to overwrite an existing Markdown artifact
  ([#177](https://github.com/mvschwarz/openrig/pull/177)). Repository script tests
  also run serially to prevent interference from shared build outputs
  ([#221](https://github.com/mvschwarz/openrig/pull/221)).

See [0.6.3 release notes](docs/releases/v0.6.3.md) for the verification limits.
Source regression coverage does not establish installed Claude/Fedora delivery.

## [0.6.2]

- Start with two Claude Code agents, two Codex agents, or a Claude owner and
  Codex checker, using the same first-project task and review path. Agent-guided
  setup recommends a scoped `rig` command allowance after your explicit choice;
  broader permissions remain separate
  ([#147](https://github.com/mvschwarz/openrig/pull/147)).
- Install schema-version-2 bundles into `--target` and launch from those retained
  files. Local CLI bundle paths resolve from your working directory; conflicting
  target files are preserved ([#146](https://github.com/mvschwarz/openrig/pull/146)).
  Without `--target`, `rig up <file>.rigbundle` installs into your current directory, so run it from the project folder you want.
- Refuse message delivery into a bare shell where an agent runtime should be
  running ([#150](https://github.com/mvschwarz/openrig/pull/150), fixes
  [#142](https://github.com/mvschwarz/openrig/issues/142)).
- Preserve the named target during managed launches after a tmux/host restart,
  instead of confusing it with an old bare pane binding; existing identity checks
  remain. Thanks to [@diaztunjano](https://github.com/diaztunjano) for reporting
  [#141](https://github.com/mvschwarz/openrig/issues/141), addressed by
  [#151](https://github.com/mvschwarz/openrig/pull/151).
- Repair self-host sender identity, tmux window parsing, Codex hook-path
  canonicalization, Pi input editing, TUI health display and restore diagnostics;
  carry runtime hints to Herdr and allow configured Anthropic endpoint forwarding.
  See the [community fixes and credits](docs/releases/v0.6.2.md#community-fixes).

See [0.6.2 release notes](docs/releases/v0.6.2.md) for usage and compatibility.
Installed first-use and reboot/power-loss verification remain pending; these
source changes do not establish those outcomes.

## [0.6.1]

- One version-matched agent help guide: `rig context get help`, also available
  inside the installed package when the CLI cannot run. It links setup, restart,
  permissions and instance guidance, with a support route at hello@openrig.dev
  ([#113](https://github.com/mvschwarz/openrig/pull/113)).
- `rig view show execution --project <catalog-id> --mission <mission>` selects
  a catalogued project's missions. Thanks to
  [@dajiaohuang](https://github.com/dajiaohuang)
  ([#105](https://github.com/mvschwarz/openrig/pull/105)).
- Recognize the Codex `»` conversation prompt during startup/resume checks,
  including after a dismissed hook-review panel. Unresolved menus remain gates.
  Thanks to [@dajiaohuang](https://github.com/dajiaohuang)
  ([#111](https://github.com/mvschwarz/openrig/pull/111)).
- Repair the bundled Vault skill's frontmatter and check shipped skill headers
  ([#115](https://github.com/mvschwarz/openrig/pull/115)); remove historical
  development evidence from the public source tree
  ([#118](https://github.com/mvschwarz/openrig/pull/118)) and the retired TUI
  drivability prototype ([#119](https://github.com/mvschwarz/openrig/pull/119)).
- Run eight PR test jobs, including the UI suite and one installed queue-durability
  scenario with an intentional failure control
  ([#117](https://github.com/mvschwarz/openrig/pull/117)). This does not cover all
  historical scenarios or every platform.
- Parse SQLite boot timestamps as UTC on non-UTC hosts so current identity and
  context readings are compared with the correct generation start time. Thanks
  to [@Coder8124](https://github.com/Coder8124)
  ([#124](https://github.com/mvschwarz/openrig/pull/124)).
- Recognize headerless Codex conversations with custom status-line field order
  and mixed-case model names ([#125](https://github.com/mvschwarz/openrig/pull/125));
  thanks to [@Hexgunner69](https://github.com/Hexgunner69) for the report and
  [@Aummadour](https://github.com/Aummadour) for regression cases. The separate
  stale restore-warning issue is not fixed by this change.
- Resolve a linked worktree's Git metadata directories for Codex fresh launches
  instead of passing its `.git` file as a directory
  ([#126](https://github.com/mvschwarz/openrig/pull/126)); thanks to
  [@mgall-ibizdigital](https://github.com/mgall-ibizdigital) for the report and
  suggested approach.

See [0.6.1 release notes](docs/releases/v0.6.1.md) for changes and compatibility
limits. Slack manifest/setup assistance and Rig Stream classification remain
experimental; no new validation of those experiments is claimed.

## [0.6.0]

- **Breaking:** OpenRig requires Node.js 22 or 24 and uses better-sqlite3 13.
  Node 20 is no longer supported, and the install check refuses it; Node 26 is
  untested. Switch Node, then reinstall the CLI; existing
  data is migrated in place. See [Moving off Node 20](README.md#moving-off-node-20).
  Thanks to [@jimallen](https://github.com/jimallen) for reporting the Node 26
  install failure and proposing the upgrade ([#16](https://github.com/mvschwarz/openrig/pull/16)).
- Choose permissions per seat for future launches with
  `rig seat set-permissions <seat> --mode <mode> --reason <text>`. Codex
  `full_bypass` now also sets `-a never`; Claude Code modes such as `auto` are
  accepted only when the managed executable supports them. Rig-level verbs move
  to `rig policy permissions …`, with the old verbs kept as aliases. Thanks to
  [@DoowanKang](https://github.com/DoowanKang) ([#30](https://github.com/mvschwarz/openrig/issues/30))
  and [@djogss](https://github.com/djogss) ([#33](https://github.com/mvschwarz/openrig/issues/33)).
- Protect a seat where you type by hand with `rig seat set-typing-guard`. While it
  is on, automatic messages and wakes are held instead of typed in; the default is
  unchanged. Thanks to [@some-marketing](https://github.com/some-marketing)
  ([#48](https://github.com/mvschwarz/openrig/issues/48)).
- Experimental: `rig slack manifest` prints the Slack app manifest offline, with a
  prefilled create-app link, and a new setup guide describes the manual steps.
  Creating the app remains a step you do in Slack, and the steps have not been
  confirmed against a real app creation. The existing Slack connector is not
  experimental.
- Open a whole rig in Herdr from the TUI (`term ▸ rig <name>`), up to 16 seats per
  tab in a workspace named after the rig; the empty starting tab is closed only
  when that is confirmed safe. Thanks to [@shintaii](https://github.com/shintaii)
  ([#26](https://github.com/mvschwarz/openrig/issues/26)).
- Pi seat activity reports carry the occupant generation and are accepted only
  for the seat's current occupant. Thanks to
  [@DoowanKang](https://github.com/DoowanKang) ([#29](https://github.com/mvschwarz/openrig/issues/29)).
- The kernel starter summary identifies the library preview and explains automatic
  runtime-variant selection. Thanks to [@tgrundtvig](https://github.com/tgrundtvig)
  ([#21](https://github.com/mvschwarz/openrig/issues/21)).
- Codex seats launch with `--no-daemon` when supported. Thanks to
  [@reisalbuquerque](https://github.com/reisalbuquerque) ([#69](https://github.com/mvschwarz/openrig/issues/69)).
- Missions without a `metadata` block no longer fail the readiness reader. Thanks
  to [@shravansumanthanan](https://github.com/shravansumanthanan) for the fix and
  [@kainne44](https://github.com/kainne44) for the report
  ([#72](https://github.com/mvschwarz/openrig/issues/72)).
- Experimental and optional, off by default: a classifier seat can have Jev,
  through OpenRouter, label Rig Stream observations. Check, turn on or turn off
  with `rig project experimental status|enable|disable --config <file>`, then run
  one bounded foreground `rig project wake … --experiment <file>`. Labels are
  advisory, with no accuracy or reliability claim, and the feature may be
  incomplete. See [stream classification](docs/reference/stream-classifier-worker.md).
- Report problems with either experiment through a
  [GitHub issue](https://github.com/mvschwarz/openrig/issues/new/choose) or a pull
  request ([CONTRIBUTING.md](CONTRIBUTING.md)).

Includes [#77](https://github.com/mvschwarz/openrig/pull/77),
[#84](https://github.com/mvschwarz/openrig/pull/84) by
[@mvdpoel](https://github.com/mvdpoel), [#91](https://github.com/mvschwarz/openrig/pull/91)
and [#94](https://github.com/mvschwarz/openrig/pull/94).

Release preparation: [#109](https://github.com/mvschwarz/openrig/pull/109).
An ordinary candidate-tarball install with real postinstall passed on fresh
macOS 15 ARM64 / Node.js 22.22.1, including SQLite 13, all 89 migrations,
write/reopen and unauthenticated daemon startup/shutdown. Fresh Node 24 install
and authenticated native fresh/resume/fork permission enforcement were not
completed. See the [verification scope](docs/releases/v0.6.0.md#verification-scope)
and [known limitations](docs/releases/v0.6.0.md#known-limitations). The final
artifact will be separately bound to the merged release commit.

## [0.5.17]

- Install the CLI with Bun as well as npm: `bun add -g @openrig/cli`. The package
  no longer depends on the unpublished `@openrig/daemon`; it imports the daemon
  copy it already ships, which also makes the package smaller. OpenRig still runs
  on Node.js, and Bun may block the package's postinstall check. Thanks to
  [@drewpayment](https://github.com/drewpayment) for reporting this
  ([#66](https://github.com/mvschwarz/openrig/issues/66)).

Includes [#68](https://github.com/mvschwarz/openrig/pull/68). The Node support
range and SQLite version are unchanged.

## [0.5.16]

- Let a rig write Claude Code's managed instruction blocks to `CLAUDE.local.md`
  instead of a tracked `CLAUDE.md`, with `managed_blocks: { claude-code: CLAUDE.local.md }`.
  The default stays `CLAUDE.md`, and Codex stays on `AGENTS.md`. Blocks already
  written to `CLAUDE.md` are not moved; remove them by hand after switching.
  Thanks to [@hvpaiva](https://github.com/hvpaiva) for reporting and proposing
  this ([#25](https://github.com/mvschwarz/openrig/issues/25)).
- Add an advisory portability report for pull requests. It lists added lines
  that contain machine-, network- or account-specific values. Findings never
  fail the check; operational errors, such as a git failure, still do.
- Show badges and a short demo of agents working in the README.

Includes [#54](https://github.com/mvschwarz/openrig/pull/54) and
[#56](https://github.com/mvschwarz/openrig/pull/56) by
[@mvschwarz](https://github.com/mvschwarz). The Node support range and SQLite
version are unchanged.

## [0.5.15]

- Recognize Codex through shell and Node launchers during startup and recovery,
  while keeping uncertain process identity visible.
- Skip recognized Codex update notices without installing provider updates, and
  give clearer startup recovery guidance, including `rig up <name> --existing`.
- Add the OpenRig Software Factory recipe and worked example for continuing
  reviewed work, with incremental team growth using `rig grow`.
- Guide agents through user-chosen command permissions, preserving existing rules
  and explaining project versus user scope. Permission defaults are unchanged.
- Explain provider hooks, workspace trust and other machine changes before the
  first launch.
- Show Pi replies and tool progress, retain managed OpenRig context in shell
  tools, and report bounded provider errors without exhausted-retry duplicates.
- Submit pasted Pi messages explicitly and handle input beyond the terminal's
  canonical buffer limit, including cancellation and oversized-input recovery.
- Add a guarded retry for an added seat whose first startup failed during resource
  projection; retain its complete original configuration for recovery.

Pi support remains qualified and supervised: controlled coding and continuity
were verified, but ordinary useful-task completion and unattended teamwork remain
unverified. Shipped permission defaults, the Node support range and SQLite version
are unchanged; project work-policy features are outside this release.

Includes [#37](https://github.com/mvschwarz/openrig/pull/37) by
[@danielkuykendall23-boop](https://github.com/danielkuykendall23-boop), and
[#38](https://github.com/mvschwarz/openrig/pull/38),
[#39](https://github.com/mvschwarz/openrig/pull/39),
[#45](https://github.com/mvschwarz/openrig/pull/45) and
[#46](https://github.com/mvschwarz/openrig/pull/46) by
[@mvschwarz](https://github.com/mvschwarz).

**Known compatibility limitation:** on macOS arm64 with Node 24, SQLite dependency
installation can fail when a suitable prebuilt binary is unavailable, and
compiler-built SQLite has also shown runtime cleanup failures. Use Node 22 on
that platform for now; the declared Node support range is unchanged.
See [the release notes](docs/releases/v0.5.15.md) for starting commands and guidance.

## [0.5.14] - 2026-09-14

VM inspection was accepted: generally zero-to-two-second loading with
occasional timeouts, formatting, icon colors and default views. This is an
observed result, not a general latency or availability guarantee. The completed
single-consumer Slack/phone exercise remains evidence for unchanged notifications.

- Enter a confirmed running rig directly, with responsive Help, Skip and Local
  during slow or unverified startup.
- Keep the navigator and labelled useful content during page/rig changes, slow
  reads and failures; preserve scope identity, passive prior content and confirmed
  removal semantics. Read the selected rig before unrelated fleet details.
- Send complete bounded human briefs with related thread detail, distinguish
  quiet FYIs from decisions, and retain delivery/reply correlation.
- Find instance-wide Human requests and delivered Updates in Feed; open Health,
  Configuration and Connections under System, with six top-level entries.
- Browse Feed categories, explicitly expand Specs kinds and Derived terminal
  views, and find Saved views without expanding the whole catalog.
- Read mission outcomes, current or planned owner, blockers and next dependencies
  above slice boxes at both terminal widths. Native accepted judgments drive
  completion; assigned or reopened work and mission lifecycle remain distinct.
- Reduce repeated terminal inventory work while preserving saved-view preview
  and explicit Herdr Open; no general latency improvement is claimed.
- Keep primary queue facts readable when optional blocker descriptions fail;
  bound fleet reads across stages and avoid duplicate policy/receipt read work.
- Reduce restore/startup inventory scans with selective event indexes, preserving
  history and projection results; private replay is not a live latency guarantee.
- Preserve nullable identity provenance during queue-history archival. Shared
  history, RECENT and OWNER/receipt readers now include archived records;
  unknown historical provenance stays null rather than being reconstructed.

Root, CLI, daemon and web UI are `0.5.14`; terminal TUI remains `0.1.0`.
Migration head advances to `084_inventory_event_indexes`, following review read
indexes in 083, archive identity provenance in 082 and explicit human-intent fields
in migration 081. Private installed review and controlled notification checks
retain their exact candidate and
runtime attribution. See [the release notes](docs/releases/v0.5.14.md) for
operator guidance and verification limits.

Known limitations: the inherited CLI health-check deadline can reject a queue
command before its request is sent; that defect and occasional server delay are
not fixed here. Same-candidate recovery did not establish durable responsiveness.
Bundled Workflow Specs can disappear from discovery when an upgrade changes the
install directory; that fix is explicitly deferred beyond 0.5.14. Recorded
shutdown/config-preservation uncertainties and the prior recorder-write failure
remain disclosed.

## [0.5.13] - 2026-09-10

**Status**: release candidate, unpublished. Exact-cut substance review,
release verification and publication remain pending; live adoption is separate.

- Enter the TUI with useful Help, Skip and local intent reading even while
  the daemon is unavailable or its state is unverified.
- Choose a project, read its current sources and follow links, then return
  to the same place without confusing projects that share a name.
- Separate requests needing human action from updates in ATTENTION, and
  inspect their source without implying approval.
- Preview saved or derived terminal views before deliberately opening them;
  navigate CONFIG, Help and health with readable values at narrow widths.
- Choose scoped human-led or delegated oversight and retain current context,
  assessment and action evidence without claiming improved behavior.
- Update Git-backed context through an explicit merge that preserves local
  authorship, conflicts and the distinction between selected and consumed bytes.

Root, CLI, daemon and web UI are `0.5.13`; terminal TUI remains `0.1.0`.
Migration head advances to `080_scoped_operating_posture`. Natural behavioral
effect remains **UNOBSERVED** and human time cost **UNMEASURED**. The default
multi-client control-socket limitation remains disclosed and unfixed.
See [the full release notes](docs/releases/v0.5.13.md) for usage and proof limits.

## [0.5.12] - 2026-09-09

**Status**: release candidate; exact-cut review, final verification and
publication remain pending.

- Record authorized proof judgments and corrections once; derive affected
  slice, mission and project readiness with attributable evidence.
- Inspect authored versus running graphs, deliberately adopt supported
  revisions, and reconcile ambiguous operations without duplicate work.
- Discover exception ownership before failure; admit dependency-failure
  tasks/wakes atomically and recover one occurrence without hiding another.
- Keep healthy unchanged waits quiet while preserving change-driven wake,
  bounded recovery and explicit expansion of compact reads.
- Enter through bare interactive `rig` for normal startup and selective
  return, preserving conversation history or requesting an explicit fresh start.
- Browse general instance settings and provenance in CONFIG, with Slack as
  one subsection and passive, secret-safe inspection.

Root, CLI, daemon and web UI are `0.5.12`; terminal TUI remains `0.1.0`.
Migration head remains `079_workflow_lifecycle_parallel`. Accepted development
and native evidence retains its original attribution; release preparation does
not imply a new human usability study, full-platform run or public adoption.
See [the full release notes](docs/releases/v0.5.12.md) for operational guidance
and known limits.

## [0.5.11] - 2026-09-07

**Status**: release candidate; final verification and publication remain pending.

- Start useful repository work with the focused `first-project` owner/checker
  team and an attachable shared kernel TUI.
- Inspect workflow owners and waits, declared spec purpose, effective instance
  configuration, and human connection state in the ordinary TUI.
- Navigate with command completion, readable Recent activity, and persistent
  timezone selection. Unverified daemon probes no longer read as confirmed down.
- Reuse project release profiles that retain both the release ceremony and the
  actual post-release boundary, independently of successor scope.
- Preserve context delivery and generation evidence; honor authored startup
  proof selection; improve exception routing, bounded shutdown receipts,
  startup child identity, and cross-host origin attribution.
- Diagnosis `show`/`list --json` now return summaries; use `--full --json`
  for complete evidence. Queue previews also print an exact full-read command.

Root, CLI, daemon, and web UI are `0.5.11`; terminal TUI remains `0.1.0`.
Migration head remains `079_workflow_lifecycle_parallel`.

The health-agent experiment remains a POC, and the Herdr journey requires no
plugin. Neither is a new cold-agent architecture or a plugin/adoption claim.
See [the full release notes](docs/releases/v0.5.11.md) for operational guidance
and the retained verification limits.

## [0.5.7] - 2026-09-01

**Status**: release-cut candidate. Final release-wide verification and public
publish remain release-manager gates.

### Summary For Installing Agents

- **Package versions**: root, CLI, daemon, and web UI are `0.5.7`; the terminal
  TUI remains `0.1.0`.
- **Migration**: head advances `076` → `077_node_session_source`; normal daemon
  startup applies the ordered migration list automatically.
- **Theme**: elastic topology lifecycle and coherent work delivery.

### Elastic topology lifecycle

- Create a rig without hand-authored YAML; grow existing or new pods in single
  or batch operations; and preserve faithful spec show/export, including a
  member's declared agent-image source.
- Refuse unsafe shrink while work is active. Explicit drain fallback preserves
  queue identity and state, checks that the destination session is live, and
  removes only the intended target; ordinary cleanup stays direct.

### Coherent work delivery

- Compose product-journey SDLC context across world, project, mission, and
  slice layers, with useful non-overwriting scaffold defaults.
- Accept optional project YAML enrichment with explicit warnings and default
  fallback, load Markdown by section address, and support explicit project
  selection, switching, root isolation, and ambiguity refusal.
- Project the complete catalog of public plugin-only skills together with the
  helper files their instructions reference.

### Deferred and post-release

- Restore honesty is deferred to `0.5.8`.
- Cleaned parent-host two-project dogfood runs after release.

See [`docs/releases/v0.5.7.md`](docs/releases/v0.5.7.md) for the full notes.

## [0.5.6] - 2026-08-30

**Status**: shipped; **"world-building as context engineering."** OpenRig 0.5.6 ships the context system's next layer, makes long-running agents durable, and makes messages to humans trustworthy. Three themes: the context a seat runs on is structured, tagged, and verifiable; an agent seat can now outlive its own context window without a human managing the transition; and anything routed to a human carries proof of delivery. **v0.5.6 contains v0.5.5 in full.**

### Summary For Installing Agents

- **Package version**: bumps from `0.5.5`.
- **Migrations**: THREE new (apply automatically on daemon start; no manual steps). Head advances `073` → `076`:
  - `074_context_usage_watchdog.ts`
  - `075_context_usage_watchdog_generation.ts`
  - `076_owner_notification_levels.ts`
- **Node engines**: unchanged.
- **API surface**: existing commands remain; additive verbs and configuration below.
  - New verbs: `rig view show execution`, `rig scope resolve-notes`.
  - New watchdog condition: `usage-threshold` (`rig watchdog`).
  - New continuity policy: `compaction_strategy` in the AgentSpec (four modes) with a declared `mechanic`.
  - New reference docs at stable paths: `docs/reference/sdlc-conventions.md`, `docs/reference/mission-install.md`, `docs/reference/lore-routing.md`, `docs/reference/planning-dial.md`, `docs/reference/wave-sdlc.md`, `docs/reference/release-boundary.md`, `docs/reference/product-management-pass.md`.
- **Context packs**: 41 ship (up from 39).
- **Delivery defaults**: deliberately wide open (post at `NOTICE` and above, interrupt at `ALERT` and above). Tune down from measured volume with the two dials rather than pre-filtering.
- **Continuity modes**: opt-in per seat; unconfigured seats keep today's behavior exactly.

### The context system: structured, tagged, verifiable

- **The mission install.** A documented five-layer convention (`docs/reference/mission-install.md`) for installing project context into a seat: the pieces, their arrangement, the seat's own position, the current contract, and a derive-your-own-delta step that proves the install was consumed rather than skimmed.
- **Lore routing.** What a seat learns locally routes into addressable, rig-local lore packs (`docs/reference/lore-routing.md`) — carried with a maturity stage from birth, and structurally excluded from anything that ships.
- **Taxonomy everywhere.** Every pack entering `rig context` carries its class — WORLD / LORE / SKILLS / MISSION — surfaced in listings, with a loud refusal for untagged packs.
- **A public world pack with checkable claims.** The public onboarding pack is authored as atoms whose claims each carry a check that can fail, with the verifier shipped inside the pack — public content that cannot rot silently.
- **A complete, self-retrievable skill index.** The skill router's index now covers the full shipped set, is retrievable through the routes it teaches, and carries a recurrence test so coverage gaps stay found.
- **A substance gate for what ships.** A whole-surface review pass over every packaged file (bundle and npm surfaces included) runs as a named release step; this release shipped with all 5,316 packaged files passing.

### Continuity: seats that outlive their context windows

- **Continuity policies in the agent spec.** `compaction_strategy` is now live configuration with four modes: `default-compaction`, `managed-compaction`, `handover`, and `apprentice-handover`. Modes apply to Claude seats (positive runtime matching — Codex seats keep their native behavior) and resolve through the same spec-default < profile < member precedence as the rest of the agent spec.
- **The apprentice handover, automated.** A seat declaring `apprentice-handover` gets two armed triggers: near its context threshold, the system creates a fresh successor seat and runs its onboarding install; nearer the wall, it mints an owned handover work item for the seat that executes the swap. The executing seat is declared configuration (`mechanic:` on the policy) — never inferred from topology, and arming refuses loudly if it is missing.
- **Managed compaction with honest restores.** Seats in `managed-compaction` mode get a pre-compaction prep nudge (deposit your state before the window closes) and, after a configured restore, a durable receipt recording how much usable context the restore actually recovered — so a restore that silently refills the window instead of recovering width is visible.
- **Context-usage triggers as a primitive.** `rig watchdog` gains a usage-threshold condition: fire any command when a seat's context usage crosses a calibrated per-seat threshold. The continuity modes are built on it; your own automation can be too.

### The human layer: delivery you can prove

- **No more silent fall-through.** One destination resolver classifies every dispatch: terminal-bound seats use the terminal; registered humans and virtual seats route through the gateway; nothing falls through to a terminal lookup that cannot succeed. Unregistered external addresses get a structured, teaching refusal.
- **Delivery receipts on the work item.** Every gateway post writes its receipt atomically on the queue row: `posted` (with the message timestamp and channel), `transport-failed` (with the error), or — derivably — `never-posted`. `rig queue undelivered` now consults that ledger first and returns only genuine failures. "Did this reach them?" is one read.
- **Notification levels, one vocabulary.** Queue transitions classify as `RECORD` < `NOTICE` < `ALERT` at write time — a human-required decision is `ALERT`; system ceremony events are `NOTICE`; the rest is durable record. Two independent dials configure the minimum level that posts and the minimum level that interrupts.
- **A delivery-rules engine.** Stored per-human preferences and availability decide how each message class is delivered. An `off` preference suppresses interruption — never the durable record, the post, or the receipt. Away windows defer routine traffic into digests (4-hour and daily), with exactly-once delivery by construction: durable episode identities, retry until a real receipt, and structurally non-overlapping digests.
- **Files dropped in Slack become work.** A file or image upload lands as a work item with the file transferred to local storage and referenced by path — authenticated download, size-bounded, per-file failures named, and no URL or token ever written to a row. A park blocked on a registered human automatically enters the alert path and posts exactly once per episode.

### Operational honesty

- A rate-limited seat gets exactly one timed wake at its stated reset.
- A seat holding claimed live work while sitting idle gets woken by the system, consuming the arbitrated activity oracle — with exactly one wake per park episode.
- Refocus state keys to the current occupant of a seat; a fresh occupant never inherits a predecessor's baselines.
- `rig ps` counts claimed in-progress work as assigned work.
- Sends refuse empty bodies; unknown daemon API routes return JSON 404s.
- Stuck-sweep findings stop re-minting after closure; cross-host custody verification completes durably instead of refreshing forever.
- Blocker actuation is unified: one helper, cross-host closure honest, delivery after the transaction commits.
- Rig expansion and serialization preserve what they were given: `session_source` versions, `services`, and member overrides survive round-trips; fork forwards model, role, restore policy, and label.
- `rig view show execution` derives who is building what, what is next, and each item's completion rung (locked / built / reviewed / folded / adopted) at read time — unknowns render as INDETERMINATE, never as idle or done.

### Process and reference

- The SDLC conventions document is now a component menu: choose per mission from the simple flow, the wave model, or the rigorous overlay, with planning rigor as a dial. Four full references ship at `docs/reference/`: `planning-dial.md`, `wave-sdlc.md`, `release-boundary.md`, and `product-management-pass.md`, joined by `mission-install.md` and `lore-routing.md`.

---

## [0.5.5] - 2026-08-27

**Status**: shipped; **"the ambient-attention release"** — the fleet notices, retries, escalates, diagnoses, and onboards on its own so you can stop hand-babysitting the work in flight. **v0.5.5 contains v0.5.4 in full** — one reconciled lineage.

### Summary For Installing Agents

- **Package version**: bumps from `0.5.4`.
- **Migrations**: TWO new. Head advances `071` → `073`:
  - `072_thread_seat_map.ts`
  - `073_queue_transition_wakes.ts`
- **Node engines**: unchanged.
- **API surface**: existing commands remain. New verbs: `rig parked [seat]`, `rig seat handover --source fork:|rebuild` (execute path, was dry-run), `queue block --on <blocker>` (park-with-wake), `rig gateway human` fragment-lifecycle verbs, `rig view show escalations`. `rig ps` gains a typed `ACTIVITY` column.

### Headline

**Stop babysitting the work.** `rig parked <seat>` diagnoses "is anyone silently stuck" with confidence and teaching inline; the standing stuck-sweep runs without you and routes findings. Baton wakes retry, aggregate, and escalate on their own — hand off the row and stop chasing nudges. Parks carry their own wake and read HEALTHY. `rig ps` gains a typed ACTIVITY column from one oracle. The Slack human layer is live end-to-end, and fresh installs onboard themselves.

### What you can now do

#### Diagnose silent-stuck without capture arithmetic

`rig parked [seat]` answers "is anyone silently stuck" as a derived diagnosis — activity × open obligations, with per-input confidence and remedy taught inline. **Reach for it when:** a seat looks idle and you suspect dropped work; before any `claimedAt` arithmetic or pane capture.

#### Hand off work; stop babysitting nudges

Failed baton wakes retry, aggregate, and escalate on their own (transitions ARE the ladder state, restart-safe; per-destination aggregation; rungs deliver-and-advance; unconfirmed-with-no-pickup escalates without re-send). **Reach for it when:** you hand off work — the row is enough. Watch `rig view show escalations` for the aggregates.

#### Consume the standing stuck sweep instead of running it

Overdue + undelivered become routed findings with derived evidence inline. **Reach for it when:** you used to hand-run `queue overdue` / `undelivered` on a timer — stop; consume its findings instead.

**Caveat (5.6 backlog):** cross-host successor visibility is a proven false-positive class; treat cross-host-lineage findings as unverified until the 5.6 detector fix. Contained fleet-wide one-per-condition; delta teaches the caveat.

#### Park a row on a real blocker without waking the attention machinery

`queue block --on <blocker>` records the wake; held-with-live-wake is not flagged; auto-unparked owners get an honest wake. **Reach for it when:** imminent-but-blocked work; for not-imminent work use the workspace instead (the queue is a conveyor).

#### Read seat activity from one oracle

`rig ps` carries a true `ACTIVITY` column — typed taxonomy (working / idle-at-prompt / needs-input-as-count+reason / unknown) with evidence ladder + visible rung degradation, seat-keyed across swaps. **Reach for it when:** any "is it thinking or stuck" question — the oracle beats capture; the TUI reads the same truth.

#### Execute seat handover, not just plan it

`rig seat handover --source fork:` (carries live context) or `rebuild` (primes from the durable chain and names its priming artifacts). Mid-swap failures record honestly. **Reach for it when:** replacing an occupant — no more dry-run-only planning surface.

#### Reach human decision owners directly through Slack

Gateway running, thread-per-seat, exactly-once inbound reconciliation, escalation loudness (mention) distinct from routine. Humans are addressable members; `rig gateway human` has full fragment-lifecycle verbs. **Reach for it when:** anything must reach a human decision owner — an escalation-class send arrives loud on their phone.

#### Onboard fresh installs without hand-walking

Fresh installs get focused onboarding packs by default (config off; existing rigs untouched). **Reach for it when:** standing up a new rig or seat — stop hand-walking the eight pieces.

#### Trust refocus to fire only when it should

Refocus fires at a context threshold or on demand — NEVER at session start (post-compaction both runtimes; usage threshold Claude-only). **Reach for it when:** a long session loses the plot — trigger it. A fresh seat getting a refocus is now a bug to file, not noise to ignore.

#### Author scopes with the one-file convention

`scope mission create` → `NOTES.md` + intent-bearing `SPEC`; `slice create` → `SPEC`-only (no IMPLEMENTATION-PRD) + acceptance `PROGRESS`; release missions get a capability-delta scaffold. `repair` is ADDITIVE — stamps append, never rewrite author frontmatter. **Reach for it when:** creating any scope node — stamp verification is a mechanical strip again.

#### Bind daemons safely from any managed environment

Daemon bind intent has provenance: an inherited `OPENRIG_HOST` never selects single-bind; adoption gates test ALL required listeners. **Reach for it when:** daemon maintenance from any managed environment — no more `env -u` ceremony.

### What to STOP doing (each was correct under 0.5.4 and is wrong now)

1. **STOP the per-lock author-reconstruction protocol.** `scope repair/approve` used to rewrite author frontmatter; now stamps APPEND — strip-reconstruction is mechanical; the protocol is retired.
2. **STOP diagnosing parks by `claimedAt` arithmetic + capture.** `rig parked` derives the diagnosis with confidence and teaching; capture is a fallback glance, not the method.
3. **STOP storing deferred work as queue rows.** The queue is a conveyor for imminent sequential work; deferred work lives in the mission workspace and re-mints when due.
4. **STOP authoring `IMPLEMENTATION-PRD.md` and `MISSION_NOTES.md` on new work.** `SPEC.md` is the one spec file; `NOTES.md` is the chain name; locks bind SPEC-only.
5. **STOP routing contact through an orchestrator by default.** Any agent escalates directly; orchestrators/PMs also send judgment-worthy updates.

### Landed, not yet drivable (recorded so nobody reaches for it)

- Delivery preferences + availability (stored, validated) — no rules engine consumes them yet (0.5.6 slice 01).
- S01 operator rung — human-layer connector delivery leg lands in 0.5.6 (S11 territory). Escalation view + daemon health carry the floor now.
- `@external` addresses on the direct send path fall through to tmux (routing fix in 0.5.6 wave-2). Reach humans via the gateway path (queue/escalation), not raw `rig send` to `@external`.
- Multi-human topology — single-human ships as an honesty marker; multi-human is 0.5.7.

### Known Limitations (0.5.6 backlog)

- **Cross-host successor visibility false positives** in the stuck-sweep detector — 39 active findings at census (20 proven FP, 19 unverified); contained fleet-wide; fix lands in 0.5.6 wave 1.
- **`@external` direct-send routing** — 0.5.6 wave-2 routing fix.
- **Delivery preferences → rules engine** — 0.5.6 slice 01.

---

## [0.5.4] - 2026-08-26

**Status**: release candidate; **"the honesty release"** - commands distinguish absence, uncertainty, staging, and completed effects instead of collapsing them into reassuring output. **v0.5.4 contains v0.5.3 in full** - one reconciled lineage, no product divergence.

### Summary For Installing Agents

- **Package version**: bumps from `0.5.3`.
- **Migrations**: none in this release. Migration head stays at 071 (matching 0.5.3).
- **Node engines**: unchanged.
- **API surface**: existing commands remain; new seat lifecycle verbs are `rig seat set-model`, `rig seat stop`, and `rig seat clean`.

### Headline

**Trust what the command says, including when the answer is uncertain.** Transport probes now classify found, absent, and indeterminate outcomes through one resolution path. Delivery verification distinguishes text staged in a prompt from text consumed by an agent. Queue, refocus, preview, import, and lifecycle surfaces preserve the state and refusal that actually occurred.

### What you can now do

#### Resolve transport failures without inventing a missing seat

Send, capture, nudge, and walk use one classified session probe. A transport blip is reported as indeterminate rather than `Session not found`, while genuine absence remains explicit. Recovery output names what was checked and what action is available.

#### Tell staged delivery from consumed delivery

`rig send --verify` classifies the pane effect instead of equating typed text with a completed turn. Single-recipient, fan-out, and JSON results derive from the same outcome model, so a staged prompt is not reported as consumed.

#### Deliver unknown-sender messages honestly

An unattributable message is delivered with an unknown-sender notice instead of being refused. Where a reply path exists, the sender is told that attribution was unavailable and should follow up with a signed message.

#### Manage one seat through supported lifecycle verbs

`rig seat set-model`, `rig seat stop`, and `rig seat clean` provide audited, single-seat operations. Stop and clean refuse when any affected session is live or indeterminate; set-model is proven against a real managed successor rather than only stored configuration.

#### Trust state-preserving queue and refocus behavior

Adding a queue note no longer changes terminal state. Envless owned queue listing refuses instead of silently changing scope. Refocus keeps due state until delivery is visible. Bounded previews say they are bounded.

#### Refuse duplicate running rig names at every import path

Create and import routes now share one running-name guard. A duplicate running name returns a teaching `409 rig_name_running` refusal instead of spending resources or degrading into a generic server error.

### Stability and authority fixes

- Startup boundaries are hermetic across scratch/test environments.
- The bundled `openrig-core` plugin has an explicit advancing authority, so an older runtime cannot silently overwrite newer installed guidance.
- Stale lab refocus registrations are retired.
- CLI and daemon refusal codes survive route and import boundaries without fallback noise.

### Known Limitations (0.5.5 backlog)

- **Writer-layer disk cap** - the one-time VM cleanup recovered headroom, but the permanent cap at the layer that writes snapshots is unfinished.
- **Repair/approve frontmatter rewrite** - the known rewrite defect remains outside this release.
- **Observation pipeline performance** - shared pane/process observation remains measurement-gated; 0.5.4 does not claim the broader polling/census redesign.

---

## [0.5.3] - 2026-08-26

**Status**: shipped; **"the context release"** — pull exact context by address instead of reading files. **v0.5.3 contains v0.5.2 in full** — one lineage, no divergence.

### Summary For Installing Agents

- **Package version**: bumps from `0.5.2`.
- **Migrations**: none in this release. Migration head stays at 071 (matching 0.5.2). Nothing to apply on a v0.5.2→v0.5.3 upgrade.
- **Node engines**: unchanged.
- **API surface**: preserved from v0.5.2; no CLI-command or flag removals or renames.
- **New CLI verbs**: `rig context get`, `rig context list`, `rig context profile`, `rig context recap-write`.

### Headline

**Pull exact context by address instead of reading files.** `rig context get <pack-ref>/<file>#<H2-slug>[/<H3-slug>]` returns the exact span bytes of one section. The `openrig-skills` router teaches the three-step: ask → ref → load. Refocus resolves refs automatically. Handovers write a durable, superseded-chain seat recap. Composition is by reference, so there is no second copy to drift.

### What you can now do

#### Pull exact context by address, not by reading files

`rig context get <pack-ref>/<file>#<H2-slug>[/<H3-slug>]` returns the exact span bytes of one section. The `/<file>` component is required even in a one-file pack. A bogus slug fails loud and lists the addressable sections. `rig context list` shows every shipped entry's ref and name; `rig context show` inspects one. Refs are canonical full paths (e.g. `skills/<namespace>/<name>`). Cross-source access (`seat:` / `mission:` atoms) is an authoring affordance: declared in pack manifests and granted via `rig context profile --rig/--seat/--mission` during composition — not an ad-hoc argument to `get`.

**Reach for it when:** you need one section of a shipped skill or library entry and would previously have read or copied the whole file.

#### Discover context by asking, not by guessing paths

The `openrig-skills` router teaches the three-step: ask → ref → load. Run `rig context list` for refs, match your moment to an entry's `when`, load by ref.

**Reach for it when:** you don't know which skill or context applies, or nothing is projected after a cold boot.

#### Write a durable seat recap

`rig context recap-write` maintains a seat-scoped `RECAP.md` beside `LEARNED` with a collision-safe superseded chain; restore packets carry an authored-recap pointer.

**Reach for it when:** handover, compaction boundary, or any moment your successor would otherwise re-derive your state from scrollback.

#### Trust refocus to resolve refs

The refocus hook resolves library refs automatically (ref beats file), fails loud but non-blocking, and delivers pointers — the shipped channel for pointing running seats at new content.

#### Fetch bounded domain expertise on demand

`rig context get` serves expertise packs by path-like ref, e.g. `skills/process/context-engineering`. The old `context-pack:` colon form was removed and the CLI says so.

**Caveat that pack:** it is titled "Traditional Context Engineering — 2024-2025 Snapshot" for a reason — provisional, historical, non-normative by the project owner's ruling. Current OpenRig skills, explicit user rulings, and measured practice outrank it on any conflict.

### What to STOP doing (each was correct under 0.5.2 and is wrong now)

1. **STOP copying library content into seat or mission files to compose context.** Compose by ref — addressing means there is no second copy to drift. Nothing catches the copy automatically; it is still a defect by rule.
2. **STOP treating a `MODEL DIVERGENCE` proclamation as alias noise.** The canonicalize-then-compare fix ended the pinned=fable / effective=claude-fable-5 false-positive class, and the monitor now isolates per-seat throws. A proclamation on this runtime is a real escalation — act on it.
3. **STOP confusing explicit-path requirements with permission.** The guards described in this release demand explicit paths (e.g. `OPENRIG_SKILL_CANON_ROOT`); that mechanism does not grant authorization. **Historical guidance correction (2026-09-10):** the earlier approval statement was project-specific, not a universal rule. Current project and mission authority determines whether local commits, apply operations, pushes or PRs require approval.
4. **STOP hand-placing evidence or trusting a placeholder PRD as the proof contract.** `rig proof add` pairs evidence to the contract, and a pristine scaffold PRD can never silently become that contract: the authored SPEC serves with a named advisory (`contractSource` in the echo tells you which source bound).

### Landed but not yet drivable (recorded so nobody reaches for it)

Eval CASES ship (14 selection/loading cases), but no runnable grading pass exists today. `--provider rig` is the live proof-contract door and is NOT YET DRIVEN — it says so itself and redirects to fake (the wiring is exactly the convergence-test driver work in flight). `--provider fake` replays only transcripts supplied via `--transcripts <map.json>` and errors every case without one. When the live door is driven, the next release promotes this to a capability.

### Known Limitations (5.4 backlog)

- **Reply-hint self-qualify** — still open from 5.2; reply-hints on some cross-host messages address themselves via machine-ID rather than registered host name; substitute the registered host name from `rig host list`. Fix in 5.4.
- **Eval grading pass** — CASES ship; no runnable grading pass yet. Driven `--provider rig` lands in 5.4.
- **`rig send --verify` does not detect staged-unsent** for multi-line sends toward Claude seats — carried from 5.2 backlog.
- **Claude transcripts thin under fullscreen upsell** — carried from 5.2 backlog.
- Plus internal debt items ledgered for maintenance.

---

## [0.5.2] - 2026-08-22

**Status**: shipped; test system exercises for real, crash-cart fleet-restore conductor, reliability fixes shipped through the test system. **v0.5.2 contains v0.5.1 in full** — one lineage, no divergence.

### Summary For Installing Agents

- **Package version**: bumps from `0.5.1`.
- **Migrations**: none in this release. v0.5.1 shipped migrations 068-071 (068 CREATE + 071 DROP-IF-EXISTS pair, net no-op for any v0.5.0→v0.5.1 upgrader); v0.5.2 stays at 071.
- **Node engines**: unchanged.
- **API surface**: preserved from v0.5.1; no CLI-command or flag removals or renames.
- **New bundled skills**: none (this release is crash-cart + reliability focus).

### Headline

**A test system that catches real bugs on its own product, plus a crash-cart fleet-restore conductor.** The reliability fixes in this release were found and validated by scenarios that drive the real product through the same commands a person uses. Type bare `rig` at a dead daemon and you now reach a truthful cockpit; one Enter restores the fleet kernel-first with surviving tmux panes adopted.

### Crash-cart fleet-restore conductor

Type bare `rig` at a dead daemon and reach a truthful cockpit — no cryptic error, no silent failure. One Enter restores the fleet kernel-first, adopts any surviving tmux panes (never clobbers them), and presents an exact per-seat remediation walkable in one keystroke. Cancel is honest. Destructive restore is only offered when adoption cannot succeed. Ten build rounds, four independent gates, non-author QA door test.

### Daemon event-loop no longer hangs under load

A class of daemon event-loop freeze under load is fixed and measured. If your daemon was going unresponsive under fleet-wide activity, that's this class.

### Unattended Claude seat handover

Outgoing Claude seat writes a recap and submits its packet automatically at handover (compaction, session boundary, explicit handover); incoming seat picks up with the recap in hand rather than a cold start. Door-proven end-to-end.

### `rig policy` honest under adversarial input

Malformed or hostile policy input now produces honest structured errors rather than silent failure or unexpected behaviour. Three review rounds.

### Cross-host messages carry their machine of origin

Messages sent across hosts now include the machine they came from, so multi-host coordination reads correctly at the receiving end. Enforced end-to-end via door tests.

### Codex model-config drift detector

A new detector for a class of Codex model-config drift that would previously go unnoticed. Caught real cases on landing.

### Test-integrity

- Test runner refuses to run against a dirty tree — a green run means green source.
- Hermetic test roots.
- Flaky fixtures isolated.

### Governance in code

- Plan locks are explicit (chosen when you ask for one), not inherited from ambient state.
- Wake is opt-in.

### Container tar-file hang eliminated at the seam

A class of container tar-file hang is dead by construction — not worked around, but the seam that made it possible is closed.

### Known Limitations (5.3 backlog)

- **Reply-hint self-qualify** — reply-hints on some cross-host messages address themselves via machine-ID rather than registered host name; using the reply-hint directly may fail with "no registered host X". Substitute the registered host name from `rig host list`. Fix in 5.3.
- **`rig queue handoff --summary`** warns yet the field is unsettable on its own output. Fix in 5.3.
- **`rig send --verify` does not detect staged-unsent** for multi-line sends toward Claude seats. Multi-line sends can stage silently.
- **Claude transcripts thin under fullscreen upsell** — upstream fullscreen upsell writes `"tui":"fullscreen"`; one accepted prompt can re-flip a fleet. Fix + pin + prevention in 5.3.
- **Test runners can silently skip on unbuilt trees** — a final-gate rule (build CLI + assert zero skips) is adopted for the release ceremony; product-side fix in 5.3.
- **`seat-handover` model-fidelity real-Codex end-to-end** fails identically on main (environment-vs-product distinction unrooted). Isolation fix in 5.3.
- Plus internal debt items ledgered for maintenance.

---

## [0.5.1] - 2026-08-12

**Status**: shipped; a test system for the product, plus reliability fixes shipped through it. **v0.5.1 contains v0.5.0 in full** — one lineage, no divergence.

### Summary For Installing Agents

- **Package version**: bumps from `0.5.0`.
- **Migrations**: additive only. Existing v0.5.0 databases upgrade by running `rig daemon start` on the new daemon.
- **Node engines**: unchanged.
- **API surface**: preserved from v0.5.0; no CLI-command or flag removals or renames.
- **New bundled skills**: none (this release is test-system + reliability focus).

### Headline

**A test system for the product, plus reliability fixes shipped through it.** Scenarios drive the real product through the same commands a person uses, so it can prove its own behaviour without a human checking by hand. The reliability fixes of this window ship through the test system — proving its value on its first cycle.

### Test system

- **Stub runtime for tests** — a fake agent runtime that scenarios can drive. Lets scenarios exercise the daemon end-to-end without needing a real Claude or Codex process.
- **Scenario format + runner** — a text-based scenario format and an executor that runs scenarios against the real product. Includes a real fix that surfaced from writing the runner: text-matching against a pane or transcript could never match its two intended surfaces; now it does.
- **Seed scenarios** — three seed scenarios that run green end-to-end against the real product. See Known Limits for the seed-scenario one that could not be built.

### Container test bed — scaffolding

- **Scaffolding for container mode** — argument builders, image-identity stamping, runbooks, and a unit suite. **The runner does not yet execute in containers** — this is scaffolding you will see in the tree but that no test currently drives. Container-mode execution is scoped forward.

### Reliability fixes shipped through the test system

- **Honest render for daemon transport failures** — the operator sees the actual failure rather than a silent no-op or generic error.
- **Queue-persistence** — two fixes ensuring queue records reflect what actually happened after they were written.
- **Cross-machine send regression** — found and fixed during verification. The test system doing its job: proving product behaviour across machines and catching a regression before release.

### Small features

- **Per-agent model from spec** — each agent's model comes from its spec rather than a fleet-wide default, so different agents can run on different providers or models.
- **Token usage tracked over time** — the daemon records token use so operators can see trends and predict when a seat is approaching a usage limit.
- **Machine-of-origin on messages** — messages carry the machine they came from, so multi-host coordination is legible.

### Other

- **UI timing hardening** — UI tests no longer fail on load-timing flakes.
- **Queue records tell the truth after they are written** — a class of wrote-it-and-it-did-not-stick issues closed.
- **Unreached-message visibility** — show messages that never reached an agent. On landing, this surfaced nine real handoffs that had been silently lost since 8 August.

### Known Limits

- **Container mode is scaffolded but not driven** — no test currently executes in a container. Scoped forward.
- **Seed scenarios: three of the intended set run green** — the tenth cannot be built without two capabilities that do not yet exist in the product (a scenario cannot mutate the running system's shape; the terminal interface exposes navigation state rather than fleet inventory). Both scoped forward.

---

## [0.5.0] - 2026-08-06

**Status**: shipped; mission control TUI + context library + permission-policy built-ins + provider usage observability + plan amendment + honest CLI + build discipline. **v0.5.0 includes everything from v0.4.8** — there is no divergence between the two releases.

### Summary For Installing Agents

- **Package version**: bumps from `0.4.8`.
- **Migrations**: additive only.
- **Node engines**: unchanged.
- **New bundled skills**: `applying-a-permission-policy` and `delegating-work` join the shipped set alongside the v0.4.8 skills. Two additional skills (`retiring-and-inheriting-a-seat` and `oversight-team`) are still at draft stage and will land in a future release once they mature.
- **Behavior change**: `rig.yaml` startup `context_pack` entries are no longer delivered at instantiation — they are rejected with a teaching error pointing at `rig context compose` + a delivery command.

### Headline

**Mission control in the terminal + context library + permission-policy built-ins.** Typing `rig` (or `rig tui`) opens the new TUI: file-tree navigator, dense agent detail (working directory, runtime, context %), a topology graph with the whole fleet on one screen, honest status/activity language, motion design, working scrolling, and honest width-clip indicators throughout. The context library ships as a first-class store-and-compose noun (`rig context`) with paced delivery via `rig walk` and attached-context on `rig send` / `rig broadcast` / `rig queue create` via `--context` / `--body-context`. The v0.4.8 permission-policy foundation gets its **four built-in templates** (`locked`, `standard`, `open`, `yolo`) plus `none` as a deliberate no-policy choice, plus an agent-driven translator skill.

### Permission policies — built-in templates + custom + agent-driven translation

Building on the v0.4.8 permission-policy foundation, v0.5.0 ships the built-in policy templates plus the skill that applies them:

- **Four built-in policy templates**: `locked`, `standard`, `open`, `yolo`. Read-only from the package; copy to customize. Plus `none` as a deliberate no-policy choice.
- **`rig setup --policy <name>`** — records the chosen policy into a rig spec. Takes a built-in name (`locked | standard | open | yolo | none`) or a path to a custom policy file (custom policies live as `.policy.md` files you author).
- **`applying-a-permission-policy`** (bundled skill) — reads the policy spec at rig setup / preflight, checks the seat's current harness version, shows the concrete diff before writing, and lands the config into Claude `~/.claude/settings.json` and/or Codex `config.toml`. Never blind writes. Agent-driven on purpose — harness permission formats change frequently across versions, so a deterministic writer would break the moment the harness surface shifts.
- **Two surfaces**: the **launch-flag** surface (Claude `--permission-mode`, Codex sandbox/bypass, Pi `--approve` / `--no-approve`) is stable and OpenRig-set for you — the floor (Claude `acceptEdits`, Codex workspace-write) and the full-bypass YOLO mode live here. The **config-file** surface (Claude `~/.claude/settings.json`, Codex `config.toml`) is where allow/ask/deny rules live and where the skill applies your chosen policy.
- **Deterministic vs best-effort**: the launch-flag floor and YOLO are deterministic. Fine-grained config-file rules are best-effort because harness rule grammars vary; the skill surfaces the caveats (prefix collisions, target-first leaks, Claude's lack of a native network gate) via the diff-before-write flow. If a translation is uncertain, hand-editing the harness's own settings file — or falling back to YOLO / floor as blunt instruments — remains a valid path.

### Permission-writer guarantee, now test-pinned

- **OpenRig writes zero permission entries into your `~/.claude/settings.json`** — pinned by a permanent guard test plus an empty-writer sweep. The one sanctioned exception is the project-local `acceptEdits` floor that v0.4.8 itself defines.
- **Warning ordering during permission-policy discovery** — pre-existing main-floor warnings emit first, then the permission-policy attachment warning. Presentation-only; semantic fence unchanged.

### Context library

- **`rig context`** — stores and composes context packs. Nouns store and compose; `rig context` never delivers on its own.
- **`rig walk`** — delivers a stored context pack paced.
- **`--context` / `--body-context`** — attach a stored context pack (by reference) to `rig send`, `rig broadcast`, or `rig queue create`. Snapshot + provenance preserved.
- **Grammar (strict)**: nouns store and compose; verbs deliver. The old v0.4.x context-window usage viewer is removed; the `rig context` name now belongs to the library.

### Behavior change (v0.4.8 → v0.5.0)

- **`rig.yaml` startup `context_pack` entries are no longer delivered at instantiation.** They are rejected with a teaching error pointing at `rig context compose` + a delivery command (`rig send --context`, `rig broadcast --context`, `rig walk`, or `--context` / `--body-context` on `rig queue create`). The bundle router still stores the pack; it just doesn't auto-deliver it at startup. Users who adopted startup `context_pack` on v0.4.8 (shipped days ago; small window) should migrate to the compose + delivery-command pattern.

### Provider usage observability

- **`GET /api/provider/usage`** + **`rig provider status`** — the daemon tracks account-level usage per host so operators can answer "am I about to hit a usage limit". Explicit-unknown when the provider doesn't report it; conflict-shows-both-facts when signals disagree. Codex account-switch flows are preserved.

### Plan amendment done right

- **`rig scope slice approve --re-approve --reason "..."`** — re-stamps a locked plan with an append-only audit trail, replacing an earlier workaround where an already-approved status forced a Status-note edit.

### Honest CLI output

- **`rig ps`** — says when it is showing one rig of many rather than silently limiting.
- **`rig send --json`** — returns structured errors as `{fact, consequence, action}`.
- **Activity-hook fix** — ends the fleet-wide "producer link stale" advisories that were firing on every send. Operator-facing quality improvement.

### Build discipline

- **Contributor gates and lanes** have a single source of truth at `docs/reference/developing.md`.

### UI status (unchanged from v0.4.7)

- **Web UI remains in maintenance mode** as introduced in v0.4.7 — still ships, still runs, no new feature work. CLI/TUI is the primary surface; v0.5.0's TUI (`rig` / `rig tui`) is where mission-control investment lands going forward. The UI is not deprecated and not removed; existing deployments continue to work.

### Known Issues

- **Codex `HOME` fix not landed in v0.5.0** — a permission-posture fix that ensures the daemon and Codex seats agree on the `HOME` environment (so the posture writes reach the seat) was accepted for v0.5.0 but was inadvertently omitted from the shipped build. It ships as an early bug-fix in v0.5.1. In the meantime, the v0.4.8 deployment note applies: **the daemon's `HOME` must equal the seat's tmux `HOME`** for the permission-posture writes to reach Codex seats — verify this on any remote-host upgrade.

---

## [0.4.8] - 2026-08-05

**Status**: shipped; permission-posture fast-follow + permission-policy foundation.

### Summary For Installing Agents

- **Package version**: bumps from `0.4.7`.
- **Migrations**: additive only. Existing v0.4.7 databases upgrade by running `rig daemon start` on the new daemon.
- **Node engines**: unchanged.
- **Default launch posture changed**: from hardcoded `--permission-mode acceptEdits` to configurable, default `dontAsk`. If a seat needs the prior behavior, `acceptEdits` remains selectable; a deliberate `bypassPermissions` is preserved untouched across writes.

### Headline

**Permission-posture fast-follow + permission-policy foundation.** Launch posture is configurable, the deny set writes at a level project-local approvals can't override, and dangerous operations are gated by explicit prefix rules that actually hold under the current Claude harness. The **permission-policy foundation** (harness-neutral schema + `rig setup --policy` flag) lands as the framework the built-in templates + `applying-a-permission-policy` skill ride on top of in v0.5.0.

### Configurable launch posture

- **`--permission-mode` no longer hardcoded** — replaced by a configurable posture defaulting to `dontAsk`. This closes the class of freezes where an autonomous seat could get stuck on a modal permission prompt with nobody to click through it. `dontAsk` is the default because it matches what an autonomous seat can actually respond to; `acceptEdits` remains selectable when a seat needs the prior behavior.

### Deny set that project-local approvals can't override

- **Writes go to user-level `~/.claude/settings.json`** instead of the project-local approval file — so **deny wins over project-local approvals**. Writes are additive (never destructive to sibling keys) and forward-migrate a legacy `acceptEdits` value into the new schema. A deliberate `bypassPermissions` value is preserved.

### Bounded-dangerous deny set

- **Four dangerous operations gated by default**: `git push`, `gh pr create`, `npm publish`, and `rig down`.
- **`rig down` gated via the prefix rule `Bash(rig down:*)`** — the current Claude harness (2.1.220) only supports prefix matches on Bash rules, and flag-only patterns provably don't gate target-first forms such as `rig down <rig> --force`. The prefix rule is the only shape that actually holds. Plain `rig down` is gated in v0.4.8; selective allowance (e.g. `rig down <rig>` for a specific target) is deferred to v0.5.0 server-side enforcement.

### `rig up` un-gated

- **The prior release's ask-gate on `rig up` is removed** — `rig up` is a reversible operation and doesn't warrant an interactive gate.

### Permission-policy foundation (built-ins land in v0.5.0)

- **Harness-neutral policy schema** — the permission-policy spec is a harness-neutral surface with `default_posture`, `floor`, and `allow` / `ask` / `deny` expressed as **semantic actions** (`push_to_remote`, `force_push`, `delete_files`, `read_secrets`, `create_pr`, `publish_package`, and so on) rather than raw shell-command patterns.
- **`rig setup --policy <name>`** — a new flag on `rig setup` records a permission-policy choice into an existing rig spec. Takes a built-in name or a path to a custom policy file. The **built-in policy files themselves land in v0.5.0**; v0.4.8 ships the framework that consumes them.
- **Two surfaces**: the **launch-flag** surface (Claude `--permission-mode`, Codex sandbox / bypass flags, Pi `--approve` / `--no-approve`) is stable and OpenRig-set for you — the floor and full-bypass YOLO live here. The **config-file** surface (Claude `~/.claude/settings.json`, Codex `config.toml`) is where allow/ask/deny rules live; because harness rule grammars change frequently across versions, this surface is applied interactively by an agent-driven skill (that skill ships in v0.5.0 as `applying-a-permission-policy`).

### Deployment Note (operators read this)

- **The daemon's `HOME` must equal the seat's tmux `HOME`** for the posture writes to reach seats. This is a Claude 2.1.220 settings-path invariant that matters for the remote-host leg of any upgrade. Local-only hosts satisfy this automatically; remote-host upgrades should verify HOME parity between the daemon process and the tmux seat process before treating the upgrade as complete. (v0.5.0 documents this as a Known Issue for Codex `HOME` divergence; the product fix ships in v0.5.1.)

### Superseded

- **An initial v0.4.8 attempt was withdrawn on final review** — it baked `dontAsk` as a **platform default** rather than an OpenRig-side default. The shipped v0.4.8 is a re-scoped permission-agnostic base plus a policy-spec system. Nothing from the withdrawn attempt shipped.

---

## [0.4.7] - 2026-08-03

**Status**: shipped; recovery honesty + starter bootstrap + skills wave + Slack connector + UI maintenance-mode milestone.

### Summary For Installing Agents

- **Package version**: bumps from `0.4.6`.
- **Migrations**: additive only. Existing v0.4.6 databases upgrade by running `rig daemon start` on the new daemon.
- **Node engines**: unchanged.
- **Rig-spec starter behavior change**: rigs instantiated before v0.4.7 need re-instantiation (or spec-level patching) to pick up the starter fixes — the loader and audit changes apply immediately, but starter-spec content lands at instantiation.
- **Web UI**: frozen in maintenance mode at this release (see below).

### Headline

**Recovery honesty is the through-line.** On a resumed restore, the startup sequence now loads a seat's applicable skill preloads before the role-defining first message — so a resuming seat knows its skills before it starts working. Compaction recovery is honest: transcript ingest exposes degraded states explicitly, and a post-compact restore-and-audit is gated on the seat being idle so "restore-sent" actually means "delivered". Daemon liveness reporting is honest; CLI probes report uncertainty honestly. Alongside recovery, the release lands starter-bootstrap hygiene, a broad skills-inventory wave, a first-class Slack connector, tightened CLI contract honesty, and the **UI maintenance-mode milestone** (CLI is primary from here forward).

### Recovery honesty

- **Startup skill-preload ordering** — on a resumed restore, applicable skill preloads are loaded before the seat's role-defining first message. The sequencing (not timing) guarantees the "load skills before doing anything" preload arrives first, before the seat starts working from its role.
- **Claude transcript ingest** — exposes degraded states explicitly so a stale capture no longer looks like a quiet transcript.
- **Post-compact restore-and-audit is idle-gated** — restore-sent actually means delivered.
- **Seat-liveness API** — consumers should key seat liveness off the honest lifecycle state (updated every few seconds) rather than the older session-status field, whose staleness cleanup is tracked for a subsequent release.
- **Daemon `rig ps` + daemon-status** — report liveness honestly: a dead seat drops effective running to 0 and reports `attention_required`; `rig send` and `rig capture` return an explicit "session missing" error when the seat is gone.
- **CLI probes report uncertainty honestly** — unconfirmable status returns `UNKNOWN` with no false start advice; confirmed-stopped fails with actionable guidance.

### Starter bootstrap

- **Product-team starter bootstrap hygiene** — plus a skill-preload for starter seats on both fresh-start and restore.
- **Default culture loads at startup** — rig specs are audited at load time.
- **Rig-spec migration path** — rigs instantiated before v0.4.7 need re-instantiation (or spec-level patching) to pick up the starter fixes; loader and audit changes apply immediately, but starter-spec content lands at instantiation.

### Skills wave

- **Bundled skill layer** — gains public routing + a default projection, plus public-skill strip and mirror controls, plus a plugin fix that keeps the documented skill count honest.
- **Bundled skill inventory** — grows substantially, from a handful to broad coverage across core, PM, pod, and process families.

### Slack connector + human queue

- **First-class Slack connector** — CLI `rig slack` commands + supporting library. Hosted create crosses an inconclusive local probe to the real configured-daemon result.

### CLI contract honesty

- **`--json` errors, flag validation, and scoped overdue behavior** tightened for machine-readable use.

### UI — moved to maintenance mode (milestone)

- **The web UI is frozen at this release in maintenance mode.** Wording is CLI-primary — never "deprecated". The UI still ships and still runs; it is no longer receiving new feature work. CLI/TUI is the primary surface going forward.
- What lands in v0.4.7 to make this explicit:
  - A dismissible in-app banner in the web UI announcing the maintenance-mode status.
  - A `rig ui open` stderr notice at launch time, so operators driving the CLI see the status before they open the browser.
  - Documentation positioning updated across README and user-facing docs.
- Existing v0.4.6 deployments keep working; nothing is removed. The substantive product investment shifts to the CLI and, from v0.5.0, the terminal TUI.

### Queue, topology, review polish

- Queue compact-list rows mark elided fields so "omitted" is distinguishable from "empty".
- Nested Approve posts a missions-root-relative scope path.
- Mission review card composition is polished.
- Unverified delivered items read "artifact-recorded" rather than "nothing delivered".
- The drawer file viewer resolves inline in-body images via the file-asset API.
- Proof-of-work Markdown links open in the in-app drawer.
- Docs guard encodes the root-placement rule for `docs/DESIGN.md`.

### Host sizing guidance

- **Swap + per-box seat budget** — recommended: add swap on the host, and plan for roughly ~2 GB RSS per seat as an observed baseline.

---

## [0.4.6] - 2026-07-09

**Status**: shipped; workflows + multi-host coordination + factory foundations theme. 0.4.5 was skipped (no cut).

### Summary For Installing Agents

- **Package version**: bumps from `0.4.4`. 0.4.5 was skipped.
- **Migrations**: additive only — `049_workflow_instance_version`, `050_workflow_spec_json`, `051_workflow_resume`, `052_workflow_instance_bound_rig`, `053_sessions_node_id_index`, `054_queue_transitions_archive`. Existing v0.4.4 databases upgrade by running `rig daemon start` on the new daemon.
- **Node engines**: unchanged.
- **New bundled skills**: `openrig-herdr` and `openrig-cmux` ship in canonical shared source + bundled openrig-core plugin, byte-parity guarded.

### Headline

**Workflows + multi-host coordination + factory foundations.** OpenRig gains a rock-solid deterministic workflow engine — spec language, CLI, web UI, exception + human-gate model — plus the self-driving factory starter that runs on top of it. Multi-host coordination lands the full happy path: hosts register + select, remote workspaces read, cross-host queue routing, cross-host direct coordination verbs (`rig send` / `rig capture` / `rig transcript` / `rig broadcast`), and a fleet-attention rollup. Terminal provider first-class treatment and daemon read-path hardening ride alongside; a new Pi agent runtime adapter joins Claude and Codex as a first-class runtime.

### The rock-solid deterministic workflow engine

- **Migrations**: additive only — 049 `workflow_instances.version` (optimistic concurrency, default 0), 050 `workflow_specs.spec_json` (full parsed spec at cache time; legacy rows self-heal on next read-through and degrade with a visible advisory until then).
- **Behavioral**: `loop_guards.max_hops` is now ENFORCED at projection (exceeding converts the handoff to an honest structured failure — instances that silently looped will now fail loud at the guard); workflow spec validation is STRICT (unknown keys reject at parse; unreachable steps and unguarded cycles fail validation — declare `loop_guards.max_hops` to sanction a loop); waiting-exit replays are absorbed (exact duplicates return the stored outcome with zero writes); `rig workflow continue` is relabeled to its real read-only inspector semantics (the wire was always read-only; the label lied).
- **New**: per-instance workflow-keepalive watchdog jobs auto-arm in the routing transaction and disarm at terminal (deadline-gated: quiet while healthy, stuck-steering nudge when a step is overdue — 4h threshold on the routine-tier SLA); a startup sweep re-arms keepalives, reissues nudges lost to the commit-then-crash window, and surfaces stuck instances.
- **Advisories (fail-open)**: declared-but-unenforced spec keys (`invariants.*` except `allowed_exits`, `closure.*`, `gates[]`, `skill_refs`, `next_hop.mode: prefer`, `spawn_budget`) warn `declared_not_enforced_v1` at validation; exit code unchanged.

### The full-featured workflow spec language

- **The workflow spec DSL** the engine parses ships full-featured: step definitions with `role`/`target.rig`/`preferred_targets`, `next_hop.on` branch semantics, `invariants.allowed_exits`, `loop_guards.max_hops`, `exception_routing`, `closure.*`, `gates[]`, `skill_refs`, `spawn_budget`. Strict-keyset validation at parse (unknown keys reject; unreachable steps + unguarded cycles fail); shipped-spec compat pinned by fixture round-trip. Composes with the workflow-to-rig binding + the exception model.

### The workflow CLI

- **Migrations**: none.
- **New verbs**: `rig workflow run <spec>` (instantiate + follow live to a terminal state; exit 0 = completed, exit 3 = workflow failed — distinct from transport 1/2, so `run && next-thing` is honest) · `rig workflow watch <instance>` (read-only mid-flight attach; snapshot-first so fast early steps still render exactly once; drops reconnect then degrade to an announced poll fallback) · `rig workflow status` (the needs-attention rollup: counts + one row per failed/stuck/waiting instance with combined reasons and the next action; proven-empty on a clean fleet) · `rig workflow route <instance> --to <session>` (re-target the current frontier step: honest handed_off_to closure + successor recreate + frontier rebind in one transaction; the step does NOT advance; the old owner's stale project is structurally rejected with `packet_not_on_frontier`).
- **Behavioral**: `trace`/`list`/`show` human output is now formatted (per-step tree, columns, status glyphs, ATTN markers) — `--json` payloads are byte-identical to before; named daemon rejections render as what/why/fix in human mode (`--json` keeps the raw body).
- **Guard**: out-of-band TERMINAL closure of a live workflow-frontier packet (raw `rig queue update`, Mission Control route/handoff) now rejects with `workflow_frontier_packet` (HTTP 400) naming the correct workflow verbs. Non-workflow queue items are unaffected. The predicate is injected at startup (the queue layer does not import the workflow domain).
- **Events**: `workflow.routing_table_changed` extended additively with `{instanceId, stepId, from, to}` on route emissions; existing `{rigName, cause}` consumers unaffected.

### The workflow web UI

- **New pages + components**: `WorkflowsPage` (workflow catalog + instantiate flow), `WorkflowInstancePage` (per-instance detail + trail), `WorkflowInstancesBand` (in-band rollup surface), `WorkflowTopologyGraph` (visual topology renderer), `InstanceTrailTimeline` (packet + step trail).
- **New hooks**: `useWorkflow`, `useWorkflowSse` (workflow SSE stream, unscoped by rig — never `?rigId=`); workflow events cross-rig aggregate.
- **Behavioral**: workflow layout math is extracted as pure exports (`buildLauncherViews` / `suggestLayout`) for unit tests; permutation-invariant edge-handle assignment (`computeStepDepths` / `assignEdgeHandles`); post-merge borderRadius design-compliance fix landed. Twin fixture backfill for these routes is routed as a non-blocking 0.4.7 hygiene fast-follow; UI acceptance is carried by per-cut real screenshots + the two-host integration proof.

### The exception + human-gate model

- **Migrations**: `051_workflow_resume` — two additive columns on `workflow_instances` (`resume_count`, `hops_baseline`, both NOT NULL DEFAULT 0; no backfill; behavior byte-identical until the first resume).
- **New verb**: `rig workflow resume <instance> [--decision <text>]` — redrive a FAILED instance from its failed step: back to active, rebound, fresh packet to the step's RE-RESOLVED owner (a replaced dead seat receives the redrive — the recorded stale destination is never copied); completed steps never re-run; one fresh `max_hops` window per resume (`hops_baseline`); the resolved exception occurrence closes; a repeat failure raises a NEW occurrence-distinct item.
- **Exceptions are durable attention items now**: an unmapped `failed` close creates the item IN THE SAME transaction as the failure (no item-less failed window); stuck/overdue instances get their item at sweep/keepalive detection, occurrence-deduped. Items carry plain-language summary, a trace evidence pointer, the resume affordance, and structured tags (`workflow:`/`instance:`/`step:`/`exception:`/`occurrence:`) for query-side joins.
- **The maturity dial**: exception routing is configurable per class / per workflow (`exception_routing:` in the spec — strict-keyset validated) and per host (`rig config set workflow.exception_routing orchestrator|human_only`). Default = ORCHESTRATOR-FIRST: the item routes to the workflow's declared `orchestrator_role` target while the human band shows an AWARENESS row (holder + age — visibility, not a to-do). `human_only` classes/workflows route `human@host` first and gate there. No resolvable target = `human@host`, never lost. Orchestrator-routed items carry an ordinary tier — they never leak into the human attention legs; the shipped attention predicate is unchanged.
- **The attention band is workflow-aware**: failed/stuck instances with no item render a backstop row naming the missing-item anomaly; a frontier referencing a closed packet renders an anomaly row (the detection twin of the CLI close-path guard); healthy fleets render zero workflow rows.
- **Happy-path guarantee unchanged**: a healthy run creates zero exception items of any routing and involves no orchestrator — pinned by test and proof.
- **Events**: additive `workflow.resumed` (`{instanceId, workflowName, stepId, resumedBy, decision, resumeCount}`).

### Add / select hosts — host registry + dashboard

- **Host registry verbs** (shipped at 0.4.4) gain the dashboard-side complement: `HostConfigCard` surfaces each registered host's declared transport, health, and identity; `HostIndicator` shows the current selection at the operator field of view. New hooks: `useHosts`, `useFleet` (registry read + fleet-wide rollup).
- **`rig host select` persists a sticky selection** consumed by the observe/interactive verbs (see cross-host coordination verbs, below); durable writes never follow the selection (deliberate asymmetry — see cross-host queue routing, below).

### View remote workspace

- **A remote host's workspace surfaces are readable from a local operator** — the workspace observability tabs shipped at 0.4.1 gain `--host <id>` scope; the registry + bearer path fans out per-host reads. Read-only for this pass; cross-host writes are the queue-routing and coordination-verb sections below.

### Cross-host queue routing

- **A queue item can now be sent — and a hot-potato handed off — to a destination on ANOTHER host.** `rig queue create/handoff/handoff-and-complete` gain `--host <id>` and the host-qualified destination form `member@rig@<host>` (both resolve to the same out-of-band `hostId` envelope; the session string stays `member@rig`). The local daemon forwards the write to the target host's daemon over the host registry + bearer (the shipped mission-control forward-then-strip WRITE, generalized); **the qitem lives in the target host's DB** and that host's own nudge wakes the destination agent on ITS tmux.
- **Explicit-only routing**: queue verbs never follow the persisted `rig host select` selection — a durable write does not silently re-home on a sticky selection (deliberate asymmetry with the observe/interactive verbs).
- **At-least-once + idempotent, never exactly-once**: the forwarding daemon mints the qitem id before the first forward; a cross-host handoff's successor id is derived deterministically (`qitem-xh-…`) from (source, destination, host) so retries absorb on the target's primary key. Cross-host handoffs create the successor FIRST and close the local source SECOND (never-drop); the source close records the opaque three-part `closure_target=member@rig@<host>` (audit metadata, never parsed) and the successor carries the continued `chain_of_record` (opaque lineage ids on the target). Re-drives absorb on a matching `closure_target`; a mismatch is a structured `cross_host_close_conflict` (409).
- **Failure honesty**: unknown / ssh-declared / unreachable / auth-failed hosts each surface a distinct structured `remote_queue_write_failed` error naming the host; nothing is written on either side. Transport is http-only (daemon→daemon); the `rig send --host` ssh shell-out is untouched.
- **No migrations. Local (no-host) queue behavior is byte-identical.** Claim/update/inbox stay local-by-principle; sender-side ops on a forwarded item are a named follow-up.

### Cross-host agent coordination

- **The direct coordination verbs now cross hosts — send, observe, coordinate JUST WORK.** `rig send` and `rig capture` gain an **http transport branch**: an http-registered host (the kind the shipped `rig host pair` front door creates) is reached CLI-DIRECT via the shipped `runRemoteHttpOp` against the remote daemon's EXISTING `/api/transport/send|capture` routes — **zero daemon-side changes**; the ssh path stays byte-verbatim for ssh-registered hosts (the host entry's declared transport dictates the path; never a fallback). `rig transcript` and `rig broadcast` gain their FIRST cross-host affordance the same way (`--host <id>`, http-only): transcript reads the remote daemon's tail/grep routes with origin output verbatim; broadcast posts to the remote daemon's own fan-out engine, printing its per-target results verbatim (a partial fan-out exits non-zero, exactly as local) under its own named 30s deadline.
- **The `agent@rig@host` target form is CLI-edge sugar, uniform on the session-target verbs** (send/capture/transcript): the suffix is host-qualified IFF it matches a REGISTERED host id, else the target passes through unchanged with a loud host hint on failure (adopted/raw names containing `@` keep working — deliberately different from the queue verbs' always-strip rule; both documented side-by-side in cli-reference). Precedence: explicit `--host` > target sugar > the persisted host selection; a `--host`-vs-sugar conflict is a structured error. Broadcast's positional is message text (never parsed as a target), so it takes `--host`/selection only. Every session string that reaches any daemon stays `member@rig`.
- **Failure honesty per branch:** the http branch names its own steps (unknown-host / permission-gate / remote-daemon-unreachable / remote-command-failed, with the remote route's own error text surfaced); the ssh branch keeps its shipped taxonomy. `send --verify` over http prints the REMOTE route's verdict verbatim — never a locally synthesized "Verified: yes". Named terminal-bearer posture: default/tailnet = pass-through; a remote enforcing a different terminal bearer surfaces as the structured permission-gate step (remedy documented; no new auth machinery).
- **No migrations. No daemon changes. Local (no-host, no-selection) behavior of all four verbs is byte-identical.** Durable cross-host coordination remains the queue; the coordination verbs add no queue surface.

### Fleet-attention altitude

- **A fleet-altitude attention surface** — the attention band gains a fleet-wide altitude rollup (`FleetBand` + `FleetPage`): aggregates attention counts across every registered host, per-host status, drill-down to the per-host attention list. Composes with the host registry + the remote-workspace read. New hooks: `useFleet`, `useReviewAgents`.

### The workflow-to-rig binding layer

- **Migrations**: `052_workflow_instance_bound_rig` — one additive nullable column on `workflow_instances` (`bound_rig` TEXT; NULL = unbound = byte-identical prior behavior; no backfill).
- **Point a workflow at a rig at INSTANTIATION**: `rig workflow instantiate|run … --rig <name>` overrides the spec's `target.rig` DEFAULT; the binding persists on the instance (`boundRig` in `--json`, rendered by `show`/`trace`). Unknown-rig validation splits by provenance: an explicit `--rig <unknown>` is a hard `bound_rig_unknown` naming the registered rigs; an unknown spec-default `target.rig` DEGRADES to unbound with a loud instantiate advisory (surfaced in `--json` `advisories` + on stderr) — shipped/example specs that carry a descriptive `target.rig` and route via `preferred_targets` (e.g. `conveyor`) instantiate byte-identically to prior behavior (zero-regression).
- **Roles resolve to SEATS by capability**: pod members may declare `role: <name>` (rig.yaml, `rig expand` fragments, `rig add` fragments — opt-in per seat; charset-validated; rejected on terminal members; round-trips through export). On a bound instance, a workflow role with **no `preferred_targets`** resolves at step-close to a live capable seat on that rig: running agents declaring the role, managed seats only (adopted seats excluded loudly with `adopted_seat_not_role_resolvable_v1`), harness-pin-aware runtime match, least pending backlog, deterministic coordinate tiebreak. Declared `preferred_targets` stay the explicit override tier, byte-identical and never liveness-filtered; every previously-shipped spec behaves identically.
- **Resolve-once, record-in-the-packet**: resolution happens once inside the close+create transaction and records as the packet destination; replays consume the record (zero inventory reads); `rig workflow resume` re-resolves by design and is now capability-aware. Roles bind to the stable seat coordinate `{pod}-{member}@{rig}` — an agent handover behind the seat never strands the workflow.
- **Honest failures**: no live capable seat = structured `next_owner_unresolved` with per-candidate disqualifiers + fix line; zero-declaring rigs get a named message; instantiate hard-fails only on STRUCTURAL zero-role coverage (`bound_rig_role_uncovered`) — a declared-but-not-yet-running seat is fine (factory rigs warm up). Never a spawn, never auto-`add_member`, never a dead-seat route.
- **Exception routing rides the binding**: the exception model's orchestrator-role position resolves capability-aware on the bound rig (never-lost human@host fallback unchanged).
- **Scale-out = add a member under a role** (`rig add` fragments carry `role`); auto-scale-out is explicitly NOT built.

### The self-driving factory starter (`factory-rsi`)

- **New shipped starter: `rig up factory-rsi`** — the single-rig recursive-self-improvement factory MVP. One rig, seven seats (`plan-planner`, `build-implementer`, `check-qa`, `review-reviewer`, `dogfood-tester`, `release-manager`, `orch-lead`), running the new `factory-rsi` workflow. A launch-tier product starter (a `product-team` sibling), workspace-agnostic — point `--cwd <repo>` at whatever the loop should improve.
- **New builtin workflow: `factory-rsi`** — the inner loop `plan → implement → qa_check → review → release`, with `qa_check`/`review` `failed` → `implement` (bounded remediation), engine-routed — never an orchestrator relay. Dogfood is **decoupled** from this gated loop: the dogfood seat runs out-of-band against the **shipped** product and feeds its findings into the next plan (the RSI edge, ungated — no loop-stop in the MVP; the continuous out-of-band runtime mechanism is refined in a later release). The remediation loops are sanctioned only by the enforceable `loop_guards.max_hops`; a trip is an exception routed orchestrator-first (`exception_routing`), and `rig workflow resume` grants one more bounded window.
- **Recorded-state cycles**: the next plan's input is the *recorded* dogfood findings (`evidence_ref` / the packet trail), never a seat's chat memory — the RSI feedback is durable recorded state.
- **Publish stays a human act**: the release leg is two steps — `release_prep` (the release-manager PREPARES notes/docs/PR and records the evidence; un-gated, runs first) hands off to `release_signoff`, which holds the ship decision at the configured human gate target. Prepared artifacts exist before sign-off; no seat pushes, tags, publishes, or upgrades a host.
- **Rides the merged engine, no new machinery**: runs on the workflow engine + spec language + exception model as shipped, with the v0 hardcode seam (`target.rig: factory-rsi` + `preferred_targets` pin each role 1:1 to a seat) — no binding-layer dependency, no engine change. Runtime config: seats inherit their runtime's default model (no per-seat pin); plan/build/release/orch run on claude-code, and qa/review/dogfood run on codex for cross-runtime diversity against the builder.
- **No migrations. No breaking changes.**

### The member-exists instantiate advisory + cross-rig wrapping workflow

- **Mis-routed workflow destinations are caught loudly at instantiate, never silently orphaned.** A declared `preferred_target` that names a rig registered on this daemon but a MEMBER that does not exist (a typo or a stale seat name) now surfaces **ONE loud, aggregated advisory** on the shipped instantiate `advisories` list — naming the destination, every declaring step/role pair, the consequence (the work will not be claimed; it will surface as a stuck exception), and the fix hint (`rig ps` / add the member). Rendered exactly where advisories already render: the route body + CLI stderr. **No new surface, no new flag** — the shipped `target.rig`-degrade list simply gains a second producer.
- **ADVISORY, never a deny**: instantiate always proceeds; the queue transport gate stays rig-exists-only (unchanged). Scope guards: human-seat refs are classified before parse and skipped; raw/adopted (non-canonical) destinations are skipped (legitimate — the inventory cannot vouch for them); an unregistered rig keeps its existing loud transport rejection (no double advisory). Existence is structural — any lifecycle state, any member kind (a declared-but-not-launched seat or an explicitly named terminal member is a legitimate destination; liveness stays a projection-time concern).
- **Cross-rig wrapping workflow**: workflows declared on one rig may `preferred_target` a seat on another registered rig; the routing packet travels via the cross-host queue routing path (host-qualified destination form) and lands in the target host's DB. Local-rig-only workflows are byte-identical.
- **No migrations. No CLI changes. No breaking changes.** Advisory-free specs instantiate byte-identically.

### Pi agent runtime adapter

- **New runtime adapter: Pi** — an agent runtime beyond Claude/Codex, joining the shipped runtime dial as a first-class option in rig specs (`runtime: pi`) and pod member declarations. The adapter honors the standard runtime contract (identity via `rig whoami`, startup guidance, hooks, transcript path). Pi runtime seats participate in all workflow / role / queue / send / capture surfaces exactly like Claude/Codex seats.

### Terminal provider first-class treatment

- **The terminal provider dial gets first-class treatment across the terminal-facing surfaces** — the terminal launcher (`TerminalLauncher`), send/capture/broadcast surfaces, and the new `openrig-cmux` skill's `--provider cmux` seam honor a declared terminal provider per member with best-effort fallback. Existing seats using cmux keep their behavior byte-identical; declared-provider seats now route deterministically.

### Daemon read-path hardening

- **The daemon's read-path is hardened for the multi-host + workflow load** — SSE stream backpressure guards, projection caches, and additive indices for read-side query performance. **No functional behavior change** — reads that returned correct results before return the same results now, faster.
- **Migrations**: `053_sessions_node_id_index` (additive index) + `054_queue_transitions_archive` (archive table for read-side query performance). Additive only.

### New bundled skills (canonical + plugin, byte-parity guard)

- **`openrig-herdr`** — the full rig terminal open/views/status model: verbs, view grammar (`rig | pod:<rig>/<pod> | mission:<id> | slice:<id> | saved`), honest-partial/degrade reading, read-only policy (rig/pod interactive, mission/slice read-only-by-construction, saved per-member), scroll/copy + never-retroactive-flip honesty, same-size-only duplicate limit, terminal-views.yaml schema. AGPL clean-room rail — no herdr source text vendored. Ships in `skills/_canonical/core/openrig-herdr/` + `packages/daemon/assets/plugins/openrig-core/skills/openrig-herdr/`.
- **`openrig-cmux`** — the provider-agnostic vs cmux-specific delta (`--provider cmux`) with shipped-integration open-or-focus rule, patterns only (no arm's-length constraint pointing at openrig-herdr for the shared model). Ships in `skills/_canonical/core/openrig-cmux/` + `packages/daemon/assets/plugins/openrig-core/skills/openrig-cmux/`.

### Known Follow-ons

- **Save-verb** — did not land in 0.4.6; rides 0.4.7.
- **Twin fixture backfill** for the new workflow + multi-host UI routes (WorkflowsPage, WorkflowInstancePage, FleetPage, FleetBand, TerminalLauncher, HostConfigCard, HostIndicator, etc.) — non-blocking 0.4.7 hygiene fast-follow; UI acceptance carried by per-cut real screenshots + the two-host integration proof.
- **Carry-forwards from 0.4.4**: `openrig-user` bundled plugin stale-copy sweep, `whoami --all-hosts` silent host filter, managed-stop SIGTERM-escalation brittleness (recurred at 0.4.4 cutover), post-cutover reconcile-settle-visibility signal on `/healthz`.
- **iOS Safari** (Living Notes composer verification) — carry-forward from 0.4.4.
- **Wider mission-template prose sweep** — post-cut sequencing.
- **Continuous out-of-band dogfood runtime** — the factory-rsi RSI edge ships ungated in the MVP; the continuous mechanism is refined in a later release.

---

## [0.4.4] - 2026-07-06

**Status**: shipped; multi-host + Living Notes theme.

### Summary For Installing Agents

- **Package version**: bumps from `0.4.3`.
- **Migrations**: additive only. Existing v0.4.3 databases upgrade by running `rig daemon start` on the new daemon.
- **Node engines**: unchanged.
- **Backward compatibility**: `rig ps` default view flips to a consolidated all-active-rigs compact projection (the v0.4.0 current-rig-only default is retired); progressive-disclosure via `--full` / `-A` / `--rig <name>` returns the v0.4.3 default shape. `--json` shape unchanged (scope-not-shape). `rig host` gains three new verbs (`add` / `list` / `doctor`); transport posture documented (no behavior change).

### Headline

**Multi-host + Living Notes.** A shared rig topology can now span multiple hosts with staged whole-topology spin-up, real cross-host file movement, and a consolidated For-You feed that aggregates activity across every registered host. Living Notes ships as the durable INTENT → PLAN → DELIVERED signal layer with a one-structure review contract (single vertical stack, delete-not-demote) and cheap composer surfaces. Operator UX picks up `rig ps` consolidated default (with progressive disclosure), an agent-altitude coordination panel, and the operationalize-SDLC control plane. As-built docs closeout catches everything up.

### The SDLC control plane ships in source (OPR.0.4.4.23 — release requirement)

- **Conventions SSOT**: `docs/reference/sdlc-conventions.md` (copied into the assembled CLI package) — the section names the Living Notes UI projects (`## Intent` / `## Mini-requirements` / `## Proof contract`), the proof-contract format + `plannedRef` mockup pairing, the two staged-approval locks, the C1 proof header + closed sets, the three role contracts, the curation rule, the elastic-middle doctrine, and the advisory fail-open audit posture. Once shipped, the repo doc is the living SSOT; the corrective-redesign spec it derives from is the historical design record.
- **Scaffold**: `rig scope slice create` emits the convention sections + `proof/` + `PROOF.md` + an `IMPLEMENTATION-PRD.md` skeleton (elastic-middle note in its header) for **EVERY template kind** — enumeration-tested, so a future kind fails until covered. Mission templates carry the conventions pointer.
- **Advisory audit**: `rig scope audit` (both byte-identical classifier copies) gains `missing_intent_section` / `mini_requirements_missing_or_malformed` / `proof_contract_missing_or_malformed` / `ui_slice_missing_mockup` (mockup ref = a real image ref or plannedRef token, never bare prose) — low/info severities by construction (the exit code flips on HIGH findings only; records-and-advises, never gates). `rig workspace doctor` gains check #8 (`sdlc_convention_sections`, advisory warn) — the 7-check diagnostic is now 8.
- **Skill**: `mission-slice-sop` now ships in the canonical product skill source (+ `skills/_canonical` mirror), updated to teach the full flow: intent → mini-requirements + proof contract → mockups (UI slices) → plan-lock (`--scope spec`) → build the locked set → QA mockup↔delivered visual compare → `rig proof add` C1 drops → proof-lock (`--scope delivery`). The bundled openrig-core plugin's copy is now pinned by a CI byte-parity test. **Census (verbatim)**: before this slice, `mission-slice-sop` was absent from the canonical shared skill source and `skills/_canonical` mirror; the bundled plugin carried a stale orphan copy (from `c7f501a7`) with no guard — that orphan is replaced and parity-guarded. KNOWN residue: the plugin's `openrig-user` copy remains a wholesale-stale older edition with no mechanical guard (routed as a follow-up candidate, not swept here).
- **Bootstrap**: the shipped `openrig-start.md` overlay (the CLAUDE.md/AGENTS.md floor every managed seat sees) + the product-team and pm-team rig-spec cultures point fresh seats at the SOP skill and the SSOT at boot.
- **CLI help**: `rig proof`, `rig scope slice create`, and `rig scope slice approve` help text teach the flow and cite the SSOT; cli-reference gains the SDLC control-plane verbs section (`approve` locks, `rig proof add`, the audit advisories).

### `rig host` verbs + the documented multi-host transport posture (OPR.0.4.4.13)

- **New verbs (capped at exactly three)**: `rig host add` (registry writes validated by the loader's own rules — no more hand-edited YAML for the standard path), `rig host list` (config pointers, never secret values), `rig host doctor <id>` (stepwise distinct errors: transport → remote rig binary → daemon health → identity) with `--posture product-factory-vps` — the ONE built-in security baseline, three-valued per item (UNKNOWN is never pass).
- **Transport posture DECIDED + documented** (no behavior change): ssh carries pane ops (`send`/`capture`), http-bearer carries daemon REST (`up`/`down`/`launch`), `ps`/`whoami` follow the host's declared transport, fan-out is http-only; NO cross-transport fallback; NO http parity for send/capture in 0.4.4. Per-command table in cli-reference §Cross-host execution.
- **Product-factory bootstrap**: `scripts/bootstrap-product-factory-vps.sh` (fresh Ubuntu VPS → factory-ready; smoke-tested VPS posture as encoded defaults).

### BREAKING: `rig ps` consolidated all-rigs default + explicit disclosure ladder (OPR.0.4.4.21)

- **Default scope flips**: bare `rig ps` now shows **every ACTIVE rig on the host** as one compact O(rigs) row (the v0.4.0 current-rig-only default is retired — it hid running rigs from the operator's field of view). New display elements: the host rollup line ("N rigs · M seats · K need attention"), the archived/stopped count line, the drill-ladder footer, and an ATTN column (additive `attentionCount` JSON field).
- **`--json` is scope-not-shape**: still a bare array with the existing per-entry keys; scope widens to ALL non-archived rigs INCLUDING stopped ones (only the human table folds stopped rigs into the count line). Scripts that assumed current-rig-only add the existing `--rig <name>` flag — same schema, wider scope. **One-line migration for the old fleet firehose: `rig ps --nodes -A --full`.**
- **`-A`/`--all-rigs` keeps exactly ONE meaning** — the `--nodes` fleet widener. Bare `rig ps -A` is now a structured teaching error (all-rigs IS the default; archived history stays behind `--include-archived`).
- **`--nodes` names its scope everywhere**: session default applies locally only; `rig ps --host <id> --nodes` requires an explicit `--rig` or `-A` (implicit scope defaults don't cross host boundaries); multi-host fan-out is rollup-only by default; the full explicit ladder (`--all-hosts --nodes -A`, `--full` for complete records) fans out per-node with hostId-stamped projected rows.
- **`--all-hosts`/`--hosts --json` shape change**: emits the intra-P4 shared `AggregatedPayload` — `items` (per-host O(rigs) rows stamped with their origin `hostId`) + `hosts` (closed-enum per-host statuses: `ok | unreachable | unsupported-transport | auth-failed`).

### Multi-host foundation (OPR.0.4.4.11 + 13 + 15 + 18)

- **Shareable whole-topology staged spin-up (S11)** — a rig topology can be brought up in stages across multiple hosts; the spec + the daemon coordinate to reach a green whole-fleet state without requiring single-host bring-up.
- **VPS product-factory multi-host hardening (S13)** — `rig host` verbs (above) + the documented transport posture harden the fresh-Ubuntu-VPS → factory-ready flow. Product-factory bootstrap script + runbook ship for the smoke-tested VPS posture.
- **Multi-host consolidated For-You feed (S15)** — the For-You feed aggregates activity across all registered hosts in the topology. Real-host feed-subscription capture is sequenced as a lifecycle-post-publish belt-and-suspenders proof.
- **`rig file` cross-host movement (S18)** — files move across registered hosts via the `rig file` surface. Real registered-host two-host round-trip proves the flow on top of the VM stand-ins already merged.

### Living Notes signal layer (OPR.0.4.4.19 + 20 + corrective rebuild)

- **Living Notes signal layer (S19)** — durable agent-authored notes at mission and slice altitude; INTENT / PLAN / DELIVERED entries thread down the mission tree with agent authorship + timestamps.
- **Living Notes composer surfaces (S20)** — cheap authoring surfaces make Living Notes the first-class place agents record decisions, plans, and delivered work.
- **One-structure review contract §3.1 (corrective rebuild)** — the review surface reads left-to-right as a single vertical stack (INTENT above, PLAN + mockup in the middle, DELIVERED with paired proof at the bottom); a plan change **deletes** the old plan and writes a new one — never demotes / stacks multiple competing plans. Replaced an earlier three-column layout after human review.

### Operator UX (OPR.0.4.4.22)

- **Agent altitude coordination panel (S22)** — a coordination surface scoped to the right altitude (workspace / mission / slice) so the operator sees actual coordination state without drowning in per-seat detail. Composes with the workspace observability tabs shipped at 0.4.1.

### Docs closeout (OPR.0.4.4.24)

- **As-built docs closeout (S24)** — the as-built documentation family (`docs/as-built/architecture.md`, `docs/as-built/cli-reference.md`, codemaps) is caught up to what shipped through 0.4.4.

### Known Follow-ons

- **R2 — iOS-Safari S20** — deferred to 0.4.5 for iOS Safari verification.
- **R4 — S18 symlink footgun** — routed to the 0.4.5+ backlog.
- **`openrig-user` stale plugin copy + `whoami --all-hosts` silent host filter** — 0.4.5 candidates.
- **Wider mission-template prose sweep** — post-cut sequencing.
- **Belt-and-suspenders real-host proofs (R13-1 / R1 / R3)** — published-npm Linux install smoke, real registered-host two-host e2e for S13 + S18, and S15 real-host feed-subscription capture sequenced as post-publish lifecycle validation lanes. Shipped code already proven via VM/SSH stand-ins per PM rulings; real-host lanes are defense-in-depth belt-and-suspenders, not release gates.

---

## [0.4.3] - 2026-07-03

**Status**: shipped; "rigs that survive" theme.

### Summary For Installing Agents

- **Package version**: bumps from `0.4.2`.
- **Migrations**: additive only. `045_resume_verification`, `046_seat_identity_verdicts`, `047_events_node_type_index`. Existing v0.4.2 databases upgrade by running `rig daemon start` on the new daemon.
- **Node engines**: unchanged.
- **Backward compatibility**: `rig send` default posture changes — unknown / stale / missing / busy activity signals now advise-and-send instead of default-blocking; only `needs_input` (a real interactive picker on the target pane) is a hard send-refuse. `--dangerously-interact --reason "..."` override still available for intentional prompted-seat driving.

### Headline

**Rigs actually survive.** Crash-restore ledger (FR-3 → FR-7) survived a real hard power-off → reboot → `rig start`: both Claude and Codex seats restored to their **original** sessions with recalled pre-crash markers, zero fresh-prime. That's the load-bearing "rigs survive" claim, and it's proven at the operating-system level, not just in unit tests.

### Survival Backbone

- **Crash-restore resume-token ledger (FR-3 → FR-7 + FR-6.1)** — capture-on-adoption / snapshot-refresh / restore-target-pin / freshness threshold (1h advisory, `--fresh` re-verify, FR-6.1 periodic re-stamp) / **no-silent-fresh-prime** guarantee on the restore path.
- **Fixture-home isolation guard** — a fresh-prime that would clobber a live rig's home dir is refused loudly.
- **Liveness PID-verify** — daemon distinguishes a live seat from a dead-PID ghost.
- **Daemon event-loop health + terminal broker resilience** — health signal exposed; `TerminalSessionBroker` recovers cleanly across daemon restarts.
- **Startup-proof** — challenge-verified orientation read; seat can't skip past its orientation material.

### The Deny-by-Default `rig send` Reversal

The 0.4.1 3-layer guard was too strict at the fleet level — unknown / stale / missing / busy all default-blocked, requiring `--dangerously-interact` for routine coordination. Corrected:

- **Only `needs_input` hard-refuses** — that's the actual footgun-point.
- **Unknown / stale / missing / busy advise-and-send** — peer sends land; operator sees the advisory in output.
- **`--dangerously-interact --reason` override** — unchanged for intentional prompted-seat driving.

Also: **Codex activity-signal hardening** so idle Codex takes normal sends while the genuine prompt block holds; **hook-trust autoclear** fast-follow for fully-unattended Codex restore.

### `rig send` Unified Targeting

Multi-recipient list + `--pod` + `--rig` — reuses broadcast fan-out + per-recipient guard. Backward-compatible.

### Wave-2 UI + Theming

- **Rig-status + launch-control UI** — start / stop / recover a rig from the workspace surface; launch modal for mixed-plan rigs.
- **Switch-client view-retarget** — a switch-client action lands on the correct target view.
- **Dashboard theming (Vellum Dark opt-in)** — `light` = existing `:root` (byte-identical); `dark` = first shipped alternate; token-block + registry scales to N. Uses Tailwind `darkMode: 'selector'`.

### Recovery + Seat Lifecycle

- **Seat-handover full-cycle** — outgoing seat delivers captured context to a fresh successor; resume marker carries via FR-3; loud-unwind on both lanes on failure.
- **Seat-forking closeout** — fork lifecycle terminates on the shared checkpoint; predecessor + successor named.
- **Idle-gate watchdog** — idle seat holding a claimable gate qitem is woken with bounded skip-recording.

### Hardening + Bug Pile-ins

- **Session-admin mutation auth-guard** — admin mutation surface no longer reachable without the correct auth posture.
- **Secret-boundary B1 hardening (`rig auth`)** — fd-first: open the fd + operate on the fd, never re-resolve the path. Closes the check-then-use gap under interruption / concurrent-legitimate-rig-process scenarios (TOCTOU class closed as a consequence). Leak-hunt regression against the real credential file.
- **`rig queue show` bounded body preview** — long qitem bodies truncated in show view; full body inspectable via the queue-item drawer.
- **Manual configurable compaction trigger + same-seat guard** — Claude Code seats can be compacted from outside the seat; same-seat mutation refused.

### Doctrine

- **`mission-slice-sop` skill** ships — per-file rules for `PROGRESS.md` / `PROOF.md` / `MISSION_NOTES.md` / `MISSION_BRIEF.md` / `README.md`, the SCAFFOLD/POPULATE/PROJECT/VERIFY lifecycle, hot-potato queue handoffs, `rig scope audit` backstop.

### Known Follow-ons

- Slice-04 real-provider handover VM-marker — code proven at runtime; real-provider end-to-end VM-round-trip is a fast-follow proof capture (not a claim gap; the load-bearing survival proof is the crash-restore capstone).
- `rig ps` consolidated-default + progressive disclosure — captured for 0.4.4.
- Deploy-identity: git SHA via `/healthz` + `rig --version` (version-truth-vs-commit-truth observability gap) — captured for 0.4.4 Discovery.
- Managed-hooks-via-`requirements.toml` — later fast-follow.
- Skill-layer cut depth (slice-25) + dashboard glyph swap (slice-24) — deferred.

---

## [0.4.2] - 2026-07-01

**Status**: shipped; targeted CLI hotfix.

### Summary For Installing Agents

- **Package version**: bumps from `0.4.1`.
- **Migrations**: none — no schema changes ship in `0.4.2`.
- **Node engines**: unchanged.
- **Backward compatibility**: no CLI surface, daemon, or dependency changes. `rig daemon status` no longer false-negatives during the daemon's post-start listener-bind window; genuine-down reporting is unchanged.

### Fixed

- **`rig daemon status` false-negative after restart** — the probe's single `/healthz` fetch lost to the post-restart HTTP-listener bind window (process up, not yet accepting), causing a false "Daemon not running" / "healthz failed" report even though `/healthz` was returning `200`. Fixed by wrapping the three `getDaemonStatus` `/healthz` branches in a status-probe-local bounded settle (max 5 attempts, 200ms backoff, hard-bounded). Genuine-down still fails all attempts and is reported stopped / unhealthy after the budget — never masked, never an unbounded wait.

### Scope

- `packages/cli/src/daemon-lifecycle.ts` — three probe branches now go through `probeHealthzWithSettle`.
- `packages/cli/test/daemon-lifecycle.test.ts` — focused probe-layer tests: transient-then-healthy settles to running / healthy; pid-alive-but-never-answers stays `healthy: false`; genuine-down still reported stopped after the hard-bounded budget.

No dependency, script, config, or behavioral package-field changes beyond the CLI hotfix and version bumps.

---

## [0.4.1] - 2026-06-30

**Status**: shipped; observability + operator-UI overhaul.

### Summary For Installing Agents

- **Package version**: bumps from `0.4.0`.
- **Migrations**: additive only. Migration 044 adds a nullable `queue_items.summary` column; pre-0.4.1 items degrade cleanly to a body-fallback label. Existing v0.4.0 databases upgrade by running `rig daemon start` on the new daemon.
- **Node engines**: unchanged.
- **Backward compatibility**: `rig send` defaults now refuse a send when the target pane is at an interactive prompt or permission block (3-layer guard: L0 default-blocked, L1 `--raw` still guarded, L2 `--dangerously-interact --reason "..."` audited override). `rig queue create` + `rig queue handoff` gain an optional `--summary` field with WARN-on-author (does not hard-break existing callers). Cosmetic Project tab renames: Topology → Workflow (test-id stable as `project-tab-topology`); Queue folds into Story.

### Headline

OpenRig v0.4.1 is the **workspace-as-mission-cockpit** release: a coherent altitude projection (workspace → mission → slice), a Mission **Steering** landing tab (`STEERING.md` + `MISSION_BRIEF.md`), a **Story** queue-item DAG git-graph that reconstructs what actually happened on a mission, a **Workflow** spec visualizer, a **Proof** tab, a Workspace **Portfolio** panel, an **Artifacts** navigator, and a **Progress** heat-map — all derived through a new UI digital twin so visual intent can be approved before any UI slice is built.

### New Top-Level CLI Verbs

- **`rig auth`** — product-native, CLI-local Codex auth-profile management with a hardened secret boundary (refuses symlinked active auth, hardlink + symlinked-parent escapes out of `CODEX_HOME`). List / show / switch / capture / forget profiles under `~/.openrig/codex-auth/`.

### `rig send` — Interactive-Prompt Guard

- **L0 (default)** — blocks `rig send` when the target pane is at an interactive prompt or permission block. Hook-primary (Codex `PermissionRequest`) with a hardened capture-pane fallback (12-line trailing-content scan + 15-second send-readiness freshness).
- **L1 — `--raw`** — exact keystrokes; the L0 guard still applies.
- **L2 — `--dangerously-interact --reason "..."`** — explicit override, implies `--raw`, requires `--reason`, writes an audit row.

### Workspace Observability Surfaces

- **Mission Steering tab** — landing tab when you click into a mission. Panel 1 projects `STEERING.md` (what agents are currently being told to do); Panel 2 projects the new mission `MISSION_BRIEF.md` doctype (the locked 7-section template).
- **Mission Brief doc-type + projection** — `rig scope init-workspace` / `rig scope mission create` emit a root `MISSION_BRIEF.md` from the 7-section template (Brief / What & why / Building / Progress / Proven / Needs you / Pointers); the Steering tab renders it markdown → UI.
- **Story tab — queue-item DAG git-graph** — scrollable, upward-growing git-graph derived from `chain_of_record` + handoff lineage; single-parent edges only (no invented merge state); one-line rows over a curved gutter; Tier-3 drawer with the full agent-speak body + chain. Mission + slice altitudes; client-side from `/api/queue` (no new surface). Queue tab folds into Story.
- **Workflow tab — spec visualizer** — finishes the half-built Project Topology tab into a real read-only visualizer of the configured workflow spec (dotted-grid canvas, dark-header step cards, per-step state dot, dagre LR layout, amber reject → rework loop-back). Label rename Topology → Workflow (`project-tab-topology` id-stable). Mission + slice altitudes.
- **Proof tab** — per-slice proof galleries + empty-state for scaffolded-but-unpopulated slices; reads from each slice's `proof/` directory and an optional `PROOF.md` summary.
- **Progress heat-map** — Project Progress tab consolidates to the heat-map (per-slice rollup cards retired).
- **Artifacts navigator** — slice-altitude `ArtifactsNavigator` replaces the prior `SliceArtifactsTab` card wall; resolves via the existing `/api/files/*` surface; Decisions surface routes through Story (decision-of-record items are Story nodes).
- **Workspace portfolio** — workspace parent-altitude cross-mission portfolio panel (mission list + steering glance on expand, lazy `MISSION_BRIEF.md` fetch); rollup metric counts *proven* (from `hasProofPacket`) rather than `done`.

### UI Digital Twin + Visual-Intent Convention

- **UI digital twin (harness)** — a derive-from-source twin renders all six real Project UI surfaces 1:1 daemon-free from typed fixtures (cache-seed + a thin fetch override + a seeded SSE stream; **not** MSW). One self-contained `intent.html` per surface; tsc compile-time drift-guard; ~2-step per-slice authoring loop; production-isolated dev-only target. Per-surface build: `TWIN_ROUTE=<route> npm run twin:build`.
- **`rig scope` intent-visual slot** — `rig scope slice create` scaffolds an `## Intent visual` slot in the slice `README.md` (with `[change.diff]` + the `TWIN_ROUTE=<route> npm run twin:build` rebuild command). Non-visual slices get an explicit `N/A` line.
- **Visual intent → proof convention** — adopted alongside the harness.

### Topology + For-You

- **Topology edge-flow animation** — when a real queue handoff or `rig send` travels an edge, the edge animates in the handoff direction, brightens while live, then settles static after TTL. Animates **only** on a real queue/send signal (no workflow DAG, no ambient motion); reduced-motion omits the flow.
- **For-You phone restyle + real-data fidelity** — the Dashboard restyle reaches For-You as a phone-friendly cards layout with an altitude-dial level filter (All activity → Highlights → Needs you). The internal `source.type` wrapper string no longer renders, and the vestigial storytelling-preview band that ignored the level filters is removed.

### Reliability + Correctness

- **Fresh-install daemon-start fix** — `@hono/node-ws` is now declared in `@openrig/cli` (the CLI vendors the built daemon and does not depend on `@openrig/daemon`, so its `package.json` must mirror the daemon runtime deps for a global install to resolve them). A packaging-completeness gate now fails the test suite if a daemon runtime dep is not mirrored in the CLI.
- **Table / hybrid terminal-action reliability** — terminal-action errors surface as a visible alert instead of silent failure on the topology Table view + the hybrid surface; the Table terminal now opens cleanly.
- **Queue-item human-readable summary** — additive nullable `summary` field on queue items (migration 044). The Story-row label prefers the authored summary and degrades to the body fallback for pre-0.4.1 items. The agent-speak body remains the source of truth and is inspectable in the queue-item drawer.
- **Seat-scoped post-compaction restore** — Claude Code seats get a scoped, idempotent restore packet derived from the JSONL transcript.
- **Table-view crash fix** — null-safe TanStack filter + an `ErrorBoundary` on all three topology Table mounts (host / rig / pod).
- **Dashboard route refresh** — cosmetic visual overhaul of the welcome / home launcher route (paper-draft launcher grid + six cards + Field Environment).

### Conventions Adopted

- **Visual intent → proof** (the digital-twin convention) — derive-from-source twin (no MSW), one `intent.html` per surface, twin-data-freshness as the residual release-close check.
- **Release-durability close AC-9 — skill-cascade integrity**.
- **Release-durability close AC-10 — twin-data-freshness**.

### Known Limitations + Follow-ons

- The skill-layer cut still awaits a decision on the load-bearing set; the cut does not execute in this release. The shipping cascade-drift checker (slice 04.3) is not in this cut.
- Convention drift control (slice 28) is partially delivered (convention ratified + folded into the release-close gate; product skill + audit-code in flight).
- Twin capture tooling (slice 11.2) is in flight; the twin harness ships.
- Workspace UX architecture (slice 15) design-discovery scope is approved; remaining mockups are in flight.
- For-You embedded terminal phone-UX is a non-gating polish check, not yet phone-verified.
- `rig send` hook-primary `PermissionRequest` path lands with this release; the fallback capture-pane guard is fully proven; the hook-primary path rides its full proof on the next iteration.
- `rig auth` deeper structured secret-boundary follow-on is tracked separately, not in this cut.
- Inherited cascade-metadata hygiene from v0.4.0 remains the documented residue; bulk fix is a separate work item.

### Carry-Forward From v0.4.0

The v0.4.0 cascade-metadata hygiene findings (`missing_provenance` + `missing_verified` on the skill layer) remain the documented residue. Other v0.4.0 known issues (managed-seat Codex hook-trust ID-scrape, resume auto-capture-on-reconcile, post-host-adoption smoke for `rig seat clear-attention` + Codex resume posture) carry forward to subsequent releases.

---

## [0.4.0] - 2026-06-20

**Status**: wrap-gate CLEAR; lifecycle push / npm publish / tag held for authorization from the project owner.

### Summary For Installing Agents

- **Package version**: bumps from `0.3.4` at the lifecycle wrap step.
- **Migrations**: additive only; no schema-breaking migrations. Existing v0.3.4 databases upgrade by running `rig daemon start`.
- **Node engines**: unchanged.
- **Backward compatibility**: read-command DEFAULTS change (compact-by-default for `rig ps`, `rig whoami`, `rig queue list`, `rig restore-check`, `rig context`); `--full` returns the v0.3.4 default shapes. `rig queue list` adopts docker / kubectl-aligned grammar (`-a` / `-A` / `--full` / `-o json|wide` / `--mine` / `--source` / `--destination`); the prior unscoped firehose default is retired (opt-in via `-A -a --full`). Existing flag forms continue to work and compose with the new grammar.

### Token-Efficient Defaults (headline)

Five read-commands flip from firehose-by-default to compact-by-default — closes a ~225,000-token aggregate context-window cost on aged hosts.

- **`rig ps`** — compact TL;DR per node (slice 25); `--full` for v0.3.4 shape; `--rig <name>` / `--session <sess>` filters. **Slice 34** breadth default flipped to current-rig (derived from `OPENRIG_SESSION_NAME`'s `@<rig>` suffix); `-A`/`--all-rigs` for fleet breadth; all-states default preserved (topology/readiness signal, unlike queue-list); `--full` JSON now emits `resumeTokenPresent` boolean instead of the resume-token value (security fix). Daemon-side payload source-dedup (slice 26): `recoveryGuidance` no longer duplicated per-node; `contextUsage` compact in list payload.
- **`rig whoami`** — compact identity-recovery essentials by default (~192 tokens vs ~909); `--full` (alias `--verbose`) returns v0.3.4 payload. Allowlist projection — future fields default to `--full`.
- **`rig queue list`** — docker / kubectl grammar (slices 28 + 32): `-a` for history, `-A` for cross-rig breadth, `-o json|wide` for encoding, `--mine` / `--source` / `--destination` for scope. Default is active + compact + current-rig.
- **`rig restore-check`** — summary counts + not-ready seats only by default (slice 29); `--full` for complete per-seat detail. Closes the largest measured bomb (~79,000 → low thousands).
- **`rig context`** — compact summary by default (slice 30); `--full` for complete payload.

### New Top-Level CLI Verbs and Subcommands

- **`rig skill audit`** (slice 10) — read-only audit of the skill cascade. Detects `missing` / `stale` / `self-referential` / `invalid-date` / `mirror-drift` across canonical → product mirror → hub cwd → installed plugin. False-green prevention: emits `unable-to-audit` exit `2` rather than reporting `clean` when evidence unavailable.
- **`rig scope mission|slice progress`** (slice 33) — deterministic `PROGRESS.md` updates through the command surface rather than hand-edited markdown. `rig scope mission|slice create` now scaffold `PROGRESS.md` automatically.
- **`rig scope mission|slice stage / verified / reconcile`** (slice 35) — maturity vocabulary from `conventions/scope-and-versioning` §2 enforced through commands. `stage <id> <new-stage>` sets `stage` (wip / provisional / established / canonical / superseded / retired); `superseded` REQUIRES `--successor`; invalid stages rejected. `verified <id> --against "<source>"` stamps `verified: <today> against <source>`; `--against` MANDATORY (bare timestamps rejected — the anti-stale keystone). `reconcile <id>` is the idempotent repair verb (backfills `PROGRESS.md` + conforms `id`/`stage`/`verified` frontmatter + repairs id-registration ghosts). `create` now writes mandatory `stage` (default `wip`) + a `verified` placeholder. `show` derives read-time effective-reliability projection from (stage × verified) — stale-`verified` `canonical` reported as effectively `provisional`. Composes with slice 33 to make `rig scope` the deterministic convention-enforcer.
- **`rig seat clear-attention`** extended to derived projection staleness (slice 16) — reaches the second class of projection staleness (`restoreOutcome=failed` on a live ready session) that v0.3.4 couldn't.

### UI + Topology + Identity

- Real (interactive) terminals (slice 01) — per-seat terminals are interactive; read-only 3-second snapshot view retired for local-host seats. Global `LiveTerminalRegistry` caps concurrently-live terminals (`ui.terminal.max_live_terminals` config); `LiveTerminalProvider` + `ProgressiveTerminal` interaction model — live where the user is looking, static smoked-glass thumbnails everywhere else; in-place multi-live in the topology grid; shared smoked-glass styling across focused / popover / grid / node-detail.
- Real-terminal session broker (slice 38) — release-critical reliability: a daemon-owned `TerminalSessionBroker` keyed by canonical `sessionName` (one tmux pipe-pane per session, N WebSocket subscribers, output fanout, session-level seed + shared scrollback ring, input-owner semantics, honest cleanup). Closes the "second view steals output from the first" failure mode (tmux's one-pipe-pane-per-pane constraint). `terminal-ws` is now a thin broker subscriber. Resize policy = canonical fixed geometry (120×40); subscribers fit/scroll their container, no per-subscriber tmux resize.
- Unified static/live terminal component (slice 39) — shared `StaticTerminalPlate` + opaque mirror + static line-return fix + 90×27 mirror geometry (fit-to-container projection of the broker's 120×40 live stream); fontSize-scaling for selection on scaled views (not CSS transform); geometry-comment sweep (behavior-neutral).
- Agent Images library polish (slice 07) — Fork-now + row metadata + nested-failure rendering.
- Attention / activity detection elite tier (slice 09) — richer `agentActivity` consumption.
- Topology graph-view ghost render fix (slice 21).
- Reliable active/idle node state (slice 18) — DOT→terminalActive fallback; dead `pane_silence_flag` retired.
- Multi-host dogfood hardening (slice 02).
- Native Codex session-identity capture (slice 11) — foundation for 0.4.1 identity refactor.
- Codex resume preserves approval posture (slice 17).
- Scope-backed progress rails (slice 15).

### Bug-Fix Wrap

- Wrap convergence fixes (slice 24) — P1 For-You drill captured/live contract + P2 daemon test-harness WebSocket registration.

### Known Limitations / Carry-Forward

- **Plugin-lineage drift in `openrig-core`** — the openrig-core plugin skill lineage is divergent/stale; full re-sync is OPR.0.4.1.4 (rides 0.4.1). Boot-path layers (canonical + hub cwd) verified current in wrap-gate AC-3 sweep. `rig skill audit` (slice 10) is the runtime mechanism for future drift detection.
- All earlier "PUSHED to 0.4.1" carry-forwards from the original wrap-gate were RESTORED to 0.4.0 during the wrap: slice 34 (`rig ps` current-rig default + `-A`/`--all-rigs` + `resumeTokenPresent`) landed — see Token-Efficient Defaults; slice 35 (`rig scope` stage/verified/reconcile) landed — see New Top-Level CLI Verbs. Real-terminal-related slices 38 + 39 also shipped via the project owner's live-dogfood forward-fix authorization on 2026-06-21. Nothing of substance carries forward to 0.4.1 from the original wrap-gate set.

### What To STOP Using

- Stop using `rig ps --nodes --json` as the casual status check assuming v0.3.4 shape; compact default IS the casual check.
- Stop using bare `rig queue list` as the cross-rig firehose; default is now active + current-rig.
- Stop using `rig whoami --json` for the heavy payload on boot; default is compact.
- Stop using `rig restore-check` as a per-seat-detail fleet scan; default is summary + not-ready only.
- Stop hand-editing `PROGRESS.md` markdown; use `rig scope ... progress`.
- Stop applying the `token-efficiency-boot-guardrail` pack's CLI-command prohibitions on hosts running 0.4.0 (host-version workarounds; CLI-prohibitions half retires at host-upgrade). The pack's bounded-local-search + scope/over-flag discipline GRADUATE to a standing convention.

### Verification

- Wrap worktree clean on `8d55ea60`.
- CLI surfaces source-verified against the command modules at the release SHA.
- The historical CLI→skill cascade sweep reported the internal canonical skill source → product mirror at `packages/daemon/specs/agents/shared/skills/core/openrig-user/SKILL.md` → hub cwd `.claude/skills/openrig-user/SKILL.md` + `.agents/skills/openrig-user/SKILL.md` as byte-identical (reported md5 `e2aa9176`). This records the historical report, not a fresh mirror check.
- cli-reference.md updated for 6 changed commands + new `rig skill` section; `last-verified-against-source` bumped to `8d55ea60`.
- Stale-pattern grep (`dumps everything` / `--notify required` / `rig down 404`) returned 0 hits across active SKILL.md locations.
- The historical AC-6 self-check evidence was internal and is not a public reproducible receipt.

---

## [0.3.4] - 2026-06-15

**Status**: released. npm `@openrig/cli@0.3.4` (latest); GitHub Release
`v0.3.4`; git tag `v0.3.4`.

### Summary For Installing Agents

- **Package version**: package metadata bumped at release-manager step;
  CLI reports the new version after `npm publish`.
- **Migrations**: no new schema-bumping migrations in 0.3.4. Existing
  databases upgrade by running `rig daemon start` on the new daemon.
- **Node engines**: unchanged from 0.3.3 (CLI accepts Node `>=20`).
- **Backward compatibility**: existing CLI argument shapes, daemon
  route paths, RigSpec/AgentSpec schemas, and persisted settings
  remain backward compatible. New routes are additive
  (`POST /api/rigs/:id/up` plan / apply path is the same path 0.3.3
  shipped; `POST /api/sessions/:session/reconcile` is new;
  `POST /api/sessions/:session/clear-attention` is new;
  `POST /api/rigs/:rigId/nodes/:nodeRef/launch` and
  `POST /api/rigs/:rigId/nodes/launch-subset` are new). New CLI
  commands (`rig start`, `rig reconcile-session`,
  `rig seat clear-attention`) are additive. `rig up` flips from
  fresh-by-default to resume-original-by-default — callers that
  implicitly relied on fresh-prime as the default must now name
  `--fresh <seats...>` explicitly.

### `rig start` — Recovery Entry Point (slice 01)

New top-level command. Sequences existing primitives: daemon-start
-> kernel auto-boot wait -> candidate listing -> picker / flags ->
per-rig restore (`/api/rigs/:id/up`) + reconcile:

```
rig start                            Interactive: daemon + kernel + pick-and-restore
rig start --last                     Headless: restore all rigs that were last running
rig start --all                      Headless: restore all rigs with restore-usable snapshots
rig start --rigs <name> [<name>...]  Headless: restore only the named rigs
rig start --json                     JSON output for agents
```

- **Id-grounded end-to-end**: candidate preview and apply both go
  through `POST /api/rigs/:id/up`. Same-name rigs surface as
  separate candidates; selection carries `rigId` so the name-based
  `/api/up` route is never consulted in the recovery path (no
  `ambiguous_name` 409).
- **Re-codes nothing**: same `/api/rigs/:id/up` that
  `rig up <existing>` uses; same five-term vocabulary on the
  seat-level outcome.

### `rig up` — Resume Original By Default (slice 02)

`rig up <existing-rig>` resumes original sessions by default.
`--fresh <seats...>` is now the explicit per-seat opt-in for
operation B (deliberate fresh-prime):

- **Default**: seats resume; outcome reports `resumed`.
- **`--fresh <logicalId> [<logicalId>...]`**: deliberate fresh-
  prime for the named seats; outcome reports `fresh-primed`.
- **`awaiting-decision`**: when the daemon cannot resume and the
  operator has not opted into fresh. TTY callers get a per-seat
  `[y/N]` prompt; headless callers get the explicit hint
  `rig up --existing <source> --fresh <logicalId>`. ZERO session
  started for `awaiting-decision` seats.
- **Backward-incompatible default flip**: callers that implicitly
  depended on fresh-prime as the default must now name `--fresh`
  explicitly. The `--existing` flag (treat `<source>` as a rig
  name) is unchanged.

### `rig reconcile-session` — Adopt a Hand-Resumed Session (slice 03)

New top-level command. Adopts a LIVE, hand-resumed canonical
session back into its persisted node without launching:

```
rig reconcile-session <session>
rig reconcile-session <session> --rig <rigId> --node <logicalId>
rig reconcile-session <session> --no-launch
rig reconcile-session <session> --json
```

- **NEVER launches / relaunches / kills / replays startup / presses
  resume menus / compacts / types into the pane.** The only mode
  this command has; `--no-launch` is accepted for explicitness.
- **Same node id, no re-key**: the live process binds back to its
  OWN persisted node.
- **Honest reporting**: projection drift is a list of unproven
  metadata fields; conversation continuity is reported as a status
  string, never claimed as proven.
- **Daemon route**: `POST /api/sessions/:session/reconcile`.

### `rig up --plan` — Read-Only Restore Preview (slice 04)

```
rig up <existing-rig> --plan [--json]
```

- **No mutation**: returns the restore plan only.
- **Per-node `intendedAction`**: `resume` / `fresh-prime` /
  `awaiting-decision` keyed to the five-term vocabulary.
- **Snapshot the plan would consume**: surfaced in the response so
  the operator can verify the floor before apply.
- **Honest async timeout**: when the preview cannot complete
  within bound, the response says so rather than claiming a clean
  plan.

### Pod-Aware Claude Resume-Selection Menu (slice 05 rev1 BLOCKING)

`ClaudeCodeAdapter.verifyResumeLaunch` now treats a Claude
resume-selection menu the same way it treats the Codex
unresolved-gate case (the 0.3.3 slice 21 FR-2 pattern):

- Returns immediately with `recovery: attention_required` and
  last-12-line pane evidence on BOTH the inner poll loop and the
  final-probe exit path.
- ZERO numeric selection keystrokes are ever sent.
- Routes into the existing `HarnessLaunchResult` ->
  startup-orchestrator `startupStatus: attention_required` ->
  `ps` / `status` projection — same path the Codex case uses.

### Five-Term Restore Status Vocabulary (slice 06)

The seat-level status on `rig up`, `rig restore`, and `rig ps` is
now ONE of:

- **`resumed`** — original session continuity proven by the
  native-resume probe.
- **`fresh-primed`** — operator opted into deliberate fresh-prime
  (operation B); a brand new session started instead of resumed.
- **`awaiting-decision`** — daemon could not resume and operator
  has not opted into fresh. ZERO session started. The honest
  zero-session state.
- **`attention_required`** — seat is live or parked but needs
  operator action (auth gate, model-selection menu, trust prompt,
  stuck recovery). NEVER reported as `failed`.
- **`failed`** — the launch transport itself failed.

Replaces the prior 2-3 term collapsed model that hid edge cases.
`awaiting-decision` is new and replaces the prior pattern where
zero-session outcomes were either misreported as success or as
failure.

### Codex Profile-V2 Preflight (slice 07 rev1 BLOCKING)

Profile-load check on profile-bearing launch and restore
surfaces, with narrowed legacy-profile detection:

- **Legacy detection requires legacy-specific patterns only**:
  `contains legacy`, `[profiles.<name>]`, `cannot be used while.*
  legacy`, `legacy profile selector`. The prior generic match
  against `failed to load configuration` was also catching
  invalid-TOML stderr and giving the wrong migration hint.
- **Invalid TOML surfaces the parse reason**: up to 3 stderr
  lines (e.g. `expected newline`) with a generic TOML-validity
  hint instead of a wrong hint pointing at
  `[profiles.<profile>]`.
- **Stale comment in `codex-runtime-adapter.ts` corrected**:
  absent `.config.toml` passes (Option B), not fails.

### cmux Launch Readiness (slice 08)

Launch path no longer silently produces a partial cmux workspace:

- **Honest partial-workspace state**: when cmux comes up with a
  subset of expected windows / panes, the seat surfaces an honest
  partial state instead of being projected as launched-clean.
- **One-click open-missing affordance**: UI surfaces the one-click
  path to open the missing workspace pieces.

### Periodic Snapshots (slice 09)

`PeriodicSnapshotScheduler` ships as the crash-insurance floor
under event-driven and teardown snapshots:

- **`snapshots.periodic.enabled`** (default `true`): master
  switch.
- **`snapshots.periodic.interval_seconds`** (default `300`):
  per-rig snapshot interval.
- **`snapshots.periodic.retention_keep`** (default `10`):
  per-rig `auto-periodic` retention count.
- **`auto-periodic` snapshot kind**: captured per enabled rig on
  interval; pruned by `retention_keep`.
- **Restore selector**: treats `auto-periodic` and `auto-pre-down`
  symmetrically — the newer wins. A daemon crash between teardown
  snapshots no longer loses arbitrary lifecycle state.
- **`rig ps` / status**: surfaces last-snapshot / floor so the
  operator can see the crash-insurance floor at a glance.

### `rig seat clear-attention` (slice 10)

New subcommand on `rig seat`. Evidence-gated, operator-attested,
audited reconcile of a stuck `attention_required` seat back to
`ready`:

```
rig seat clear-attention <session>
rig seat clear-attention <session> --reason "<operator attestation>"
rig seat clear-attention <session> --json
```

- **Without `--reason`**: clear requires daemon-side evidence the
  seat is back to a clean state.
- **`--reason <text>`**: operator-attestation override of the
  evidence gate; the attestation string lands in the audit row
  verbatim.
- **Daemon route**: `POST /api/sessions/:session/clear-attention`.
- **Output**: `Cleared <session>: <from> -> ready (<clearedBy>)`.
- **Replaces** the hand-edit-SQLite / fake-clear pattern. Node id
  is unchanged.

### Node-Granular Managed Partial Restore (slice 11)

`rig launch` relaunches a seat or subset by logical id through
orchestration:

```
rig launch <rigId> <nodeRef>                  Single seat
rig launch <rigId> --seats <a,b,c>            Subset (comma-separated)
rig launch <rigId> --seats <a,b> --hold-reason "<text>"
rig launch <rigId> --seats <a,b> --json
```

- **Single target**:
  `POST /api/rigs/:rigId/nodes/:nodeRef/launch`.
- **Subset**: `POST /api/rigs/:rigId/nodes/launch-subset`.
- **Partial outcomes never collapsed**: `launched`, `held` (with
  reason), `alreadyRunning`, and `failedTargets` (liveness
  unknown) reported separately.
- **Retires** the v0.3.x-era `pod_aware_launch_unsupported`
  dead-end and the "use `rig up` instead" workaround that lost
  per-seat control.

### Slow Codex Resume Classification (slice 13)

Internal classification tweak in `verifyResumeLaunch` for slow
but genuinely-resuming Codex sessions:

- Previously the slow path mis-categorized through the
  unresolved-gate branch.
- Now correctly classifies through the five-term vocabulary and
  reaches `resumed` when the readiness probe confirms.

### What to STOP Using

- `rig up <existing-rig>` is no longer fresh-by-default. Use
  `--fresh <seats...>` for deliberate fresh-prime.
- A live or parked seat is NEVER `failed`. Use
  `attention_required`. The honest zero-session state is
  `awaiting-decision`.
- `pod_aware_launch_unsupported` / "use `rig up` instead" for
  per-seat relaunch is RETIRED. Use `rig launch <rigId> <nodeRef>`
  or `rig launch <rigId> --seats <a,b>`.
- Hand-editing SQLite or fake-clearing a stuck
  `attention_required` seat is RETIRED. Use
  `rig seat clear-attention <session>` (evidence-gated) or
  `rig seat clear-attention <session> --reason "<attestation>"`
  (operator-attested, audited).
- Relying only on event-driven or teardown snapshots for crash
  safety is RETIRED. The periodic snapshot scheduler is the
  floor; tune `snapshots.periodic.*` to taste.
- Classifying invalid TOML as a legacy-profile problem is
  RETIRED. The Codex profile-v2 preflight surfaces the actual
  parse reason.
- Restoring a hand-resumed session by relaunching the whole rig
  is RETIRED. Use `rig reconcile-session <session> --no-launch`.

### Known Limitations / 0.3.4 Carry-forwards

- **`rig view list/show --json` flag inconsistency** —
  wrapper-layer routing path remains; the daemon's
  `view show <name>` route returns JSON correctly when invoked
  directly. Workaround: human-readable output for now.
- **`docs/DESIGN.md` docs-guard ledger** — design-doc update
  ledger carries forward; no runtime impact.
- **Slice-21 FR-1 (native Codex session-id hook)**: scope-tipped
  to 0.4.0 after build-time forensic. Carried forward from 0.3.3.
- **Slice-13 component 3 (auto-rollout dispatcher)**: skill-layer
  landing remains; product-code dispatcher / invocation is
  intentionally out of the shipped runtime bundle. Carried
  forward from 0.3.3.
- **Slice-05 sub-scopes carried forward**: agent / port /
  managed-app collision detection (Item 4.3); broader
  install-into-existing-rig pathway acceptance (Item 4.4);
  `--target-name` CLI flag for install-time rig-name overrides.
- **Slice-21 FR-4(d) accepted-queue-state schema**: deferred from
  0.3.2; carried forward.
- **Onboarding journey + battle-hardening**: slices 04
  (new-user-journey), 08 (hooks-elite), 10 (rig-self), 11
  (personal-rig) carried forward to a later release.
- **Workspace symlink alignment**: daemon-side workspace-resolver
  alignment with operator symlinked workspace roots remains a
  follow-up; non-blocking for 0.3.4.
- **Slice-13 permission-block-routing-architecture remains held**:
  big-green-light gated by operator review; `rigx-experimental`
  only; not split-deferred (stays held).
- **0.3.4 host-upgrade flow held**: operators installing v0.3.4
  fresh from npm have full access immediately; existing-host
  upgrade follows the standard daemon-restart flow. The named
  host-upgrade flow is held for separate sequencing.

### Quick Verification Commands

```bash
# Confirm CLI version after the release-manager version bump
rig --version

# Confirm daemon starts cleanly (no new migrations to apply in 0.3.4)
rig daemon start

# Confirm rig start surface is wired
rig start --help

# Confirm rig up --plan + --fresh are wired
rig up --help | grep -E "(plan|fresh)"

# Confirm rig reconcile-session is wired
rig reconcile-session --help

# Confirm rig seat clear-attention is wired
rig seat clear-attention --help

# Confirm rig launch supports single-seat + subset relaunch
rig launch --help

# Confirm five-term vocabulary on rig ps
rig ps --help | grep -i attention
```

---

## [0.3.3] - 2026-06-11

**Status**: released. npm `@openrig/cli@0.3.3` (latest); GitHub Release
`v0.3.3`; git tag `v0.3.3`.

### Summary For Installing Agents

- **Package version**: package metadata bumped at release-manager step;
  CLI reports the new version after `npm publish`.
- **Migrations**: one new migration in 0.3.3 — `042_rig_archive`
  (`ALTER TABLE rigs ADD COLUMN archived_at TEXT` + `idx_rigs_archived`;
  append-only, non-destructive, no rigs-row restructure). Existing
  databases upgrade by running `rig daemon start`.
- **Node engines**: unchanged from 0.3.2 (CLI accepts Node `>=20`).
- **Backward compatibility**: existing CLI argument shapes, daemon
  route paths, RigSpec/AgentSpec schemas, and persisted settings
  remain backward compatible. New routes are additive
  (`/api/rigs/:id/archive`, `/api/rigs/:id/unarchive`,
  `/api/rigs/:rigId/pods/:podNamespace/members`). New CLI commands
  (`rig archive`, `rig unarchive`, `rig add` / `rig add-member`) are
  additive. New `rig ps`, summary, and `rig up` flags
  (`--include-archived`, `?includeArchived=true`, `?archived=only`)
  are additive and default to existing exclude-archived behavior.

### Large Startup-File Transport (slice 16)

`TmuxAdapter.sendText` no longer caps at the OS `MAX_ARG_STRLEN`
limit:

- **Payloads over 100KB** are written to a unique temp file (Node
  `fs`, never shell-embedded), loaded into a unique tmux buffer,
  and pasted with `paste-buffer -d -r`. `-r` preserves raw LF so
  multi-line packs do not early-submit on every newline; `-d`
  drops the buffer on successful paste. The single trailing C-m
  stays the caller's separate `sendKeys(["C-m"])`.
- **Payloads under 100KB** keep the exact inline
  `tmux send-keys -t <t> -l <text>` command (behavior-preserving).
- **Cleanup**: temp file unlinked in `finally`; explicit
  `delete-buffer` on paste-error path; unique temp + buffer names
  per call so parallel `rig up` seats do not collide.
- **Backward-compatible constructor**: optional second arg supplies
  the file/buffer ops (default wires Node `fs` + `os.tmpdir`);
  `new TmuxAdapter(exec)` is unchanged.

### `send_text` Inline Dash Sentinel (slice 17)

Inline `tmux send-keys -t <t> -l <text>` now carries a `--`
end-of-options sentinel:

- Any small `send_text` startup payload whose content begins with
  `-` (notably `---` YAML frontmatter — the norm for per-seat
  packs) is no longer parsed by tmux as flags.
- Inert for non-dash content.
- The slice-16 large/buffer path is already immune (content
  travels via a file, never argv) and is untouched.

### cmux 0.64.x Compatibility (slice 18)

`surface.list` normalizer resolves the surface handle across cmux
0.64.x AND 0.63.x:

- cmux 0.64.x renamed the surface identifier: `list-panels --json`
  rows carry `ref` with no `id` (0.63.x carried `id`). Result:
  `surfaceId` came back undefined and cmux-transport never mapped
  `surface.sendText` -> `cmux send`, throwing
  "Unknown cmux method: surface.sendText" (HTTP 500
  `build_workspace_failed`).
- New `normalizeSurfaceRow` resolves the handle from
  `ref ?? surface_ref ?? surface_id ?? id`, normalizing every
  row regardless of array key (`panels` / `pane_surfaces` /
  `surfaces`).
- One resolution order serves both versions — no
  version-negotiation shim. Mirrors the existing
  `normalizeWorkspaceRow` and create/split handle patterns.

### `rig archive` Affordance (slice 19)

New top-level commands and a non-destructive archive lifecycle:

```
rig archive <rigId> [--force] [--json]
rig unarchive <rigId> [--json]
```

- **Non-destructive**: rig row preserved; `archived_at` set;
  `rig.archived` event fires. `unarchive` clears `archived_at`
  and fires `rig.unarchived`.
- **Default reads exclude archived**: `rig ps`,
  `/api/rigs/summary`, `/api/rigs`, `/api/ps`. Opt-in via
  `rig ps --include-archived` / `?includeArchived=true` /
  `?archived=only`. `rig ps` marks archived rows with `*` and
  renders a legend; the flag propagates through cross-host argv.
- **`rig up` archived-name refusal (AC-7)**: a name matching ONLY
  an archived rig is refused with a 3-part error pointing at
  `rig unarchive`; `--json` emits `rig_archived`. Never silently
  restores.
- **`--force` on archive**: required when a rig is running or
  degraded; surfaces a 3-part fact / consequence / action error
  without it (AC-6).
- **UI**: lazy collapsible "Archive" section under the localhost
  host node, fed by `useArchivedRigs` (separate query against
  `/api/rigs/summary?archived=only`), not by client-side
  filtering. `rig.archived` / `rig.unarchived` events drive
  global query invalidation (`["rigs","summary"]` +
  `["rigs","summary","archived"]` + `["ps"]` + `["nodes", rigId]`
  when present) so a CLI archive reactively refreshes other
  mounted UIs.
- **Migration `042_rig_archive`**: `ALTER TABLE rigs ADD COLUMN
  archived_at TEXT` + `idx_rigs_archived`. Append-only; mirrors
  the `023_stream_items` precedent.

### `rig add` / `rig add-member` (slice 24)

New top-level command for the `add_member` converge op:

```
rig add <rigId> <podNamespace> <member-fragment-path> \
    [--json] [--rig-root <root>]
```

- **Member fragment**: YAML or JSON; tolerates a bare member or a
  `{ member }` wrapper; uses the spec snake_case field names
  (`id`, `runtime`, `agent_ref`, `profile`, `cwd`, ...).
- **Daemon route**:
  `POST /api/rigs/:rigId/pods/:podNamespace/members`. Outcome ->
  HTTP: `rig_not_found` / `pod_not_found` -> 404,
  `member_conflict` -> 409, `validation_failed` /
  `preflight_failed` -> 400, success -> 201. Per-node launch
  status (`launched` / `failed` / `attention_required`) rides in
  the 201 body.
- **MCP tool**: `rig_add` ships in lockstep.
- **Honest edge validation**: non-array `edges` is REJECTED
  (CLI prints error + exits 1; route returns 400
  `validation_failed`; domain returns `validation_failed` as
  defense in depth). Edge `kind` is validated against the
  canonical `VALID_EDGE_KINDS` set exported from
  `rigspec-schema.ts` and reused (not duplicated). Edges still
  carry NO runtime behavior (the edge-runtime fence holds).
- **Built on the topology-converge spine**: `Op` union + differ +
  `convergeOp` scaffold (AC-6); `rig add` is imperative CLI
  sugar over the converge interface, not a bypass.

### `rig down` Accepts Name-or-Id (slice 22)

`rig down <name>` now works:

- `/api/rigs/summary?includeArchived=true` is fetched; id-match
  across ALL rigs (archived ids still reach teardown);
  name-match ACTIVE rigs only.
- Same-name active+archived pair resolves the ACTIVE rig (not
  ambiguous).
- Archived-only name does not resolve by name (use the id, or
  `rig unarchive` first).
- The packaged `openrig-user` skill is corrected across specs
  source + assets/plugins copy + `_canonical` mirror; the
  `down.ts` resolver comment is corrected. The historical v0.3.1
  and v0.3.2 CHANGELOG entries and release notes are left intact
  (the bug genuinely existed at those releases).

### Honest Codex Restore Gate (slice 21 FR-2)

`verifyResumeLaunch` no longer returns `ok:true` unless the
native-resume-probe proves the seat actually resumed:

- **Unresolved operator-action gates** (update that cannot
  auto-dismiss, trust, model-selection) and a bounded poll that
  never reaches `resumed` return `ok:false` with
  `recovery: attention_required` plus last-12-line pane evidence.
- **Routes into existing projection**: `HarnessLaunchResult` ->
  startup-orchestrator `startupStatus: attention_required` ->
  `ps` / `status` projection. Same path the Codex auth-refusal
  case already shipped; no new state machinery.
- **Auto-dismiss preserved**: a skippable update gate still
  auto-dismisses and continues to success; only UNRESOLVED gates
  fail loudly. The readiness loop (`checkReady`) stays the
  SECOND check that upgrades the seat to `ready` once it
  genuinely reaches the TUI.
- **Carry-forward**: FR-1 (native Codex session-id hook) scope-
  tipped to 0.4.0 after build-time forensic; FR-2 ships alone in
  0.3.3.

### `rig send --verify` Honest Delivery Outcomes (slice 99.0.6.3)

The three outcomes are now named in the response:

- **`delivered`**: `ok:true` + post-capture re-confirmed the
  snippet (the prior `Verified: yes`).
- **`rendered-unconfirmed`**: text + Enter both succeeded but
  the capture could not re-confirm (redraw race, or the capture
  threw). LANDED, NOT failure. Exit stays clean.
- **`failed`**: the transport itself failed (`send_failed` /
  `submit_failed` carry `outcome: "failed"`; HTTP mapping
  unchanged).

The legacy `Verified: yes/no` line is preserved verbatim
(parsers); a new `Delivery:` line carries the named outcome plus,
for `rendered-unconfirmed`, a `rig capture <session>`
confirmation pointer. `--json` carries `outcome` through.
Mid-work / wait-for-idle REFUSALS deliberately carry no outcome
(nothing was sent).

### `rig whoami` Peers Contract (slice 99.0.6.1)

`peers[]` is this rig's roster EXCLUDING self. It is NOT a
directionally-edged subset, and it is NOT host inventory.

- **`WhoamiResult.peersNote`** (required string, additive)
  carries the contract in-band, naming the three pointers:
  `peers[]` (roster), `edges{}` (directional graph),
  `rig ps --nodes` (inventory including self + live state).
- **CLI Peers header**: keeps the literal `Peers:` prefix
  verbatim (shipped parsers grep on it), then adds the
  in-band clarifier.
- **No new field**: `peers[]` name and shape are unchanged; no
  `roster` / `podRoster` field is added (peers[] already IS the
  roster).

### Workflow Instantiate By Name (slice 04.1)

`rig workflow instantiate <built-in-name>` (e.g. `conveyor`,
`basic-loop`) now resolves end-to-end:

- `WorkflowRuntime.instantiate` resolves the identifier against
  the seeded spec cache BY NAME first via the new
  `WorkflowSpecCache.resolveSourcePathByName`, falling back to
  literal-sourcePath only when no named spec matches.
- The cache returns the STORED path verbatim — no source-tree
  re-derivation — so the `dist/builtins` production layout
  stays safe.
- Diagnostic rows are excluded via `version != ''` (valid specs
  always carry a version) so resolution needs no dependency on
  the slice-11 status column / migration.

### Guided Golden Path State Clarity (slice 04.2)

The new-operator golden path now points at the correct discovery
verb:

- `rig workflow specs` lists built-in / seeded workflow specs
  (`(built-in)` tagged). USE THIS to discover names before
  `rig workflow instantiate <name>`.
- `rig workflow list` lists workflow INSTANCES; empty for a
  fresh operator.

Corrected in `docs/reference/getting-started.md` and in the
CLI's `setup` golden-path text (`goldenPathNextSteps()` step 4).

### For-You Manage-By-Exception (slice 20)

Feed-interaction UX on existing signals only (the 0.4.0
attention-detection layer is untouched):

- **Drill-to-terminal**: new `FeedCardTerminalDrill` in the card
  footer opens the resolved source/author session's terminal
  PREVIEW via `GET /api/sessions/:sessionName/preview`,
  reusing `TerminalPreviewPopover` over the same
  externally-owned-trigger event contract `TopologyTerminalView`
  uses. Session-NAME keyed ONLY. Honest framing — "terminal
  preview" / "captured snapshot, not live"; disabled with an
  honest title when no session resolves.
- **Decision-band sort**: `feed-classifier` exports
  `sortFeedByDecisionBand` — a stable two-band partition
  (action-required + approval above progress / observation /
  shipped) using the existing newest-first comparator within
  each band. Applied at the single `Feed.tsx` merge-consumption
  seam. Not a ranking engine.
- **One-click approve (approve-only)**: `VerbActions` gains an
  additive `oneClickVerbs` prop. APPROVE submits directly on
  click; deny/route stay select+confirm. Defense in depth:
  prop type narrowed to
  `Array<Extract<MissionControlVerb, "approve">>` so misuse is a
  compile error, and a runtime `ONE_CLICK_SAFE_VERBS = {"approve"}`
  allowlist rejects cast-forced `"deny"` / `"route"`. Reuses the
  same `performSubmit` path (identical optimistic receipt and
  held-error behavior).

### CLI Release-Surface Parser (slice 13.1)

Deterministic TypeScript Compiler API extractor that walks
Commander registrations in `packages/cli/src/commands/*.ts` at
two git refs and emits a structured release-surface-diff:

- Resolves both Commander idioms (chained inline subcommands
  and factory indirection through `addCommand(buildChildCommand())`).
- Emits the REGISTRATION name (`rig-policy.ts` surfaces as
  `policy`); option name-tokens taken from `.option()` arg[0]
  only so template-literal descriptions never drop an option.
- Reads batched via one `git cat-file --batch` per ref (fast,
  offline, deterministic).
- 3-part honest failure shape; never a silent empty diff.
- NOT registered as a `rig` verb at 0.3.3 — the module is
  product code with hermetic test fixtures (including a
  v0.3.1..v0.3.2 worked example checked in at
  `src/release-surface/release-surface-diff.v0.3.1-v0.3.2.yaml`).

### Skill <-> CLI-Surface Binding Index (slice 13.2)

Deterministic offline lookup that joins a release surface-diff
to "which skills are affected by this release":

- Composes with the slice 13.1 parser; invocation-agnostic.
- Implements the ratified join grammar: component-wise prefix
  match in either direction (so `up` does not match `update`);
  conservative over-include bias for the no-false-negative floor.
- Drops `--version` from the binding index (the canonical grammar
  is command paths only, not global flags); the skill body still
  documents `rig --version` as prose.
- Ships with the v0.3.2-affected-skills regression fixture
  derived from the corpus.

### Known Limitations / 0.3.4+ Deferrals

- **Slice-21 FR-1 (native Codex session-id hook)**: scope-tipped
  to 0.4.0 after build-time forensic.
- **Slice-13 component 3 (auto-rollout dispatcher)**: skill-layer
  landing for this release; product-code dispatcher / invocation
  is intentionally out of the shipped runtime bundle. 13.1
  parser + 13.2 binding index ARE shipped product code.
- **Slice-05 sub-scopes carried forward**: agent / port /
  managed-app collision detection (Item 4.3); broader install-
  into-existing-rig pathway acceptance (Item 4.4);
  `--target-name` CLI flag for install-time rig-name overrides.
- **Slice-21 FR-4(d) accepted-queue-state schema**: deferred from
  0.3.2; carried forward.
- **Onboarding journey + battle-hardening**: slices 04
  (new-user-journey), 08 (hooks-elite), 10 (rig-self), 11
  (personal-rig) carried forward to a later release.
- **Workspace symlink alignment**: daemon-side workspace-resolver
  alignment with operator symlinked workspace roots remains a
  follow-up; non-blocking for 0.3.3.
- **Slice-13 permission-block-routing-architecture remains held**:
  big-green-light gated by operator review; `rigx-experimental`
  only; not split-deferred (stays held).
- **`rig view list/show --json` flag inconsistency** — wrapper-
  layer routing path remains; the daemon's `view show <name>`
  route returns JSON correctly when invoked directly.
  Workaround: human-readable output for now.

### Quick Verification Commands

```bash
# Confirm CLI version after the release-manager version bump
rig --version

# Confirm daemon starts and migration 042 applies
rig daemon start

# Confirm rig archive surface is wired
rig archive --help
rig unarchive --help

# Confirm rig add surface is wired
rig add --help

# Confirm rig down accepts name-or-id
rig down --help

# Confirm rig workflow specs lists built-ins
rig workflow specs

# Confirm rig send --verify carries the delivery outcome
rig send --help | grep -i verify

# Confirm rig whoami peers contract is stated in-band
rig whoami --json | jq '.peersNote'
```

---

## [0.3.2] - 2026-06-02

**Status**: released. npm `@openrig/cli@0.3.2` (latest); GitHub Release
`v0.3.2`; git tag `v0.3.2`.

### Summary For Installing Agents

- **Package version**: package metadata bumped at release-manager step; CLI
  reports the new version after `npm publish`.
- **Migrations**: one new migration in 0.3.2 — `041_rig_policy`
  (`CREATE TABLE` for the operator-context-mode bindings store; no impact
  on existing data; binding rows are operator-authored at runtime).
  Existing databases upgrade by running `rig daemon start`.
- **Node engines**: unchanged from 0.3.1 (CLI accepts Node `>=20`).
- **Backward compatibility**: existing CLI argument shapes, daemon route
  paths, RigSpec/AgentSpec schemas, and persisted settings remain backward
  compatible. New routes are additive. New CLI commands (`rig policy`,
  `rig scope`, `rig workspace doctor`) are additive. New `rig queue create`
  flags (`--body-file`, `--mission`, `--slice`) are additive.

### Rigbundles First-Class

`rig bundle` ships cross-primitive bundling end-to-end:

- **Five content kinds routed**: skills + plugins (hybrid) +
  workflow_specs + context_packs + agent_images. Each kind lands in
  its canonical library under `$OPENRIG_HOME`; consumer-scan
  visibility preserved.
- **`bundle.yaml` author manifests** auto-detected when present.
  Vendoring uses both-sides path containment + symlink-escape
  protection + integrity hashing in the manifest.
- **`rig bundle create` new flags**: `--notes <text>`,
  `--min-daemon-version <ver>`, `--min-cli-version <ver>` — operator
  notes captured in bundle provenance metadata; min-version gates
  power the install-time compatibility check.
- **`rig bundle install` new flags**: `--skip-version-check` (operator-
  explicit override of the install-time compatibility check),
  `--force` (operator-explicit override of the install-time conflict
  check). NOT recommended for routine use; provided for known-good
  operator scenarios.
- **`rig bundle history`** — new subcommand reading
  `~/.openrig/bundle-audit.jsonl` with optional `--rig` /
  `--since` filters.
- **Install timeout bumped** — the prior 5-second cap was too short
  for tmux-session-bootstrapping installs.

### Workspace + Workflow GA

Operator-facing surface hardened:

- **`rig workspace validate --max-files`** — strict-int regex enforced;
  out-of-range values produce a 3-part error before `client.post`.
- **`rig workflow project --exit`** — enum guard against
  `handoff | waiting | done | failed`.
- **14 new discriminator tests** on validator paths.

### `rig up <starter>` Paper-Cut Fix-Round

Four bounded fixes unblocking the homepage quick-start on fresh
0.3.1→0.3.2 installs:

- **HTTP 4xx surface for pre-launch failures**: `cycle_error`,
  `preflight_failed`, `validation_failed`, `service_boot_failed` —
  replaces bare 500.
- **No orphan rig record on pre-launch failure**: instantiator
  re-ordered + rollback path + compose teardown order tightened.
- **Path-form `rig up <install-internal-spec>` defaults cwd**: closes
  the divergence between path-form and bare-form invocation; library
  specs now match path-form behavior.
- **`walkYamlFiles` skip standard noise dirs**: `.worktrees`,
  `node_modules`, `.git`, `dist`, `.turbo`, `.next`. Plus stale
  `workflow_specs` rows prune at startup with an install-root
  preservation guard (shipped built-in specs survive the prune).

### Coordination + First-User Setup Fix-Round (slice 21)

Five bounded follow-rounds:

- **FR-1 — Coordination-model boot instinct**: `rig send` vs
  `rig queue` vs `rig queue handoff` + §1b doctrine surfaced in
  `core/openrig-user/SKILL.md`.
- **FR-2 — First-user workspace + workflow setup teaching**: skill
  + docs content for the path from fresh install to first
  workflow_spec authoring.
- **FR-3 — MISSION_NOTES durable-pattern hardening**: convention
  codemap + auto-scaffold via `rig scope mission create` (uses
  `conventions/mission-notes/TEMPLATE.md`); `--no-mission-notes`
  opts out.
- **FR-4 — Queue ergonomics**:
  - `rig queue create --body-file <path>` (use `-` for stdin) kills
    the backtick-shell-corruption class for multiline bodies.
    Mutually exclusive with `--body`.
  - First-class `--mission <id>` / `--slice <id>` flags translate
    to `mission:<id>` / `slice:<id>` tags (compose with `--tags`).
  - `lastNudgeResult` wording fix; closure-vs-acceptance docs.
- **FR-5 — `rig workspace doctor`**: 7-check workspace-readiness
  diagnostic (workspace root, missions folder, file allowlist,
  daemon alignment, daemon reload, optional slice docs,
  MISSION_NOTES presence). Default exit-code: non-zero only on
  `fail`; `--strict` makes warn-or-fail non-zero. CLI overlays
  `OPENRIG_FILES_ALLOWLIST` from operator's shell env.

### Daemon Test Substrate-Path Scrub (slice 14)

Internal-team substrate path shape scrubbed from 4 daemon source
sites + 10 test files. Hook-constants de-duplicated. Privacy class
closed for tracked source + test surface.

### ConceptCard Data Source (slice 17)

`ConceptCard` wired to shaped backlog candidates; storytelling-adapter
completion deferred from 0.3.1 is now complete.

### For-You Priority Windowing (slice 20)

Server-side attention query (Option 3): SQL predicate pushdown +
exact-match attention regex + dismissal as string-keyed for
queue-derived cards.

### Operator Context-Mode Bindings (slice 09)

New `rig policy` command surface paired with daemon-side typed-primitive
store (migration `041_rig_policy`):

- **Six modes**: `sleep | desk | mobile | away | focus | debug`.
- **Four scopes**: `global_host | rig | workstream | qitem`.
- **Restate-and-confirm posture (HG-4)**: `set` is restate-only
  until `--confirm` is passed; scripts cannot silently apply a
  binding.
- **`--qualifier` strict reject for `global_host` (HG-7 guard
  finding)**: operators who type `--scope global_host --qualifier
  <id>` get an error and the daemon is never contacted.
- **Operator-edit verbs require bearer token**: `set --confirm`
  and `unset` require `--bearer <token>` (or
  `OPENRIG_AUTH_BEARER_TOKEN` env).
- **6 subcommands**: `set`, `show`, `effective`, `cite`, `unset`,
  `defaults`.

### Scope Tree Primitive (slice 12)

New `rig scope` command for operating the substrate scope tree
(missions, slices, sub-slices) per
`conventions/scope-and-versioning`:

- **Mission tier**: `ls`, `show`, `create` (auto-mints stable
  dot-IDs into mission frontmatter; auto-scaffolds MISSION_NOTES
  by default; `--template` auto-selects `release` when name matches
  `release-X.Y.Z`).
- **Slice tier**: `ls`, `show`, `create`, `ship`, `close`, `move`.
- **Templates ship under `dist/lib/scope-templates/`**: `release-
  feature`, `placeholder`, `mission-notes`, `bug-fix`,
  `research`, `backlog-deprecation`, `backlog-tech-debt`,
  `mission-placeholder`, `mission-release`.
- **Top-level option `--workspace <path>`** overrides workspace
  root (otherwise inferred from cwd or `$OPENRIG_WORK_ROOT`).

### Known Limitations / 0.3.3 Deferrals

- **Slice-05 Item-3 sub-scopes deferred to 0.3.3**: agent/port/managed-app
  collision detection (Item 4.3); broader install-into-existing-rig
  pathway acceptance (Item 4.4); the `--target-name` CLI flag.
  Design-contingent on the CLI surface decision.
- **Slice-21 FR-4(d) accepted-queue-state schema deferred to 0.3.3**:
  the new `accepted` queue state is a schema model change; carried
  forward per the release-triage philosophy.
- **Onboarding journey + battle-hardening deferred to 0.3.3**: slices
  04 (new-user-journey), 08 (hooks-elite), 10 (rig-self), 11
  (personal-rig) physically moved to the `release-0.3.3` mission tree.
- **Workspace symlink alignment**: daemon-side workspace-resolver
  alignment with operator symlinked workspace roots is a follow-up
  from slice-21 FR-5 QA; non-blocking for 0.3.2.
- **Slice-13 permission-block-routing-architecture remains held**:
  big-green-light gated by operator review; `rigx-experimental` only;
  not split-deferred to 0.3.3 (stays held).
- **`rig down <name>` still returns HTTP 404** at v0.3.2; use
  `rig down <rigId> --delete` instead.
- **`rig view list/show --json` flag inconsistency** — wrapper-layer
  routing path remains; daemon's `view show <name>` route returns
  JSON correctly when invoked directly. Workaround: human-readable
  output for now.

---

## [0.3.1] - 2026-05-15

**Status**: released. npm `@openrig/cli@0.3.1` (latest); GitHub Release
`v0.3.1`; git tag `v0.3.1`.

### Summary For Installing Agents

- **Package version**: package metadata bumped at release-manager step; CLI
  reports the new version after `npm publish`.
- **Migrations**: no schema-breaking migrations in 0.3.1. Existing databases
  upgrade by running `rig daemon start`.
- **Node engines**: unchanged from 0.3.0 (CLI accepts Node `>=20`).
- **Backward compatibility**: existing CLI argument shapes, daemon route
  paths, RigSpec/AgentSpec schemas, and persisted settings remain backward
  compatible. New routes are additive. New ConfigStore keys are opt-in
  default-off.

### Claude Auto-Compaction Policy

The headline 0.3.1 feature: operator-configurable Claude session
auto-compaction with safe defaults.

- **Opt-in default-off**: with no policy configured, no behavior change. The
  daemon never sends an auto-`/compact` until the operator explicitly enables
  the policy.
- **7 new ConfigStore keys** in the `policies.claude_compaction.*` namespace
  (lockstep across CLI VALID_KEYS + daemon SETTINGS_VALID_KEYS): `enabled`,
  `threshold_percent` (strict integer 1-100), `compact_instruction` (default
  empty; appended to `/compact` slash-command args when set),
  `message_inline`, `message_file_path`, `pre_compact_instruction`,
  `post_restore_audit_instruction`. Strict validation across all source
  layers (`set/POST/env/file`) — invalid env values fall back to defaults
  with a warning to stderr rather than silently coercing.
- **5 operator-editable prompt surfaces** rendered in the
  Settings → Policies UI form: pre-compaction prep, compact instruction,
  post-compaction restore (inline), restore file path, post-restore audit.
  Daemon-owned wrappers (usage/threshold framing, trust-channel preservation,
  marker paths, read-depth enforcement, turn-boundary handshake, dedup +
  cooldown) are non-editable.
- **6-stage daemon-to-LLM lifecycle**:
  1. Pre-compact prep prompt — full-context Claude writes a mental-model
     restore map (annotated ASCII file/folder tree) before compaction
     ("save game before quit").
  2. `/compact` with operator instructions + trust-channel preservation
     embedded in args.
  3. Post-compact turn-boundary handshake — non-restorative acknowledgment
     creates an assistant-turn boundary so the subsequent restore prompt
     lands in the correct trust context.
  4. Restore prompt — explicit user-request shape; defense-in-depth
     fallback chain (marker → JSONL transcript path → session-id → generic).
  5. Compliance prompt — forces FULL/PARTIAL/NOT_READ read-depth audit
     table; counters Claude's deferred-execution + token-conservation
     instincts.
  6. Cooldown (10-minute default) — prevents re-fire while restore work
     is still consuming context.
- **PreCompact hook + SessionStart/UserPromptSubmit bridge**: the openrig-core
  plugin ships a marker-bridge that picks up pending-restore markers
  post-compaction and injects restore directives once. Templates live in
  the `claude-compaction-restore` skill and ship with the plugin.
- **Safety hardening**: SessionTransport classifies typed prompt drafts as
  attention state — auto-`/compact` retries later instead of overwriting
  human input. Send-failure does not advance dedup state (transient retry).
  Re-arm requires threshold-crossing (session must drop below threshold
  before next auto-compact).

### Library Explorer Finishing

The Library destination (skills + plugins + specs) became a fully
operator-facing surface:

- **No duplicate top-level entries**: `> SKILLS` and `> PLUGINS` rows
  removed from the top of `SpecsTreeView`. Bottom-row clicks now do
  dual-action (navigate to the matching index page + expand the tree).
- **Reorder**: Plugins above Skills.
- **OpenRig-managed skills discovery**: 32 shared skills now visible in
  the tree + on `/specs/skills` index. Previously the workspace-relative
  path lookup returned empty in production VM environments.
- **Daemon-owned library discovery API** (new):
  - `GET /api/skills/library` → consolidated `LibrarySkillPublic[]`
    (workspace + openrig-managed sources; absolute paths not leaked).
  - `GET /api/skills/:id/files/list?path=<rel>` + `/api/skills/:id/files/read?path=<rel>` —
    skill folder browse + content read.
  - `GET /api/plugins/:id/files/list?path=<rel>` + `/api/plugins/:id/files/read?path=<rel>` —
    plugin folder browse + content read.
  - `PluginEntry.skillCount` field added to plugin discovery
    serialization.
- **Real file-browser docs-browser on plugin and skill detail pages**:
  detail pages mount a `DirectoryTree` + `FileContentPanel` against the
  real plugin/skill folder. Markdown auto-renders; non-markdown files
  (e.g. `.ts`, `.json`) render as text. Folder navigation works (entering
  subfolders + listing files).
- **Rolled-up index pages**: `/specs/skills` lists all skills as flat rows
  with source label + file count + entry link. `/specs/plugins` lists all
  plugins as rows with version + runtimes + skill-count + entry link.

### Plugin Primitive v0

- **Plugin discovery**: vendored plugins under `$OPENRIG_HOME/plugins/`
  (default `~/.openrig/plugins/`) are discovered, validated, and
  surfaced through `rig plugin list` + `/api/plugins`.
- **Plugin install (v0)**: explicit operator copy or symlink to
  `$OPENRIG_HOME/plugins/<plugin-id>/`. A `rig plugin install
  <substrate-path>` verb is deferred to 0.3.2; see `OPENRIG-INSTALL.md`
  inside each plugin's source for the documented copy/symlink workflow.
- **CLI**: `rig plugin list` / `show` / `used-by` / `validate` subcommands
  available. No `install` subcommand at v0.
- **Plugins shipped as substrate references** (for plugin authors to
  copy-install): `gstack` (45 skills), `obra-superpowers` (14 skills).
  `openrig-core` ships bundled with the daemon (11 skills).

### Settings Destination Explorer

Settings became a 4-item Explorer destination matching Topology /
Project / Library / For-You pattern:

- `/settings` (general config keys form), `/settings/policies`,
  `/settings/log`, `/settings/status`.
- Old top-row tab nav removed.
- Shared `SettingsPageShell` chrome across all 4 sub-routes.
- Policies page is the home for the Claude auto-compaction policy form
  (see above).

### CMUX Launcher

- **Launch in CMUX button** on the rig-scope topology tab-bar trailing
  slot. Opens a cmux workspace for the rig with appropriate title +
  cwd parameters. Powered by new daemon route + cmux adapter
  extensions.

### Node-Page Overview + Details

- **Seat overview table** consolidated as 7-column horizontal layout with
  vertical grid lines (Claude/Codex agent + status + context + tokens +
  uptime + cwd + current-work).
- **Tab consolidation** + activity alignment on the node-detail surface.
- **Alert-only notification banner** (renders only on real-alert states:
  `failed`, `attention_required`, or `latestError !== null`); generic
  `recoveryGuidance` no longer triggers a banner on every seat.
- **cwd / current-work separation**: factored into a `SeatOverviewSecondary`
  primitive below the column table.

### Mobile Drawer Behavior

The Explorer drawer at 375px viewports now layers above the mobile rail
tray for Settings / Project / Library / For-You destinations
(previously hidden behind rail-tray; visible click path didn't register
on Explorer items). Topology mobile drawer is intentionally hidden in
0.3.1 (clicking the hamburger triggered a pre-existing
TopologyTableView renderer cascade); the topology mobile drawer is
scheduled for full restoration in 0.3.2 via a dedicated
TopologyTableView render-path slice.

### Dashboard And For You Visual Refresh

The Dashboard (`/`) and For You (`/for-you`) destinations got a coordinated
visual refresh to a "vellum" surface language — translucent stone-tinted
cards over a paper-grid background, ambient multi-stop shadow, mono+dot
kind indicators, and L-shaped corner-bracket registration marks. The
chrome vocabulary is consistent across destination cards (Dashboard) and
both feed-card systems (For You).

- **Dashboard** — full rewrite of `/` into a thin composition over new
  `dashboard/vellum/` primitives (`BackVellumSheet`, `MidLayerContent`,
  `TopLayerContent`, `DestinationsLayer`, `VellumDestinationCard`,
  `CornerBracket`, `graphics.tsx`, `marks.tsx`). Hero typography ("WELCOME
  BACK") at display-lg + headline-bold; tactical instrument-panel stats
  line with tabular numerals and a success-token active count. Six
  destination cards (Topology / Project / For You / Library / Search /
  Settings) share the same numeral-layout treatment. Real-data hooks
  thread through (`useRigSummary`, `usePsEntries`, `useSpecLibrary`,
  `window.location.hostname`).
- **For You** — both card systems unified to the same vellum recipe:
  - Storytelling band: `CardShell` rewritten to bg-stone-100/45 +
    backdrop-blur-[10px] + ambient shadow + corner brackets; design-token
    leading dots replace prior bg-emerald-50 / bg-amber-50 / etc.
    off-brand utilities. Title at 16px headline-bold; body at 12px.
  - Queue-item `FeedCard.tsx`: same outer chrome; `KIND_DOT` + `TONE_DOT`
    design-token maps; vellum bordered-no-fill action buttons
    (Approve/Deny/Route/Hold/Drop/Annotate/Handoff) with hover-invert and
    44px touch targets; `TONE_RECEIPT` strip is a subtle bg-stone-50/40
    with a leading colored dot.
- **Single source of truth** — `/dashboard` and `/lab/vellum-lab` both
  import from `packages/ui/src/components/dashboard/vellum/index.js`.
  Future visual changes hit one location.
- **Lab routes** — `/lab/card-previews`, `/lab/vellum-lab`,
  `/lab/vellum-bg/{a-large,b-small,c-allover}` are checked-in experiment
  surfaces for designer iteration. Reachable in production by direct URL;
  not linked from main nav. Useful when iterating on the visual system.

### For You Storytelling Adapter

The storytelling band (top of `/for-you`) now wires four card kinds to
real data:

- **Progress** — from `useMissionDiscovery` (first 2 active missions)
- **Shipped** — from `useSlices` (status = shipped/complete/done; capped at 3)
- **Incident** — from `useSlices` (status = blocked/failed/danger or fallback "info"; capped at 3)
- **Approval** — from `useActivityFeed` + `classifyFeed` (kind === "approval";
  capped at 2; qitemId extracted from event payload with snake_case alt
  and `FeedCard.id` fallback). Surfaces real queue items waiting on
  approval in a high-visibility band.

`ConceptCard` component is preserved in source but not emitted by the
production adapter — a deliberate data-source decision is scheduled for
0.3.2.

### Action Outcome And Inline Error Surface

Queue-item action buttons (`VerbActions` — Approve/Deny/Route/Hold/Drop/
Annotate/Handoff) now render outcomes immediately and surface failures
without silently reverting:

- **Optimistic outcome** — on mutation success, the
  `ActionOutcomePanel` ("Approved by X" / "Routed by X to Y") renders
  immediately. Audit-log roundtrip reconciles in background. Operator
  no longer waits for a query refetch to see what happened.
- **Inline error surface** — on mutation error, a tertiary-bordered
  error block renders below the verb buttons with the daemon's error
  message; verb-selection state is preserved so the operator can
  correct and retry. Replaces the prior silent-revert UX where errors
  were never displayed.
- **React-query callback discipline** — `submit()` split into separate
  `onSuccess` (optimistic outcome + reset selection) and `onError`
  (set error message; do NOT reset). Regression test guards the
  silent-revert class explicitly.

### Vendored Skill Provenance

Vendored skills shipped in `packages/daemon/specs/agents/shared/skills/`
now declare their upstream lineage via `metadata.openrig` frontmatter
and (when modifications exist) a companion `OPENRIG.md` sidecar:

- **vendoring_pattern**: `vendored-as-is` | `modify-the-file` |
  `add-supplementary-files`
- **vendored_from**: upstream source identifier
- **last_upstream_check**: most recent diff date
- **divergence_notes**: human-readable summary of OpenRig-specific changes

Applied to all 10 process-skill surfaces (agent-browser, executing-plans,
brainstorming, systematic-debugging, test-driven-development,
using-superpowers, verification-before-completion, writing-plans,
frontend-design, dogfood). `OPENRIG.md` sidecars added where the file
has been modified or supplemented (agent-browser + executing-plans +
brainstorming + using-superpowers + writing-plans). Convention is
documented in the `writing-skills-for-openrig` skill.

### Plugins And Skills On The VM (Operator Note)

Operators dogfood-testing 0.3.1 should expect:

- **Stock VM install**: only `openrig-core` plugin is bundled. The
  `/specs/plugins` UI list will show one plugin until the operator
  installs additional plugins per the v0 copy workflow.
- **Skills**: 32 OpenRig-managed shared skills ship under
  `packages/daemon/specs/agents/shared/skills/` (discovered via the
  daemon skill-library API; no operator action required).
- **User-installed skills**: skills the operator installs under
  `~/.openrig/skills/` or the workspace `.openrig/skills/` directory
  surface in the same list.

### Config + Settings

Continues from 0.3.0 with the slice 08 validation pass:

- `rig config get/set/reset/list` remains the canonical CLI surface.
- Lockstep CLI `VALID_KEYS` + daemon `SETTINGS_VALID_KEYS` byte-identical
  sets (verified in slice 08).
- Help-drift CI gate from slice 08 honored across all new keys added in
  0.3.1.

### SC-29 Exceptions

The SC-29 exception process tracks explicit scope expansions to release
contracts. Exceptions declared in 0.3.1:

- **#10 (slice 24)**: cmux launcher — `POST /api/rigs/:rigId/cmux/launch`
  + CmuxLayoutService + 4 CmuxAdapter RPC methods.
- **#10 (slice 27, numbering collision)**: Claude auto-compaction policy
  — 7 `policies.claude_compaction.*` ConfigStore keys. (Numbering
  collision with #10 above is a process-only inconsistency; both code
  scopes are correctly merged. Canonical `SC29-LEDGER.md` and ledger
  hygiene scheduled for 0.3.2.)
- **#11 (slice 28)**: Library Explorer daemon API — 5 new daemon GET
  endpoints (`/api/skills/library`, `/api/skills/:id/files/list`,
  `/api/skills/:id/files/read`, `/api/plugins/:id/files/list`,
  `/api/plugins/:id/files/read`) + 2 response shape additions
  (`PluginEntry.skillCount`, `LibrarySkillPublic`).

### Known Carry-Forwards (0.3.2 Candidates)

- **`rig plugin install <substrate-path>` verb**: explicitly deferred.
  Documented copy/symlink workflow is the v0 install path.
- **Topology mobile drawer**: hidden in 0.3.1 to avoid a pre-existing
  TopologyTableView renderer cascade at 375px viewports. Full
  restoration scheduled for 0.3.2 via dedicated render-path slice.
- **Plugin source-label taxonomy**: copy-installed plugins currently
  land in the `vendored` source kind; UI label says "No user-installed
  plugins" while listing them. Taxonomy refinement scheduled for 0.3.2.
- **`SC29-LEDGER.md`**: canonical SC-29 numbering ledger document.
  Authors currently self-assign exception numbers; documented ledger
  prevents collisions like the slice 24/27 #10.
- **VM PreCompact hook installer**: the documented install path for the
  `claude-compaction-restore` skill is operator-manual at v0; an
  automated installer is a 0.3.2 candidate.
- **`docs/DESIGN.md` docs-guard violation**: pre-existing
  `npm run test:repo` failure; tracked doc outside allowed paths;
  cleanup scheduled for 0.3.2 documentation hygiene pass.
- **Environment-dependent tests**: a small number of vitest suites fail
  on developer hosts due to port-conflicts (preflight) or live host
  Claude hook state (restore-check); focused-test gates pass these
  suites; cumulative-workspace runs surface the gaps. Isolation cleanup
  scheduled for 0.3.2.
- **Cross-daemon route awareness**: the VerbActions destination dropdown
  on `/for-you` currently lists session names without checking whether
  the local daemon can reach them. Routing to a non-local destination
  surfaces as an inline error (per the new error surface above) but the
  dropdown should ideally filter to local-daemon seats. 0.3.2 candidate.
- **ConceptCard data source**: `ConceptCard` component is preserved in
  source but not wired in the production adapter. A 0.3.2 slice will
  pick a deliberate data source (likely shaped backlog candidates or
  early-stage discovery items).
- **Warm error messages on demo surfaces**: daemon error strings (e.g.,
  "queue item not found") surface verbatim through the inline error
  surface. Demo-grade polish to humanize these on user-facing surfaces
  is scheduled for 0.3.2.

### Banked Discipline Patterns

0.3.1 surfaced a number of canonical agent-software-design patterns
during the Claude compaction iteration cycle and Library Explorer
finishing work. These are banked in operator-skill documentation for
agent-prompt design + daemon-to-LLM trust establishment:

- **Channel model**: normal user message is the only authorized action
  surface; hook stdout is informational-only; `/compact` args carry
  trust contracts that the post-compact prompt invokes.
- **Turn-boundary handshake**: when a daemon-driven action request
  would land too adjacent to local-command output, insert a
  non-committing acknowledgment message first to create an
  assistant-turn boundary.
- **Save-game-before-quit pattern**: full-context agent writes
  restoration breadcrumb before forced context loss; context-loss
  agent reads it on restore.
- **Structured-output forces completeness**: ask LLMs for explicit
  FULL/PARTIAL/NOT_READ accounting when thoroughness matters; counters
  token-conservation instincts.
- **Daemon-owned shared-resource discovery**: skill/plugin discovery
  belongs at the daemon layer with HTTP endpoint surfaces; UI consumes
  via typed API. Avoids workspace-cwd-relative path-resolution
  brittleness.

### Quick Verification Commands

```bash
# Confirm CLI version after the release-manager version bump
rig --version

# Confirm daemon starts cleanly
rig daemon start

# Confirm new Claude compaction policy keys are visible
rig config list | grep policies.claude_compaction

# Confirm plugins discoverable
rig plugin list

# Confirm skills discoverable
curl -s http://localhost:7433/api/skills/library | jq 'length'
```

---

## [0.3.0] - 2026-05-10

**Status**: release candidate for public publish. This entry documents the
changes since `0.2.0`.

### Summary For Installing Agents

- **Package version**: package metadata is still `0.2.0` until the release
  manager performs the final version bump. The release contents documented here
  are the intended `0.3.0` payload.
- **Migrations**: fresh databases apply migrations through
  `039_queue_target_repo`. Existing databases migrate by running
  `rig daemon start`.
- **Node engines**: the published CLI accepts Node `>=20`. The root package and
  private daemon package remain constrained to active even-numbered Node lines.
- **Specs and primitives**: workflow specs, context packs, agent images,
  workspace scaffolds, file browsing, queue observability, context usage, and
  runtime skill discovery are all first-class product surfaces.
- **UI shell**: the operator UI has been rebuilt around the V1 shell:
  destination rail, explorer, center workspace, detail drawer, vellum surfaces,
  topology graph/table/terminal modes, and focused project observability.
- **Starter content**: `0.3.0` ships generic starter workflows and starter rigs.
  Project-specific automation recipes are intentionally not shipped in product
  source.
- **No schema-breaking release change**: existing CLI argument shapes, daemon
  route paths, RigSpec/AgentSpec schemas, and persisted settings remain
  backward compatible unless noted below.

### Quick Verification Commands

```bash
# Confirm CLI version after the release-manager version bump
rig --version

# Confirm daemon starts and migrations apply
OPENRIG_DB=/tmp/openrig-030-verify.sqlite rig daemon start

# Confirm settings are readable
rig config list --with-source

# Confirm starter specs are visible
rig specs ls --json

# Confirm runtime identity and loaded context
rig whoami --json
```

If any verification fails, see "Failure Modes And Remediation" below.

---

### V1 Shell And Operator UI

The `0.3.0` UI moves from prototype surfaces to a coherent operator shell:

- Two desktop chrome regions: destination rail and explorer.
- Center workspace for full pages.
- Default-closed detail drawer for previews and referenced content.
- Topology graph/table/terminal modes at a single topology URL.
- Settings rendered as a center workspace page, not as a sidebar panel.
- Vellum surface primitives, 1px region borders, and black-glass terminal
  preview styling.
- Shared runtime graphics marks for agent/runtime/tool identity.
- Retired legacy surfaces: old sidebar shell, legacy dashboard page, and
  rig-detail drawer patterns.

### Starter Rigs And Workflows

OpenRig now ships starter content designed to be useful on a fresh install
without exposing project-specific automation recipes.

- `product-team` is the primary human-directed starter rig.
- `conveyor` is the primary workflow-oriented starter rig.
- `conveyor` includes two generic workflow specs:
  - **Conveyor**: each stage can process queued work independently, so multiple
    packets can be in flight at once and natural queue backpressure handles slow
    stages.
  - **Basic loop**: one packet advances hop-by-hop around a small loop, useful
    when the operator wants a slower, easier-to-watch workflow.
- Generic starter workflows use the workflow runtime and queue primitives. They
  are examples and building blocks, not a hidden project workflow.
- Project-specific workflow specs can still be installed from a user workspace
  or private spec directory; they do not need to be committed to product source.

### Mission-Shaped Workspace Defaults

Fresh installs now have a coherent default workspace path and scaffold:

- `rig config init-workspace` creates the default workspace structure.
- Workspace defaults include missions, slices, specs, proof/evidence locations,
  steering files, and user-editable docs.
- Existing installs are rebased at read time so newer defaults become available
  without destructive rewrites.
- Read-only mission/slice indexing supports nested mission-shaped workspaces
  while preserving compatibility with earlier flat-root layouts.

### Project Observability

Project and queue work is now easier to inspect from the UI:

- For You cards classify queue lifecycle events, shipped work, progress,
  observations, and approvals.
- Queue cards hydrate qitem bodies and proof previews.
- Story tabs emphasize qitem body content and paginate long activity streams.
- Queue rows preview bodies and open the detail drawer with full source,
  destination, state, tags, and created-time metadata.
- Tests tabs show diagnostics and proof assets when no proof is available.
- Workspace and mission rollup pages include scoped Progress, Artifacts, Queue,
  and Topology tabs.
- Current/archive grouping separates active project work from old seed or
  completed work.

### Mission Control And Queue Actions

Mission Control remains the operator surface for queue observability and
qitem actions:

- Views include personal queue, human gate, fleet, active work, recent ships,
  recent activity, and recent observations.
- Actions include approve, deny, route, annotate, hold, drop, and handoff.
- Mission Control audit outcomes are reflected back into For You cards so
  terminal or already-actioned items show evidence instead of stale controls.
- Audit browsing and action history are read-only inspection surfaces.
- Existing daemon endpoints are reused; no extra workflow-specific endpoint is
  required for the public starter content.

### Files, Markdown, Progress, And Proofs

The file and proof surfaces were expanded:

- File browser supports allowlisted roots, safe reads, asset reads, and
  conflict-checked writes.
- Markdown rendering supports frontmatter, code blocks, tables, images, and
  raw/rendered toggles.
- Progress views render status pills, hierarchy, and next-work markers.
- Proof screenshots open in an in-page viewer.
- File drawer headers, proof rows, queue related refs, and story rows use
  shared graphics marks for faster scanning.

### Workflow Runtime And Spec Library

Workflow primitives are available as general infrastructure:

- Workflow specs are cached from markdown/YAML sources.
- Workflow instances and step trails are persisted.
- Specs library includes workflow entries and graph preview.
- Slice and project story surfaces can render spec-aware topology when a slice
  is bound to a workflow instance.
- Cycle-aware traversal prevents graph rendering from hanging on looping specs.

### Context Packs And Agent Images

OpenRig now has additional reusable primitives for context and session state:

- `context_packs` package related context files into a coherent sendable bundle.
- `agent_images` capture reusable starter state from productive sessions.
- Library review surfaces can inspect these primitives and show safe summaries.
- AgentSpec startup can reference context packs and agent images.
- Resume-token data is redacted at route boundaries.

### Topology, Activity, And Context Usage

Topology is now a working operational surface rather than a static diagram:

- Graph/table/terminal views are available at the topology route.
- Host graphs can show multiple rigs on one canvas.
- Rig groups can expand/collapse, persist that state, and auto-expand for
  current rig/pod/seat URLs.
- Agent activity, queue handoffs, token telemetry, and context usage are visible
  in topology views.
- Codex context telemetry is read from local session state and reflected in
  topology table and terminal views when available.
- Detached Codex sessions can still expose the last readable context sample;
  Claude context remains running-session based.

### Terminal Preview

Terminal preview matured across several passes:

- Preview panes use existing session capture primitives.
- Compact terminal popovers are portal-mounted, clamp to viewport edges, and
  resize/reposition on scroll or viewport changes.
- The compact view strips unnecessary chrome and uses a black-glass visual
  language.
- The proof viewer and terminal preview share consistent drawer/popover
  behavior.

### Runtime Skill Discovery

Runtime skill discovery is now part of profile resolution:

- Rig-local skill references still win first.
- Skills can be discovered from runtime-specific and shared user skill roots.
- Structurally invalid `SKILL.md` files are rejected with precise reasons.
- Profile resolution surfaces rejected-skill reasons instead of treating every
  broken skill as merely missing.
- The behavior is intentionally strict: a skill must have frontmatter, non-empty
  `name`, non-empty `description`, and non-empty body content.

### CLI And Daemon Release Hardening

Several release-blocking polish items landed in the CLI/daemon:

- Transcript capture now uses bounded `tmux capture-pane` polling instead of an
  unbounded pipe file.
- `rig send` wraps delivered messages with sender/recipient context and a reply
  hint.
- Generated setup markers use OpenRig naming.
- Original runtime environment aliases keep deprecated `RIGGED_*` fallbacks for
  compatibility; newer typed settings use `OPENRIG_*` only.
- ConfigStore and SettingsStore remain lockstep for typed settings.
- No new plugin loader ships in `0.3.0`; plugin support is planned for a later
  release.

### Removed Or Not Included

- Project-specific workflow recipes are not included in product source.
- The old `demo` rig is no longer the recommended starter; public docs point to
  `product-team` and `conveyor`.
- The legacy `mental-model-ha` skill is removed from starter guidance.
- Root runtime projections such as `CLAUDE.md` are intentionally not tracked.
- Package-local `pnpm-lock.yaml` files are intentionally not restored; this repo
  uses npm workspaces and the root `package-lock.json` for release installs.
- Internal release artifacts and local dogfood packets are not part of the
  public release notes.

---

### Failure Modes And Remediation

**`rig daemon start` fails with an ABI mismatch**

- Cause: native dependencies were compiled against a different Node version.
- Remediation: use an active even-numbered Node release, or rebuild native
  dependencies from the installed package directory.

**Files browser or Progress view appears empty on a fresh install**

- Cause: workspace scaffold has not been initialized or the configured root is
  not where the operator expects.
- Remediation: run `rig config init-workspace`, then inspect
  `rig config list --with-source`.

**Mission Control views are empty**

- Expected on a rig with no queue items.
- Remediation: create or hand off a queue item, then refresh. If still empty,
  confirm daemon status and DB path with `rig daemon status` and
  `rig config get db.path`.

**A skill reference resolves as rejected**

- Cause: the target `SKILL.md` exists but failed structural validation.
- Remediation: fix the skill frontmatter and body. It must include delimited
  YAML frontmatter with non-empty `name` and `description`, followed by non-empty
  markdown body content.

**A public starter workflow is too simple for a specialized loop**

- Expected. `0.3.0` ships reusable primitives and generic starter workflows.
  Specialized workflow specs should live in user workspace or private rig
  packages.

---

## [0.2.0] - 2026-04-22

Baseline for this changelog. Key shipped capabilities at `0.2.0`:

- Pod-aware multi-agent runtime with RigSpec, AgentSpec, pods, and seats.
- Rig-scoped environment management.
- Filesystem-backed spec library for built-in and user roots.
- Daemon-backed stream, queue, project, view, watchdog, and workflow primitives.
- Cross-runtime restore packets for Claude Code and Codex sessions.
- Communication primitives: `rig send`, `rig capture`, `rig broadcast`, durable
  rig chat, and transcript inspection.
- Identity and lifecycle commands: `rig whoami`, adoption/bind/materialize
  flows, snapshot/restore, and post-command handoff.
- Operator surfaces: `rig ps`, `rig ps --nodes`, queue inspection, and daemon
  status.
- 32 SQLite migrations.

---

*This changelog is written for agents and humans. It should describe public
release behavior without depending on local workspace paths or private project
packets.*
