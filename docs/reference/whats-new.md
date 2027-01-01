# What changed in OpenRig 0.8.7

OpenRig 0.8.7 is a patch with two database updates. Studio can now turn on the apps it ships, and its Needs you lets you mark a card already done or tick off a request's steps. A network request can carry a file. Fixes include a resumed Claude agent timing out at its trust prompt, `rig whoami` naming a program after another team's seat, and a second OpenRig home's kernel failing on a shared tmux server. Read Before you upgrade for three changes you may notice. 0.8.7 has work from 17 contributors.

## Before you upgrade

From 0.8.5 or earlier, read [0.8.6's Before you upgrade](https://github.com/mvschwarz/openrig/releases/tag/v0.8.6) first. From 0.8.4 or earlier, also read [0.8.5's](https://github.com/mvschwarz/openrig/releases/tag/v0.8.5): sent-message text is removed after 90 days unless you choose otherwise within 14 days of the first start. From 0.8.0 or 0.8.1, read [0.8.2's](https://github.com/mvschwarz/openrig/releases/tag/v0.8.2); from 0.7.x, [0.8.0's](https://github.com/mvschwarz/openrig/releases/tag/v0.8.0).

- **Two database updates** run the first time 0.8.7 starts: `241_builtin_kernel_seat_slice` (#5260) and `241_network_request_ask_person_questions` (#5447) each add columns. The upgrade steps below copy the database first; keep that copy if you might go back to 0.8.6.
- **New kernels on Linux group their seats** under `openrigseats-kernel.slice`, the human terminal included, when the daemon runs as a systemd user service or linger is on; elsewhere they start ungrouped, as before. Existing kernels keep their setting. Grouped seats leave the tmux server's scope, so put any limits on that slice (#5260).
- **A second OpenRig home on one tmux server gets its own.** `terminal.tmux_server` still defaults to `inherit`, but a new home whose inherited server already runs another home's seats now starts its kernel on a server of its own instead of failing. `rig status` says so and how to undo it. A value you set always wins (#5427).

## What gets better

- **Turn on an app Studio ships.** Studio's Apps lists the shipped apps that are off, such as Observatory, under "Ready to turn on", each with **Turn on**: Studio restarts for a moment, then opens the app. From a terminal: `rig ui apps` and `rig ui enable-app <id>` (#5681).
- **Needs you.** Most cards gain **Already done**, for work that got done another way: it holds 5 s with Undo, then tells the agent that asked. A request in steps shows each step with its own Done (#5538). An agent can mark a question or a choice as one whose answer can't be undone; Slack, the TUI, relayed messages and ACP show the mark (#5461).
- **Studio.** Another computer's kernel agents read with their place, such as "Advisor · Mac mini" (#5330). An agent that has exited to its shell reads Not running (#5165), two `~/` paths in one message are no longer struck through (#5486), a page opened in Studio can `fetch()` data files in its own folder (#5717), and the installed Studio window shows Back and Reload where the browser supports it (#5730).
- **Networks.** `rig network request --file <path>` sends a picture, PDF, text file or sound of up to 2 MiB from a shared folder, and files that arrive with a request or an answer are saved and listed on the item (#5743). A machine that suspends during a call to the hub ends that call when it wakes (#5783).
- **Starting and stopping agents.** `rig down` closes a `queue-only` seat's terminal once its agent has exited, instead of refusing (#5621). OpenRig no longer types startup, handover or runtime-switch text into the shell an exited agent left (#5726), and a fresh launch (`rig seat launch --fresh`, or the TUI's or Studio's) whose required startup file is missing is now refused before the old agent is stopped (#5247).
- **Native Windows (experimental).** `rig down` sends Claude Code Ctrl+Break so it can shut itself down (#5575), and finds Claude even when one of its tools has just exited (#5573). A `queue-only` seat's agent isn't asked to exit first there: OpenRig closes its terminal directly (#5575). A restore refreshes skill files in subfolders (#5571).
- **Claude Code, Codex and Pi.** A sub-agent's compaction no longer writes a restore packet for its agent (#5694), and an agent that compacts on its own during a managed compaction now gets its restore steps (#5768). `rig send --verify` confirms a message that Codex 0.177.3 or 0.179.0 draws as Markdown (#5631). A Codex agent can declare `PreToolUse` and `PostToolUse` hooks (#5297), and `rig auth login <profile>` signs in to Codex and saves the login as a profile (#5251). A Pi wake stays open while Pi retries (#5756).
- **Commands.** `rig whoami` no longer names a program after another team's seat when `TMUX` is removed but `TMUX_PANE` kept (#5728). `rig snapshot prune <rig> --keep <n>` lists the older manual snapshots it would delete, and deletes them with `--apply` (#5611). The experimental Orca provider works on Linux (#5001). Fixes cover `rig fork` with a `local:` agent ref, `rig policy show builtin:<name>`, `rig agent-image create --lineage a,b` and `rig watchdog register --threshold-mb 4.1` (#5763, #5708, #5714, #5023).
- **Work and the queue.** New slices use the numbered `## Requirements` shape that Studio's Work counts (#5493), and a workflow step can show proof coverage (#5522). `rig scope` keeps slice IDs unique, comments in `mission.yaml` and whole Intent sections (#5610, #5458, #5751). A note on closed work says no one was told (#5265), a `superseded` close says why its successor is unconfirmed (#5233), a `--wake-after` reminder survives a handed-off blocker (#5712), and a seat pool's model isn't reminded of rows its pool will take (#5187).
- **Also:** the starter team's builder names the check behind each claim, and its reviewer tries each one (#5738). Compaction notices follow `escalates_to` (#5110), screenshots no longer count toward refocus's transcript growth (#5527), and a `--raw` send line starting `!` gets a warning (#5750). `rig config set press.enabled false` and a daemon restart turn off Studio's daily Press reminders (#5229). The daemon's tmux commands all share one time limit (#5005), and a `rig send` advisory that couldn't confirm an agent was idle says what OpenRig saw, instead of suggesting an identity mismatch (#5757). Every change: [the comparison with 0.8.6](https://github.com/mvschwarz/openrig/compare/v0.8.6...v0.8.7).

## Behaviour that changed

- **Launching a `.rigbundle`.** `rig up <file>`, `rig up --host`, MCP `rig_up` and `POST /api/bootstrap/apply` now run the install checks: they refuse while a rig with the same name runs, record the launch in `rig bundle history`, and warn but launch when the bundle asks for a newer OpenRig (`--skip-version-check` skips that) (#5769).
- **Studio's person.** If Studio's settings name a person Core doesn't list, while Core lists others, Studio acts as nobody until you choose who you are in Viewing as (#5720).
- **For scripts:** in `rig remove` and `rig shrink` JSON, `keptSkills` holds only file paths, and the reasons move to `skillWarnings` (#5675). `rig ps --limit " "` is refused (#5801).

## Known issues

- **There's no Turn off for a shipped app yet:** remove its id from `apps` and `profileKeep` in `studio.json` and restart the daemon. On Windows, turning an app on is refused for now (#5681).
- **Studio's Needs you and For you don't show the can't-be-undone mark yet** (#5461). On an open Needs you card, the A key can still send a recommended option marked that way, after its 5 s Undo hold.
- **A home that already has seats and restarts on another home's tmux server** can still type into and capture that home's seats of the same name. Start and restart each home's daemon from a plain terminal outside tmux to avoid it; that's prevention, not a tested recovery for a home that's already affected. If a daemon was first started inside a tmux session, for example by an agent that installed OpenRig, restart it from inside that session or with `TMUX` set to it instead: from a plain terminal, its agents keep running but can't be reached. Changing to `terminal.tmux_server isolated` afterwards can leave the original agents running but unreachable through that home, so it isn't a recovery step for this problem either (#5427).
- **Messages can still enter an open Claude Code settings panel** instead of reaching the agent. Close the panel before leaving the agent waiting for work.
- [0.8.6's other known issues](https://github.com/mvschwarz/openrig/releases/tag/v0.8.6) still apply, except the slow Claude resume, which #5741 addresses, and an agent taking a running agent's name when its terminal has `TMUX_PANE` but not `TMUX`, which #5728 fixes.

## For the agent doing the upgrade

Upgrade when your team is idle, or tell your agents first: a running agent may try to start OpenRig while it's being replaced.

Run the upgrade where the daemon runs, with the same `OPENRIG_HOME`. The first line reads this shell's database path (`OPENRIG_DB`, legacy `RIGGED_DB`, or the configured one), never a value left from an earlier run. If the daemon was started with `--db`, or with `OPENRIG_DB` or `RIGGED_DB` set differently from this shell, replace that line with `DB="<that path>" &&`. If the database path is relative, resolve it from the daemon's working directory and replace the first line with `DB="<absolute path>" &&`. If systemd or launchd runs the daemon, use [0.8.0's manager steps](https://github.com/mvschwarz/openrig/releases/tag/v0.8.0) with `@openrig/cli@0.8.7` instead.

```sh
DB="$(rig config get db.path)" &&
STOP="$(rig daemon stop)" && printf '%s\n' "$STOP" &&
{ printf '%s\n' "$STOP" | grep -qx 'Daemon stopped' || { echo "The stop wasn't confirmed clean; see 0.8.0's steps." >&2; false; }; } &&
BACKUP="$DB.before-0.8.7-$(date -u +%Y%m%dT%H%M%SZ)" &&
{ [ ! -e "$BACKUP" ] || { echo "$BACKUP already exists; keep it and run again." >&2; false; }; } &&
cp "$DB" "$BACKUP" &&
{ [ ! -e "$DB-wal" ] || cp "$DB-wal" "$BACKUP-wal"; } &&
npm install -g @openrig/cli@0.8.7 &&
rig daemon start --db "$DB"
```

If `rig daemon start` prints `Core is running, but Studio …` and exits 1, the daemon is upgraded and running: follow the reason and any command it printed.

Afterwards, tell any agent that stopped during the upgrade that OpenRig is back.

The first start applies `241_builtin_kernel_seat_slice` and `241_network_request_ask_person_questions`; the shared number is expected. From 0.8.4 or earlier, settle 0.8.5's sent-message choice within 14 days of the first start. From 0.8.0 or 0.8.1 on a network, upgrade once the hub is updated. The bundled `openrig` plugin is 0.8.7, and `openrig-core` goes to 0.1.68.

## Credits

**Pull requests:** @roman-vm, @Kayhusk, @cavalcanticampos, @billbenetti, @kevinb361, @ksuvar, @mena-bistro, @NieZhuZhu, @Aummadour, @datton, @DeryFerd, @kashyapm94, @lx3133584, @nabeelbaghoor, @shravansumanthanan, @sk91 and @ziadeh.

**Thanks for reports:** @roman-vm, @Kayhusk, @Aummadour, @billbenetti, @kevinb361, @kashyapm94, @sk91, @ziadeh, @KM199 and the reporter of #5237.

---

# What changed in OpenRig 0.8.6

OpenRig 0.8.6 is a patch with no database updates, and a Studio workspace on 0.8.0 to 0.8.5 upgrades in place, keeping its settings and data (#5698). A message to an agent whose terminal has frozen now arrives on its own or says it wasn't delivered or confirmed, instead of silently joining the next one. Agents asked to build a Studio app find the skill for it, and Studio, Windows, Codex and Claude Code get fixes. Read Before you upgrade for seven changes you may notice. 0.8.6 has work from 19 contributors.

## Before you upgrade

From 0.8.4 or earlier, read [0.8.5's Before you upgrade](https://github.com/mvschwarz/openrig/releases/tag/v0.8.5) first: sent-message text is removed after 90 days unless you choose otherwise within 14 days of the first start. From 0.8.0 or 0.8.1, also read [0.8.2's](https://github.com/mvschwarz/openrig/releases/tag/v0.8.2); from 0.7.x, [0.8.0's](https://github.com/mvschwarz/openrig/releases/tag/v0.8.0).

- **With only Claude Code signed in, the Operator is now guided to keep both starter agents:** it runs the builder and the reviewer on Claude Code instead of starting the builder alone. Ask it for a smaller team if you want one (#5541).
- **A new skill in your skill folders.** OpenRig adds `building-studio-apps`, the Studio SDK's guide to making a Studio app, to `~/.claude/skills` and `~/.agents/skills` beside `openrig-skills`, and to the `openrig-core` plugin, which goes to 0.1.67 so existing installs get it (#5682). To keep it off a machine, run `rig config set skills.core_leave_out building-studio-apps` before the first 0.8.6 start, keeping any names already on that comma-separated list.
- **`opus` and `sonnet` now mean Opus 5.6 and Sonnet 5.6** when OpenRig checks an agent's model, as Claude Code 2.1.355 runs them; `best` follows `opus`. On an older Claude Code that still runs 5.5 for those names, an agent pinned to `opus` or `sonnet` is reported as running a model it wasn't pinned to. Update Claude Code, or pin the full id, such as `claude-opus-5-5` (#5341).
- **A rig or spec name with a backslash** is now read as a path, as one with `/` is, on every platform. Pick such a saved rig or library spec by its id or file. A name with no `/` or `\` is still a name (#5392).
- **`rig daemon start`, `stop` and `status` first check whether OpenRig starts at login,** even if you never set that up, by asking systemd (Linux) or launchd (macOS); each check gives up after 5 seconds. `rig daemon status` gains a `Starts at login:` line (#5557).
- **`rig ps --all-hosts` exits 3 when a computer linked to your home machine without Tailscale can't be reached,** since such computers are now included (#5668).
- **A mission's or project's proof readiness revision can change once** after the upgrade, with no new judgment, so anything that compares those revisions sees one change (#5514).

## What gets better

- **Building Studio apps.** `rig ui install-app --help` names the new skill. For an app that ships with Studio, such as Observatory, `rig ui install-app` now says to add its id to `apps` and `profileKeep` in `studio.json` and restart the daemon, instead of naming a `--keep-local` option it doesn't have (#5689).
- **Studio from the keyboard.** Tab and Shift+Tab leave an agent's terminal in Watch, and F6 leaves it in Type. In a short or zoomed-in window, an agent's Conversation scrolls with the whole page. The focused menu item shows a focus ring, and screen readers say who each message is from or to (#5465, #5466, #5467, #5471, #5472).
- **Studio.** Most pages opened in Studio behind a sign-in now draw with their own styles and images (#5536). Work's Live feed stays where you scrolled it (#5589), and the What it knows tab opens the item you pick (#5364).
- **A computer linked to your home machine without Tailscale** brings its questions for you to the home's Needs you once questions from that computer are enabled; your answer there reaches it (#5487). Pairing alone does not turn questions on. `rig host select` and `--all-hosts` include such computers (#5668).
- **Native Windows (experimental).** `rig seat set-runtime` switches a detached agent on psmux (#5604), and a Claude agent in a new folder starts without Claude's "Quick safety check" (#5569). Three more Windows fixes cover context packs, restores and the agy example (#5362, #5369, #5639).
- **Codex, Claude Code and OMP.** OpenRig reads Codex 0.177.3's input box (#5627), and an idle Codex agent with an empty input box no longer reads as waiting on a choice quoted earlier (#5608). A Claude agent forked from a long conversation in bypass mode no longer times out while it waits at its prompt (#5302). OMP v19 no longer mistakes OpenRig's input check for a pasted secret (#5539).
- **Commands.** `rig config set terminal.macos_app iterm2` (or `ghostty` or `terminal`) picks the macOS app for `rig terminal open --window` (#5653). On Linux, `--stop-scopes` on `rig down` and `rig seat stop` also stops the agents' systemd scopes; stopping is otherwise unchanged (#5259). `rig provider signals` and `rig provider status` take `--rig <rig>` for one rig's view, which isn't an access limit (#5646).
- **Speed.** `rig ps --nodes --json --fields` skips the model check when the fields don't show it (#5056), whole-fleet agent lists check models once, not per rig (#5660), and on macOS, once a Codex process's open files name its database, they aren't scanned again on every poll (#5640).
- **Also:** transcripts mask more credential shapes (#5204). All changes: [the comparison with 0.8.5](https://github.com/mvschwarz/openrig/compare/v0.8.5...v0.8.6).

## Behaviour that changed

- **A frozen terminal.** When an agent's tmux server stops answering, a send that hasn't typed anything comes back within about 10 seconds saying nothing was typed: send it again once the terminal answers. Queued work waits and goes out then. A send caught while typing says its text or Enter is unconfirmed. `rig ps` shows that rig as `not answering` (`not_answering` in `--json`), not running (#5423).
- **Joining a draft.** When OpenRig adds an agent's message to a person's half-typed draft (the default), the sending agent is told that's normal. To keep agents out of drafts: `rig config set transport.draft_delivery refuse` (#5605).
- **A system clock stepping forward** no longer ends `rig send --wait-for-idle` early, times out a starting agent, or shows as an event-loop stall in the daemon's health check (#5303).
- **Project files.** A read-only `.mcp.json` or `.claude/settings.local.json` is left as it is, with a warning, and the agent starts (#5558). A leftover `openrig-core` folder in a Codex home no longer installs the plugin for agents that don't select it (#5643).
- **For scripts:** `rig queue pull` exits 0 after a complete pull whose only note is about its saved place, now in `cursorNote` (#5593). `rig provider status` reads a Claude row `unknown`, with the reason, when its readings are stale or unreadable, rather than `ok` (#5663). Coordination-overhead readings (`rig telemetry overhead`) use method v2.1 and aren't comparable with 0.8.5's (#5616).
- **HTTP answers:** a context check for a rig name only archived rigs use answers 404, not 200; use the archived rig's id (#5673). A runner's permission request carrying a policy digest gets 409 `denied_by_seat` with `policyReadFailed: true`, not 500, when the saved policy can't be read (#5674). A page opened in Studio answers 503 if Studio can't read it while adding its styles and images (#5536).
- **A managed-compaction restore that waits behind a person's draft** now counts as not delivered, so it can open or wake a restore notice for the agent's lead or for you, where 0.8.5 stayed silent (#5327).
- **When an agent asks you for work in steps,** each step you mark done now wakes it, and the question stays open for the rest. A step marked done from Slack's buttons doesn't wake it yet (#5563).
- **`rig destroy`** also removes this home's start-at-login registration, if there is one, and lists any step it couldn't finish (#5557).
- **Asking an agent on another machine from Studio** now allows 3,608 characters per question, down from 3,780. Shorten a longer question before sending it.
- **`rig daemon startup on` saves environment variables for the daemon, including credentials present in that shell,** in `daemon-startup.env` under `OPENRIG_HOME` (mode 0600). It leaves out terminal, login and agent-session variables. To change the saved environment, run it again from the shell the daemon should use (#5557).
- **With the default daemon binding,** OpenRig starts listening on its Tailscale address when that address appears after the daemon starts; that connection no longer needs a daemon restart (#5557).

## Known issues

- **Messages can enter an open Claude Code settings panel instead of reaching the agent,** including queued work and watchdog reminders. In the release comparison this also happened on 0.8.5, and an incoming message turned Auto-compact off. Close the settings panel before leaving the agent waiting for work.
- **On tmux older than 3.1, on Windows, or with `OPENRIG_TMUX_CONTROL=1`,** a send that meets a frozen terminal can still be typed once it answers. Check with `rig capture <agent>` before sending again (#5423).
- **Behind a sign-in, a page opened in Studio still loads without** CSS `@import`s, module, deferred and async scripts, and data it fetches. A page with its own Content Security Policy, a page over 1 MB, or a file over 256 KB loads as before (#5536).
- **With start at login turned on (`rig daemon startup on`),** `rig daemon start` starts nothing if systemd or launchd can't say whether it already runs the daemon, and `rig daemon startup off` changes nothing if it can't read the registration. Fix what the message names, for example by using a login shell of that user on Linux, or logging that user in to the desktop on macOS, and run it again. If the message says the daemon was asked to start but its process couldn't be read, check `rig daemon status` before starting it again (#5557).
- **During the extended wait for a slow Claude resume,** a replacement process for the same conversation can leave a folder-trust or MCP prompt unanswered and end in a timeout. How often this occurs with a real Claude process is not established. Check with `rig capture <agent>` before resuming again (#5577).
- **OpenRig's stock agents, including the starter team and teams from Rig Architect, connect to Exa and Context7 at launch without asking you.** A Claude Code session you start in a project folder configured by OpenRig also gets both servers. `rig setup` and the `rigs` skill now disclose this; the behaviour is unchanged (#5661). An agent spec of your own can leave them out.
- **If you set up Claude Desktop's scheduled task from OpenRig's `openrig-user` skill,** have it write each answer to a file and close the item with `rig queue update <id> --state done --closure-reason no-follow-on --resolution-file <file>`, because inside double quotes, backticks and `$( )` in an answer run as commands.
- [0.8.5's known issues](https://github.com/mvschwarz/openrig/releases/tag/v0.8.5) still apply, except `rig ui install-app`'s.

## For the agent doing the upgrade

Upgrade when your team is idle, or tell your agents first: a running agent may try to start OpenRig while it's being replaced.

Run the upgrade where the daemon runs, with the same `OPENRIG_HOME`. The first line reads this shell's database path (`OPENRIG_DB`, legacy `RIGGED_DB`, or the configured one), never a value left from an earlier run. If the daemon was started with `--db`, or with `OPENRIG_DB` or `RIGGED_DB` set differently from this shell, replace that line with `DB="<that path>" &&`. If the database path is relative, resolve it from the daemon's working directory and replace the first line with `DB="<absolute path>" &&`. If systemd or launchd runs the daemon, use [0.8.0's manager steps](https://github.com/mvschwarz/openrig/releases/tag/v0.8.0) with `@openrig/cli@0.8.6` instead.

```sh
DB="$(rig config get db.path)" &&
STOP="$(rig daemon stop)" && printf '%s\n' "$STOP" &&
{ printf '%s\n' "$STOP" | grep -qx 'Daemon stopped' || { echo "The stop wasn't confirmed clean; see 0.8.0's steps." >&2; false; }; } &&
BACKUP="$DB.before-0.8.6-$(date -u +%Y%m%dT%H%M%SZ)" &&
{ [ ! -e "$BACKUP" ] || { echo "$BACKUP already exists; keep it and run again." >&2; false; }; } &&
cp "$DB" "$BACKUP" &&
{ [ ! -e "$DB-wal" ] || cp "$DB-wal" "$BACKUP-wal"; } &&
npm install -g @openrig/cli@0.8.6 &&
rig daemon start --db "$DB"
```

If `rig daemon start` prints `Core is running, but Studio …` and exits 1, the daemon is upgraded and running: follow the reason and any command it printed.

Afterwards, tell any agent that stopped during the upgrade that OpenRig is back.

From 0.8.4 or earlier, settle 0.8.5's sent-message choice within 14 days of the first start. From 0.8.0 or 0.8.1 on a network, upgrade once the hub is updated. The bundled `openrig` plugin is 0.8.6, and `openrig-core` goes to 0.1.67.

## Credits

**Pull requests:** @Aummadour, @Kayhusk, @Temikus, @roman-vm, @NieZhuZhu, @Vaishnavi220506, @zichen0116, @tomioe, @cavalcanticampos, @lkraider, @shravansumanthanan, @genius8267, @synscott, @ziadeh, @gregzuro, @mena-bistro, @polvalente, @KoscheiiB and @kevinb361.

**Thanks for reports and design work:** @Kayhusk, @Temikus, @roman-vm, @billbenetti, @reco, @TlME, @vadym-abstract-factory, @davelessa, @Aummadour, @ziadeh, @gregzuro, @polvalente and @kevinb361.

---

# What changed in OpenRig 0.8.5

OpenRig 0.8.5 brings three Studio apps you can turn on, and shows what each agent was told when it started. A message OpenRig types into a busy Claude Code agent no longer answers a permission prompt that opened while it was typing. Three defaults change: read Before you upgrade first. 0.8.5 has work from 26 contributors.

## Before you upgrade

From 0.8.0 or 0.8.1, read [0.8.2's Before you upgrade](https://github.com/mvschwarz/openrig/releases/tag/v0.8.2) first; from 0.7.x, [0.8.0's](https://github.com/mvschwarz/openrig/releases/tag/v0.8.0).

- **Five database updates** run the first time 0.8.5 starts. A Studio workspace on 0.8.0 to 0.8.4 upgrades in place, keeping its settings and data (#5426).
- **On Linux, OpenRig's SQLite library needs glibc 2.34 or later** (for example Ubuntu 22.04 or Debian 12). This isn't new. On an older system it can't load, and reinstalling won't help.
- **Sent-message text is removed 90 days after sending** (#5389). Sender, recipient, time and delivery are kept. Nothing is removed in the first 14 days after 0.8.5 first starts, so choose by then:
  - to keep all text: `rig config set retention.send_log_text_days 0`, with the 0.8.5 `rig`;
  - to save the log first, on each machine, for each rig, then check the count:
    ```
    rig queue outbox-list --rig <rig> --limit -1 --json > <rig>-messages.json
    jq length <rig>-messages.json
    ```
  Going back a version doesn't restore removed text.
- **New projects get their own folder:** when you hand the kernel new work and name no folder, its Operator makes `~/openrig-projects/<mission>` and runs `git init` there (#5485).
- **Claude agents get four preapproved decisions commands, including in Manual mode** (#5488). OpenRig adds these rules when launching or resuming Claude agents, with the exceptions below. They allow the decisions skill's bundled script: on its own, with `--json`, or with `show` or `cite` and their arguments. This includes agents in Manual mode and agents with their own permission rules. The script's path may be written in full, or from `~/` when it is inside your home folder. These rules add no wider `node` allowance; your own deny and ask rules still apply. Kernel agents, which may already run `node`, and agents launched to skip permissions get nothing added. The rules are left out when the skill isn't installed with OpenRig or its path has a space, `*` or a parenthesis. Existing agents get the rules at their next start or resume. In new kernel and starter teams, the guidance tells agents to read the decisions you've made through OpenRig before acting or asking you.
- **If you set `daemon.host`,** a daemon started from an agent's terminal no longer also listens on Tailscale. To keep it, use `--host`, `OPENRIG_BIND_HOST` or another `daemon.host` (#5062).

## What gets better

- **Studio apps.** Rig Architect, Observatory and Herdr's Studio app come with 0.8.5, turned off. To turn one on, add its id (`rig-architect`, `observatory` or `herdr`) to both the `apps` and `profileKeep` lists in `~/.openrig/studio/studio.json` (your OpenRig home's `studio` folder). Then restart the daemon the way it runs:
  - systemd: `systemctl --user restart openrig-daemon`;
  - launchd: `launchctl kickstart -k gui/$(id -u)/local.openrig.daemon`;
  - otherwise: `rig daemon stop`, then `rig daemon start`, with the same `--db <path>` if you started it with one.

  To turn one off, remove its id from both lists and restart.
- **What each agent was told.** `rig context seat` lists what reached an agent at start, and `rig context check` finds broken paths, references and skill names in it, with one-line repairs (#5439). Studio shows both on each agent's page, and a repair can go to Needs you (#5440).
- **Messages to busy agents.** OpenRig holds Enter back if a prompt opened while it typed (#5318). It submits a held message later only while the box shows it alone; `rig ps` and `rig seat held-messages` name it meanwhile (#5456).
- **The kernel's Advisor** puts your work in Studio's Work and its questions in Needs you (#5485). Teams start and restore in more cases (#5275, #5304, #5400).
- **Studio** doesn't redraw a Conversation you've scrolled back in, or an open Terminal (#5402).
- **The daily front page** covers a finished day, even after a restart, and this computer's other rigs (#5168).
- **Setup.** `rig setup` says Herdr's installer is third-party (`--no-herdr` skips it), and on bash offers to add `rig` to your login profile (#5508). The install check names the SQLite problem it found and says to reinstall, not `npm rebuild` (#5597).
- **Commands:** fixes include `rig shrink` and `rig launch <rig> <seat>` with a broken rig-list entry (#4761). All changes: [the comparison with 0.8.4](https://github.com/mvschwarz/openrig/compare/v0.8.4...v0.8.5).
- **Networks (experimental):** a network answer can attach one image (up to 2 MiB, from a shared folder, with `--evidence-ref`). That file leaves your machine (#5349).

The factory team's lead guide changed (#5332). An existing factory rig keeps its old `orch-lead/CRAFT.md`; copy the new one by hand.

## Behaviour that changed

- **`rig host dial-home` makes its own link token** (#5444). On a machine whose OpenRig runs without `OPENRIG_AUTH_BEARER_TOKEN`, it used to stop and ask you to make a token and restart. Now the first link writes a random token to `secrets/link-token` in the OpenRig home, readable only by its owner, and links in the same run, with no restart. The machine's own routes check exactly what they did before. With `OPENRIG_AUTH_BEARER_TOKEN` set, that's used and no file is made. Bundles refuse to carry the file.
- **`rig down`** keeps an OpenRig block you edited in an agent's instruction file, and lists it (#5439).
- **Sends:** a later send no longer presses Enter on OpenRig's earlier message when the box shows it only as a paste label. At `queue-only`, `openrig-urgent` and `urgent-only`, a message held for a draft is typed once the input is clear (#5456). A send can report `target_needs_input` with its text typed and Enter held back (#5318).
- **For scripts:** `rig send --verify` exits 0 with `agent-reported` (#5076). `rig tui` stopped by a signal exits with 128 plus the signal number (#5173). `rig seat stop` refuses with `session_not_live` when another agent now has the stopped agent's terminal name (#5510).
- **Studio's agent page** waits up to a minute for an agent not yet listed, even a mistyped one (#5483).
- **Press reminders** stay at 05:00, 06:00 and 07:00 once a time zone is saved (#5168).

## Known issues

- **An agent can take a running agent's name when its terminal has `TMUX_PANE` but not `TMUX`,** for example under a launcher that unsets `TMUX`. `rig` then looks for that pane on the default tmux server, so `rig whoami` and the agent's claims, handoffs and closes can use a running agent's name, and the real agent's own can then be refused. Run agents from an ordinary tmux pane, or set `OPENRIG_SESSION_NAME` for the agent. Published 0.8.4 does the same in the same test.
- **A machine hands the same link token to every home it links to** (#5444), so a home it linked to earlier can present itself as that machine to one it links to later. To replace a file-backed link token, remove `secrets/link-token` and link the homes you keep again. If the daemon starts with `OPENRIG_AUTH_BEARER_TOKEN`, it uses that instead: removing the file won't change it. Starting with a different token means each home needs linking again. A folder you name can show the file: an agent working in the OpenRig home, or a `files.allowlist` that covers it. Linking to a home across a network or behind a sign-in door, and Windows, haven't been run.
- **`rig ui install-app` refuses the three bundled apps,** and its message names a `--keep-local` option it doesn't have. Turn them on with the `studio.json` steps above (#5450).
- **A message whose Enter OpenRig held back stays in the input box** if the box shows anything besides it, or on Claude Code shows it only as a paste label. Later messages wait behind it, and `rig ps` and `rig seat held-messages` name it. If `rig capture <agent>` shows only OpenRig's message, press Enter there (#5318, #5456).
- **On Codex 0.179,** `rig ps` can show an idle agent as unknown, and a send can read unconfirmed. Check with `rig capture` before sending again (#5283, #5409).
- **On a small, busy machine,** `rig down` may not list what depends on a team (`rig doctor` says "Not checked"). Check `rig queue list` (#5129).
- **Two waiting tasks can share a wake timer** that can keep firing after both close: `rig watchdog stop <jobId>` (#5291).
- **Studio's live terminal can miss output that arrives while it returns from scroll-back;** `rig capture <agent>` shows the screen (#5207).
- **With thousands of open items addressed to one person,** the daemon can still pause briefly while it builds their digest (#5339).
- [0.8.4's known issues](https://github.com/mvschwarz/openrig/releases/tag/v0.8.4) still apply.

## Corrections to the docs and help

Some pages and help text shipped with 0.8.5 say things it doesn't do:

- **Retention:** `rig config set`'s help doesn't say the daemon reads `retention.enabled` only when it starts (see Before you upgrade).
- **`rig down`:** `rig-spec.md` says it strips every OpenRig block, other rigs' included. It skips a folder any other rig uses, running or stopped, and keeps blocks you edited; its help's "no live seat" counts stopped rigs too. `getting-started.md`'s promise that it lists what depends on a team has the known issue above.
- **Held messages:** `seat-delivery.md` says only `draft-aware` offers a message held for a draft again; `queue-only`, `openrig-urgent` and `urgent-only` do too. `keeping-a-watch.md` says a shared wake timer ends (see the known issue above).
- **Context repairs:** `daemon-http-clients.md` says nothing is refused for the caller's header, but with `OPENRIG_AUTH_BEARER_TOKEN` set, proposing, applying or undoing a repair needs a seat on this machine or that token (otherwise 401). The repair help tells every caller to apply: an agent should propose (`rig context repair propose`), and a person applies. The decisions script prints `node decisions.mjs show <id>`, which the new rules don't match: run it by its absolute path.
- **Studio and setup:** `studio-local-install.md` and the README say Studio comes with three apps; those are the three a new Studio turns on, and three more come turned off (above). Restart the daemon through its service manager, as above; whether agents keep running through a restart wasn't checked. `rig ui install-app`'s refusal names a building-studio-apps skill OpenRig doesn't install. When SQLite won't load, the install check says to reinstall, which won't help with glibc older than 2.34. Two pages say a Codex agent's approval requests come to you; whether Codex 0.180 follows that setting wasn't checked.
- **Networks and machines:**
  - `rig queue pull`'s help and doc say SSH senders only; it also pulls from http entries.
  - An added `@<network id>` can only name your own network, though the network doc and three refusals say "only to leave a network".
  - OpenRig does wake a seat when its request is answered, though the network doc's Limits says nothing does; if no wake comes, read the waiting task.
  - A binding made with `--hub` is never carried to another seat: connect the new seat.
  - A close that names a path that isn't absolute tells only the seat why.
  - When `rig host dial-home` can't make its token file, fixing the file also works, not only an operator token.
  - A whole `pod-seat@rig` is at most 128 characters.
- **A correction to 0.8.2's notes:** `rig whoami` shows a seat's address, network and hub. Why a seat is held, and whether it has read its standing instructions, are in `rig network status` only.

## For the agent doing the upgrade

Follow [0.8.0's steps](https://github.com/mvschwarz/openrig/releases/tag/v0.8.0) with `@openrig/cli@0.8.5`, backing up the database and its `-wal` file as `before-0.8.5`, and restarting a service-managed daemon through its service manager.

Settle the sent-message choice within 14 days. To pause removal, run `rig config set retention.enabled false` and restart the daemon; to resume removal, set it `true` and restart again. Save messages sent from outside any agent with `rig queue outbox-list unknown --limit -1 --json > unknown-messages.json`.

The first start applies `232_queue_answer_conversations`, `239_outbox_text_scrubbed`, `239_queue_item_close_evidence`, `239_queue_transitions_slack_owner_notice_index` and `240_outbox_open_wake_intent_indexes`; shared numbers are expected.

## Credits

**Pull requests:** @Nikhi00718, @Kayhusk, PohpeDJH, @Vaishnavi220506, @oodadoudou, @cavalcanticampos, @gregzuro, @shravansumanthanan, @zichen0116, @dannykeane, @NieZhuZhu, @Coder8124, dajiaohuang, @kevinb361, @synscott, @DeryFerd, @EZotoff, @Aummadour, @lx3133584, @kianaditya, @ksuvar, @tumbledseea, @KoscheiiB, @billbenetti, @ziadeh and @sk91.

**Thanks for reports and design work:** @KM199, @billbenetti, @sh4i-yurei, @XBS9, @forteleaf, @Kayhusk, @ziadeh, @datton, @sk91, @JackLi-hin, @TlME, @Aummadour, @gogabrielordonez, @vadym-abstract-factory, @happyjourney, @EZotoff, @reco, @Temikus and @fsafey.

---

# What changed in OpenRig 0.8.4

OpenRig 0.8.4 is a small update to Studio's Live and Work views. Your own team's agents now read as Advisor, Operator and Queue worker in Live and Work. An agent reached over an OpenRig network reads apart from a same-named agent on this machine. Live no longer counts OpenRig's own team notice as work. Live now reads the open requests it starts from in at most two reads instead of widening the read step by step, and Live and Work share one check for stuck work that has longer to finish. When Studio can't read the open requests, Work now says so instead of saying nothing is being worked on. Otherwise 0.8.4 is the same as 0.8.3. If you're upgrading from 0.8.0 or 0.8.1, read Before you upgrade first.

## Before you upgrade

0.8.4 adds no database updates of its own. A Studio workspace on 0.8.0, 0.8.1, 0.8.2 or 0.8.3 upgrades in place and keeps its settings, data, apps, team and conversation.

**Upgrading from 0.8.0 or 0.8.1? Read [0.8.2's Before you upgrade](https://github.com/mvschwarz/openrig/releases/tag/v0.8.2) first.** 0.8.4 includes everything in 0.8.2:
- If your machines are on an OpenRig network, upgrade them once the network's hub is updated. Ask whoever operates your network's hub to confirm it is ready.
- 0.8.2's database updates run the first time 0.8.4 starts. Three of them build an index over existing history.

Upgrading from 0.7.x? Read [0.8.0's Before you upgrade](https://github.com/mvschwarz/openrig/releases/tag/v0.8.0) first.

## What gets better

**Your own team's agents by name.** In Live and in Work, your kernel's agents read as Advisor, Operator and Queue worker, the names the agent list already gives them, instead of `advisor-lead` or `operator-agent`. That includes who did a step, and who closed or answered a request ("done, Operator"). When two computers' Advisors are on the same page, each reads with its computer's name (`Advisor · mac-mini`); this computer's own reads just "Advisor".

**Same-named agents across the network read apart.** When an agent reached over an OpenRig network has the same short name as an agent on this machine, Studio adds each one's rig name, as it already does for two agents on this machine (`builder · website`). This applies:
- on Work rows and their "via the network" line;
- on an item's page: Assigned to, Ask, History, the answer and how it ended;
- on a network agent's page, in its thread and in the line under the message box.

Without a namesake, a network agent keeps the name its network lists for it. On a machine with no kernel, the line under the message box no longer calls the sender your team's lead agent.

On Home, a post's author who isn't in this machine's agent list now reads apart from a same-named author in the same way.

**Live doesn't count OpenRig's team notice as work.** OpenRig sends each new seat a notice, "Team seats and edges recorded (information only)". Live no longer shows it as a request, open or finished, or in its feed. Work's Calm view already set it aside.

**A more useful first Live read, unless your backlog is very large.**
- Live reads the open requests it starts from in at most two reads: a first page of 500 and, when that page is full, the whole list of up to 10,000, which reads those first 500 again. Before, it widened the read step by step and read the first requests again each time.
- The check for stuck work that Live and Work share now has up to 60 seconds for each of its reads instead of the usual 15. On a busy machine it can then finish instead of failing, and it says so when it was cut short.
- A Work page waits for that check no longer than 15 seconds. If the first check is slower, that page says it couldn't check, and the next page uses the finished check.
- On a very large backlog, Live's and Work's first loads can still take minutes, and the two views can still disagree about stuck work after the check finishes. See Known issues.

**Work says when it couldn't read the open requests.** If Studio can't read the open requests, Work's Calm and Live views now say "Studio couldn't read the open requests just now." instead of saying nothing is being worked on. A partial read still says "Some open requests aren't shown."

**For tools that read the daemon:** `GET /api/queue/usual?host=<machine>` is now listed by name among the reads the daemon forwards to a paired machine, the way its queue list is. It already reached that machine through the general rule for reading a single item, so the answer doesn't change. Without `host`, it reads this machine.

## Known issues

Two came with Live in 0.8.3, and both remain:
- **On a very large backlog, Live and Work can say different things about stuck work, even after the stuck-work check finishes.** In 0.8.4 the check can finish instead of failing, but in testing the two views still gave different stuck counts after it finished. While the check is still running, Work's first page says it couldn't check, and still marks the stalls it found in the requests it read; Live says nothing about stuck work until the check finishes. Neither view says that nothing is stuck.
- **On a very large backlog, Live's and Work's first loads can take minutes.** Live can stay on "Reading the work…" for minutes; in one 0.8.3 test it stayed there for more than two minutes. A Work page with nothing cached yet can also take minutes, and until then it says it's still reading or that the work couldn't be read. This is still a limit in 0.8.4: the change to Live's first read described above isn't a fix for it, and we don't yet know why it happens.

The name collisions listed as limits in 0.8.3 are fixed, as described above: a network agent and a local agent with the same short name now read apart, and so do Home authors who aren't in this machine's agent list.

0.8.4 also has 0.8.2's known issues, repeated below as the [0.8.2 notes](https://github.com/mvschwarz/openrig/releases/tag/v0.8.2) give them; the changes they mention are described there.
- **Don't reassign a seat's session name while connecting it to a network.** Let `rig network connect` finish before stopping or archiving that seat and giving its session name to another seat. Doing both at once can connect the other seat under the first seat's network identity and send network work to the wrong seat.
- **`rig send` can exit 0 when a message wasn't delivered.** It can report "Recorded, not delivered" and still exit 0. A script should read the delivery result, not the exit code.
- **The retired `@n-<network id>` form gets misleading words.** It's correctly refused, but the message reads as if the address named a different network. Use `pod-seat@rig@location`, optionally followed by `@<network id>` to name the network.
- **Typing off covers your daemon's relay, not a direct `rig send --host`.** A seat listed under a machine's `typing_off` in your host registry gets nothing typed when your daemon relays input to it, whichever address form you use. A `rig send --host` that calls that machine's daemon directly isn't covered by that setting, and the help doesn't make the difference clear.
- **A Codex seat's own writable folders replace its saved ones on resume.** On Codex 0.178 or later, if a resumed Codex seat's `codex_permissions.writable_roots` lists any folder, that list replaces the extra folders its conversation saved. Include every folder the seat still needs to write. The launch warning may leave some saved folders out, so don't treat it as the full list.
- **Choosing a saved conversation needs the terminal server running.** The HTTP API's choice of a saved conversation (added in 0.8.2) needs that OpenRig home's tmux server to be running. Without it, the choice is refused and no conversation starts, and the refusal's words can wrongly suggest the seat is in use.
- **Renaming a seat in its rig spec, on a network:** `rig down` and `rig up` with the new name make a new seat, and the old seat's connection and network work stay behind. Carry them with `rig network connect <new seat> --binding <held binding id>`.
  - The carry moves network work only. It has edge cases, such as a dropped wait timer, work arriving during the carry and a late account answer, listed in [#5221's Limits](https://github.com/mvschwarz/openrig/pull/5221).
  - Afterwards, the old seat's standing-instructions task can stay under the old name. A different seat that later takes that name sees it beside its own. `rig whoami` names the current one.
- **Retrying a request after its route changed:** if a request to another machine times out, or that machine's host entry is removed, a retry can go over the network and record a new request under the same id. Check the original destination and id before you retry; don't switch routes or use a new id.
- **The proxy fix's limit:** a server that sends its TLS session ticket in a separate record, for example a TLS-terminating proxy in front of the daemon, can still cause "socket hang up". The fix was tested on Linux with Node 22 and 24, not on macOS or Node 26.
- **Smaller issues we'll fix in a later patch:**
  - Live and Work now name the kernel's agents Advisor, Operator and Queue worker, as described above. Live's slice holders (on Rows, Board and Diagram), and some other places in Studio that show an address's short name, can still show `advisor-lead` or `operator-agent`. The terminal views and the `rig` commands show full addresses, as they always have.
  - On a machine with a kernel, the line under the message box still calls the sending Operator the team's lead agent.
  - A not-found message can suggest `--host` when you already gave it.
  - A settled retry of a carried request can show `state: sent` and its old sender while its message says closed. Carried requests can keep pre-0.8.2 names in their tags and fields.
  - In Studio's Work, a row recorded without a connection can show whoever holds that address now.
  - If an attached seat's own name is another seat's address at this machine (`<seat>@<this machine's id>`), `rig seat status` and the checks `ask` and `provider` run first describe that other seat.
- **Carried from 0.8.1:** every 0.8.1 known issue except "Codex agents can fail to resume" and "Requests through a proxy can fail under load on Node 22.24.0", which 0.8.2 fixed, the second with the limit above. See the [0.8.1 notes](https://github.com/mvschwarz/openrig/releases/tag/v0.8.1).

## For the agent doing the upgrade

Use the same steps as for [0.8.0](https://github.com/mvschwarz/openrig/releases/tag/v0.8.0): stop, back up the database and its `-wal` file, install, start, or the systemd and launchd steps. Use `@openrig/cli@0.8.4` and name the backup `before-0.8.4`. From 0.8.0 or 0.8.1 on a network, upgrade once the hub is updated (see [0.8.2's Before you upgrade](https://github.com/mvschwarz/openrig/releases/tag/v0.8.2)), and use the 0.8.4 `rig` for network work. The bundled `openrig` plugin is 0.8.4, and `openrig-core` stays at 0.1.65.

## Credits

0.8.4 is built on 0.8.3 and 0.8.2. Thanks again to everyone credited in the [0.8.2 notes](https://github.com/mvschwarz/openrig/releases/tag/v0.8.2) for their pull requests and reports.

---

# What changed in OpenRig 0.8.3

OpenRig 0.8.3 adds Live to Studio's Work page, reached through your usual local Studio. Beside Calm, Work's usual view, Live shows the same work in motion: each slice across its steps, a feed of what moved, and a replay of last night. In Work, Needs you and the fleet list, Studio also now tells apart two of this machine's agents that share a name when both are on the same page. Otherwise 0.8.3 is the same as 0.8.2. If you're upgrading from 0.8.0 or 0.8.1, read Before you upgrade first.

## Before you upgrade

0.8.3 adds no database updates of its own. A Studio workspace on 0.8.0, 0.8.1 or 0.8.2 upgrades in place and keeps its settings, data, apps, team and conversation.

**Upgrading from 0.8.0 or 0.8.1? Read [0.8.2's Before you upgrade](https://github.com/mvschwarz/openrig/releases/tag/v0.8.2) first.** 0.8.3 includes everything in 0.8.2:
- If your machines are on an OpenRig network, upgrade them once the network's hub is updated. Ask whoever operates your network's hub to confirm it is ready.
- 0.8.2's database updates run the first time 0.8.3 starts. Three of them build an index over existing history.

Upgrading from 0.7.x? Read [0.8.0's Before you upgrade](https://github.com/mvschwarz/openrig/releases/tag/v0.8.0) first.

## What gets better

**Live: Studio's Work page shows the work in motion.** Work has a Live switch beside Calm at every level: all work, a project, a mission and a slice ([#5258](https://github.com/mvschwarz/openrig/pull/5258)). Live shows the same work in motion:
- **Rows, Board and Diagram:** each slice across its steps, its requests as pieces (waiting, being worked on, on hold or done), and who has it now.
- **Agents:** each agent, what it's working on and what's waiting for it.
- **The feed:** each recorded move of a request as a plain sentence, newest first, and a short "Worth a look" list: someone needs you, an agent has gone quiet, or a request has gone back and forth.
- **A drawer:** opens on a slice or an agent and tells its story as of the moment shown.
- **Last night's replay:** plays once per browser tab when you open Live, unless you've turned on reduced motion, and has Play, Pause and Now controls. While it plays, the page speaks in the past tense and never claims to show the present.

What Live says comes from what the daemon recorded:
- Stuck and quiet use the same judgement Work uses.
- Anything Live can't establish reads as unknown.
- When its history or a catch-up was cut short, it says "Behind live". Live doesn't bring back history the daemon has already pruned.

**Two agents with the same name read apart.** Work, Needs you, missions, slices, services, decisions and the fleet list now name agents by one rule: the part of the agent's address before the first `@`. Where two agents on the same page share that name, Studio adds the rig's name (`builder · website`), and the machine as well when the rig's name matches too. That depends on which agents are on the page, so the same agent can be named differently on two pages. Two limits remain. On Home, when a post's author is missing from this machine's agent list, two authors can appear under the same short name. And an agent reached over an OpenRig network still reads the same as a local agent with the same short name on Work rows, item and agent pages, and composer labels; the network line and the tooltip show its full address.

**For tools that read the daemon:**
- `GET /api/events/page` returns a bounded page of events by sequence or time, filtered by type, and says when retention has pruned part of the range you asked for.
- `GET /api/queue/usual` returns, per agent, the median time to pick up a request and to finish it over recent days (none without enough history), and, per rig, its steps per hour of the day.
- The `queue.created` event includes the request's gates. Erasing a request with `rig queue erase` also clears the copies of its tags kept in events.

## Known issues

Two are new in Live:
- **On a very large backlog, Live and Calm can disagree about stuck work.** When the check for stuck work fails, Live's stuck-work list says it couldn't check and names no items; other parts of the page can still show known stalls. Calm still marks the stalls it found in the requests it read, with its notice that the check was incomplete. Neither view says that nothing is stuck.
- **Live's first load can stay on "Reading the work…".** In one test, a Live page stayed on that message for more than two minutes. We don't yet know why.

0.8.3 also has 0.8.2's known issues, repeated below as the [0.8.2 notes](https://github.com/mvschwarz/openrig/releases/tag/v0.8.2) give them; the changes they mention are described there. One is narrowed: two same-named agents on this machine now read apart in Needs you and Work, as described above, but the network/local name collisions described above remain.
- **Don't reassign a seat's session name while connecting it to a network.** Let `rig network connect` finish before stopping or archiving that seat and giving its session name to another seat. Doing both at once can connect the other seat under the first seat's network identity and send network work to the wrong seat.
- **`rig send` can exit 0 when a message wasn't delivered.** It can report "Recorded, not delivered" and still exit 0. A script should read the delivery result, not the exit code.
- **The retired `@n-<network id>` form gets misleading words.** It's correctly refused, but the message reads as if the address named a different network. Use `pod-seat@rig@location`, optionally followed by `@<network id>` to name the network.
- **Typing off covers your daemon's relay, not a direct `rig send --host`.** A seat listed under a machine's `typing_off` in your host registry gets nothing typed when your daemon relays input to it, whichever address form you use. A `rig send --host` that calls that machine's daemon directly isn't covered by that setting, and the help doesn't make the difference clear.
- **A Codex seat's own writable folders replace its saved ones on resume.** On Codex 0.178 or later, if a resumed Codex seat's `codex_permissions.writable_roots` lists any folder, that list replaces the extra folders its conversation saved. Include every folder the seat still needs to write. The launch warning may leave some saved folders out, so don't treat it as the full list.
- **Choosing a saved conversation needs the terminal server running.** The HTTP API's choice of a saved conversation (added in 0.8.2) needs that OpenRig home's tmux server to be running. Without it, the choice is refused and no conversation starts, and the refusal's words can wrongly suggest the seat is in use.
- **Renaming a seat in its rig spec, on a network:** `rig down` and `rig up` with the new name make a new seat, and the old seat's connection and network work stay behind. Carry them with `rig network connect <new seat> --binding <held binding id>`.
  - The carry moves network work only. It has edge cases, such as a dropped wait timer, work arriving during the carry and a late account answer, listed in [#5221's Limits](https://github.com/mvschwarz/openrig/pull/5221).
  - Afterwards, the old seat's standing-instructions task can stay under the old name. A different seat that later takes that name sees it beside its own. `rig whoami` names the current one.
- **Retrying a request after its route changed:** if a request to another machine times out, or that machine's host entry is removed, a retry can go over the network and record a new request under the same id. Check the original destination and id before you retry; don't switch routes or use a new id.
- **The proxy fix's limit:** a server that sends its TLS session ticket in a separate record, for example a TLS-terminating proxy in front of the daemon, can still cause "socket hang up". The fix was tested on Linux with Node 22 and 24, not on macOS or Node 26.
- **Smaller issues we'll fix in a later patch:**
  - Other computers' and the hub's views can show the kernel's agents as `advisor-lead` and `operator-agent` instead of Advisor and Operator.
  - The composer calls the sending Operator the team's lead agent.
  - A not-found message can suggest `--host` when you already gave it.
  - A settled retry of a carried request can show `state: sent` and its old sender while its message says closed. Carried requests can keep pre-0.8.2 names in their tags and fields.
  - In Studio's Work, a row recorded without a connection can show whoever holds that address now.
  - If an attached seat's own name is another seat's address at this machine (`<seat>@<this machine's id>`), `rig seat status` and the checks `ask` and `provider` run first describe that other seat.
- **Carried from 0.8.1:** every 0.8.1 known issue except "Codex agents can fail to resume" and "Requests through a proxy can fail under load on Node 22.24.0", which 0.8.2 fixed, the second with the limit above. See the [0.8.1 notes](https://github.com/mvschwarz/openrig/releases/tag/v0.8.1).

## For the agent doing the upgrade

Use the same steps as for [0.8.0](https://github.com/mvschwarz/openrig/releases/tag/v0.8.0): stop, back up the database and its `-wal` file, install, start, or the systemd and launchd steps. Use `@openrig/cli@0.8.3` and name the backup `before-0.8.3`. From 0.8.0 or 0.8.1 on a network, upgrade once the hub is updated (see [0.8.2's Before you upgrade](https://github.com/mvschwarz/openrig/releases/tag/v0.8.2)), and use the 0.8.3 `rig` for network work. The bundled `openrig` plugin is 0.8.3, and `openrig-core` stays at 0.1.65.

## Credits

0.8.3 is built on 0.8.2. Thanks again to everyone credited in the [0.8.2 notes](https://github.com/mvschwarz/openrig/releases/tag/v0.8.2) for their pull requests and reports.

---

# What changed in OpenRig 0.8.2

In OpenRig 0.8.2, agents on an OpenRig network now have one address each, `pod-seat@rig@location`. It's the same address `rig send` already used to reach a seat on another machine, and the network tracks each agent by its connection, so work stays with the agent it was sent to. OpenRig and the network's hub make this change together, so if your machines are on a network, read Before you upgrade first. This release also lets Codex seats resume again on Codex 0.178 and later, fixes requests through an HTTPS proxy on Node 22.24.0, and makes `rig` start faster.

## Before you upgrade

Upgrading from 0.7.x? Read [0.8.0's Before you upgrade](https://github.com/mvschwarz/openrig/releases/tag/v0.8.0) first. 0.8.2 adds six database updates. Three of them build an index over existing history the first time 0.8.2 starts. A Studio workspace on 0.8.0 or 0.8.1 upgrades in place and keeps its settings, data, apps, team and conversation.

**If your machines are on an OpenRig network, upgrade them once the network's hub is updated.** OpenRig 0.8.2 and the hub change to the new addresses together. Ask whoever operates your network's hub to confirm it is ready before upgrading your connected machines.
- **Before the hub is updated:**
  - 0.8.2 can't connect to it. `rig network connect` says the account's network hub "may not be updated for this version of OpenRig yet" and keeps this machine's enrollment.
  - A connected machine that you upgrade keeps its connection, but shows "waiting for the hub's ids" and takes no network work until the hub is updated.
- **After the hub is updated:**
  - It accepts OpenRig 0.8.2 or later only.
  - OpenRig 0.8.1 is refused with "The account refused the participant names. (core_update_needed)", or says it couldn't reach the hub. Upgrade that machine to 0.8.2.
- **A network request sent from 0.8.1 after the hub was updated:**
  - After you upgrade, it stays recorded locally and 0.8.2 doesn't send it again.
  - Read its history with `rig queue transitions <id> --full`. The message beginning "This request was recorded before the address change…" explains how to make a new, separate request with a new id. The task waiting for the old request's answer stays blocked and isn't told.
  - Check the original destination and what work was already received before deciding whether to send it again. A missing network record alone doesn't prove no one received it.
- **Seat names on a network:** each connected seat's name must be `pod-seat@rig`. The `pod-seat` part has exactly one dash, between the pod and member names, which contain only lowercase letters and digits. The rig name may contain letters, digits, dashes and underscores. The whole `pod-seat@rig` name is at most 128 characters. The starter, code-review and kernel specs that come with OpenRig already fit.
  - A seat whose name doesn't fit is held after the upgrade. Its connection, work and history are kept, but it takes and sends no network work.
  - To fix it, rename the seat in its rig spec and run `rig down` and `rig up`, which makes a new seat. Find the held binding's id in `rig network status`, then run `rig network connect <new seat> --binding <held binding id>` to carry its connection and network work to the new seat.
- **Use the 0.8.2 `rig` for network work.** A 0.8.1 `rig` talking to a 0.8.2 daemon still reaches hosts with `--host`, but doesn't reach the network.

## What gets better

**One address per agent on a network.**
- An agent's address is `pod-seat@rig@location`, where the location is its machine's id, for example `dev-lead@acme@host-1a2b3c4d`. Add `@<network id>` only to name a network; crossing networks isn't supported yet.
- The network tracks each agent by its connection, not its name. A request stays with the connection it was sent to, so someone who takes that name later never receives it.
- From a connected seat, `rig queue create --destination <pod-seat@rig@location>` sends a network request.
- `rig whoami` and `rig network status` show the seat's address, its network and hub, why a seat is held, and whether it has read its network's standing instructions.
- With `--host`, `rig send`, `rig capture` and `rig transcript` pass an address whose location this machine doesn't know whole to that host.

([#5186](https://github.com/mvschwarz/openrig/pull/5186), [#5221](https://github.com/mvschwarz/openrig/pull/5221))

**Studio shows a network agent's address and its messages with other agents.**
- Network agents show their address on cards and pages, in Copy, and in Work, Needs you and People.
- Studio follows each agent by its connection, so a rename keeps its page and history. On an agent's page, work recorded before connections existed says "matched by address only".
- An agent's Conversation shows its direct messages with other agents on the network.

([#5186](https://github.com/mvschwarz/openrig/pull/5186), [#5216](https://github.com/mvschwarz/openrig/pull/5216))

**Each connected seat gets its network's standing instructions.** After the upgrade, every connected seat gets one task from OpenRig, "OpenRig: your standing instructions for the network …". It says how to work a network request, and quotes the network owner's sharing guidance where the hub has it. The task closes when the seat disconnects, and is replaced when the guidance changes. ([#5215](https://github.com/mvschwarz/openrig/pull/5215))

**Codex seats resume again on Codex 0.178 and later.** Restoring, restarting or forking a Codex seat no longer fails with `Cannot confirm --add-dir in the current workspace before resuming`. This fixes 0.8.1's known issue "Codex agents can fail to resume". Thanks to daymanondev for the fix, and to salbang for the report. A resumed conversation works with the folders it saved; see Known issues for a seat that sets its own writable folders. ([#5052](https://github.com/mvschwarz/openrig/pull/5052), [#5016](https://github.com/mvschwarz/openrig/issues/5016))

**Requests through an HTTPS proxy on Node 22.24.0.** When `rig` reaches the daemon over HTTPS through a proxy, such as one an agent's sandbox supplies, it now waits for the secure handshake to finish before sending. A busy machine no longer turns that into "socket hang up". This fixes 0.8.1's known issue "Requests through a proxy can fail under load on Node 22.24.0", with a limit under Known issues. ([#5156](https://github.com/mvschwarz/openrig/pull/5156))

**Steadier seats and daemon.**
- A seat you named keeps that name after `rig seat clean` or `rig seat stop` and a relaunch, instead of coming back as `<pod>-<member>@<rig>` ([#5201](https://github.com/mvschwarz/openrig/pull/5201)).
- Managed compaction sends a seat its restore steps only after the seat confirms it compacted. Otherwise nothing is restored, and `rig compact <seat> --state` shows the attempt as unconfirmed ([#5073](https://github.com/mvschwarz/openrig/pull/5073), from billbenetti's report [#5053](https://github.com/mvschwarz/openrig/issues/5053)).
- The daemon keeps running when the seat identity check can't write because the database is busy (`SQLITE_BUSY`). It retries at its next check ([#5174](https://github.com/mvschwarz/openrig/pull/5174) by oodadoudou, for billbenetti's [#5163](https://github.com/mvschwarz/openrig/issues/5163)).
- A Codex seat's context use, model and effort come only from its own Codex home. Another home, such as a stopped one, is no longer read or kept open, and a missing record reads as unknown ([#5157](https://github.com/mvschwarz/openrig/pull/5157) by Kayhusk, for [#5155](https://github.com/mvschwarz/openrig/issues/5155)).
- After a reboot, when a snapshot saved several possible conversations for one seat, the daemon's HTTP API can resume the one you name ([#5074](https://github.com/mvschwarz/openrig/pull/5074)).

**Also:**
- The host list shows each machine's own name, not whichever network's label came first ([#5200](https://github.com/mvschwarz/openrig/pull/5200)).
- An idle Claude Code seat whose task panel title starts with "⏺" reads as idle ([#5191](https://github.com/mvschwarz/openrig/pull/5191)).
- A queue write no longer fails when reading a seat's activity reports a change during it ([#5154](https://github.com/mvschwarz/openrig/pull/5154)).
- With `transport.draft_delivery` set to `refuse`, a `/compact` line that OpenRig typed itself no longer holds up delivery ([#4897](https://github.com/mvschwarz/openrig/pull/4897)).
- The bundled `loading-addressable-markdown` skill ends a section at a heading indented up to three spaces ([#5072](https://github.com/mvschwarz/openrig/pull/5072) by cavalcanticampos, for Aummadour's [#5067](https://github.com/mvschwarz/openrig/issues/5067)). The `openrig-core` plugin goes to 0.1.65, so existing installs get it.
- PohpeDJH made `rig`, `rig --help` and `rig --version` start much faster ([#4952](https://github.com/mvschwarz/openrig/pull/4952)), and sped up the TUI's mission view, queue history and single-seat status ([#4940](https://github.com/mvschwarz/openrig/pull/4940), [#4943](https://github.com/mvschwarz/openrig/pull/4943), [#4963](https://github.com/mvschwarz/openrig/pull/4963)). The watchdog and wake reads are faster too ([#5188](https://github.com/mvschwarz/openrig/pull/5188), [#5192](https://github.com/mvschwarz/openrig/pull/5192)).
- **Native Windows (experimental),** from PohpeDJH:
  - community-harness launchers get the saved conversation, the model and the first-input settings ([#4934](https://github.com/mvschwarz/openrig/pull/4934));
  - `rig file copy` reports the real destination ([#4938](https://github.com/mvschwarz/openrig/pull/4938));
  - PowerShell gets correctly quoted queue commands ([#4939](https://github.com/mvschwarz/openrig/pull/4939)).

## Behaviour that changed
- **Network addresses:** the flat `<name>@n-<network id>` address is retired, with no compatibility path. So is naming a seat with `rig network connect <seat> --as <name>` through the account: a seat joins as its own name.
- **Seat names on a network** must fit the rule under Before you upgrade. A seat that doesn't fit is held and sends no network work.
- **On a machine connected to a network,** `rig send`, `rig capture` and `rig transcript` refuse a location nothing here knows, unless you give `--host`. A machine's id now wins over a host alias spelled the same way.
- **`rig queue handoff` to a network address is refused.** `rig queue create` to one refuses options that only a local task can hold.
- **Each connected seat's runtime** (Claude Code or Codex) is now reported to the network, whether or not inventory sharing is on.
- **A `--hub` connection to another OpenRig's `rig mcp serve --http`** no longer takes work; that isn't a network hub.
- **Forking a Codex seat on Codex 0.178 and later:**
  - The fork doesn't get OpenRig's network-on default. If the seat's Codex config leaves network access off, `rig` inside it can't reach the daemon. Set `network_access = true` under `[sandbox_workspace_write]`.
  - A fork whose profile sets rules Codex can't confirm is refused before it starts.
- **Managed compaction** no longer assumes the seat compacted.

## Known issues
- **Don't reassign a seat's session name while connecting it to a network.** Let `rig network connect` finish before stopping or archiving that seat and giving its session name to another seat. Doing both at once can connect the other seat under the first seat's network identity and send network work to the wrong seat.
- **`rig send` can exit 0 when a message wasn't delivered.** It can report "Recorded, not delivered" and still exit 0. A script should read the delivery result, not the exit code.
- **The retired `@n-<network id>` form gets misleading words.** It's correctly refused, but the message reads as if the address named a different network. Use `pod-seat@rig@location`, optionally followed by `@<network id>` to name the network.
- **Typing off covers your daemon's relay, not a direct `rig send --host`.** A seat listed under a machine's `typing_off` in your host registry gets nothing typed when your daemon relays input to it, whichever address form you use. A `rig send --host` that calls that machine's daemon directly isn't covered by that setting, and the help doesn't make the difference clear.
- **A Codex seat's own writable folders replace its saved ones on resume.** On Codex 0.178 or later, if a resumed Codex seat's `codex_permissions.writable_roots` lists any folder, that list replaces the extra folders its conversation saved. Include every folder the seat still needs to write. The launch warning may leave some saved folders out, so don't treat it as the full list.
- **Choosing a saved conversation needs the terminal server running.** The HTTP API's choice of a saved conversation (above) needs that OpenRig home's tmux server to be running. Without it, the choice is refused and no conversation starts, and the refusal's words can wrongly suggest the seat is in use.
- **Renaming a seat in its rig spec, on a network:** `rig down` and `rig up` with the new name make a new seat, and the old seat's connection and network work stay behind. Carry them with `rig network connect <new seat> --binding <held binding id>`.
  - The carry moves network work only. It has edge cases, such as a dropped wait timer, work arriving during the carry and a late account answer, listed in [#5221's Limits](https://github.com/mvschwarz/openrig/pull/5221).
  - Afterwards, the old seat's standing-instructions task can stay under the old name. A different seat that later takes that name sees it beside its own. `rig whoami` names the current one.
- **Retrying a request after its route changed:** if a request to another machine times out, or that machine's host entry is removed, a retry can go over the network and record a new request under the same id. Check the original destination and id before you retry; don't switch routes or use a new id.
- **The proxy fix's limit:** a server that sends its TLS session ticket in a separate record, for example a TLS-terminating proxy in front of the daemon, can still cause "socket hang up". The fix was tested on Linux with Node 22 and 24, not on macOS or Node 26.
- **Smaller issues we'll fix in a later patch:**
  - Studio's Needs-you and Work can show two same-named agents on different machines alike, so the label doesn't tell you which agent asked. Each answer still goes to its own item.
  - Other computers' and the hub's views can show the kernel's agents as `advisor-lead` and `operator-agent` instead of Advisor and Operator.
  - The composer calls the sending Operator the team's lead agent.
  - A not-found message can suggest `--host` when you already gave it.
  - A settled retry of a carried request can show `state: sent` and its old sender while its message says closed. Carried requests can keep pre-0.8.2 names in their tags and fields.
  - In Studio's Work, a row recorded without a connection can show whoever holds that address now.
  - If an attached seat's own name is another seat's address at this machine (`<seat>@<this machine's id>`), `rig seat status` and the checks `ask` and `provider` run first describe that other seat.
- **Carried from 0.8.1:** every 0.8.1 known issue except "Codex agents can fail to resume" and "Requests through a proxy can fail under load on Node 22.24.0", which this release fixes, the second with the limit above. See the [0.8.1 notes](https://github.com/mvschwarz/openrig/releases/tag/v0.8.1).

## For the agent doing the upgrade

Use the same steps as for [0.8.0](https://github.com/mvschwarz/openrig/releases/tag/v0.8.0): stop, back up the database and its `-wal` file, install, start, or the systemd and launchd steps. Use `@openrig/cli@0.8.2` and name the backup `before-0.8.2`. On a network, upgrade once the hub is updated (see Before you upgrade), and use the 0.8.2 `rig` for network work. The bundled `openrig` plugin is 0.8.2, and `openrig-core` is 0.1.65.

## Credits

Thanks to PohpeDJH, daymanondev, cavalcanticampos, Kayhusk and oodadoudou for their pull requests, and to salbang, Aummadour, Kayhusk, billbenetti and klueless-io for their reports.

---

# What changed in OpenRig 0.8.1

OpenRig 0.8.1 is a patch that finishes what 0.8.0 started. Herdr in the browser stays available on macOS, Studio opens Codex sessions, Home becomes ready on the page you already have open, and you can answer more permission requests in your own words from Needs you.

## Before you upgrade

Upgrading from 0.7.x? Read [0.8.0's Before you upgrade](https://github.com/mvschwarz/openrig/releases/tag/v0.8.0) first: it covers Studio starting with the daemon, the classic UI's new address, and becoming the person OpenRig asks. 0.8.1 adds no database migrations.

A Studio workspace on 0.8.0 upgrades in place and keeps its settings, data, apps, team and conversation.

## What gets better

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

## Behaviour that changed
- **Words on a permission request sent to a conversation:** on a Claude Code agent's permission request sent to a conversation, words beyond its options or a plain yes or no are no longer refused. They go to the agent in that conversation to judge (see above). Option picks and a plain yes or no are unchanged.
- **Home's Ask** goes to the kernel's Advisor when it's listed and not offline, where 0.8.0 sent it to the lead.

## Known issues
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

## For the agent doing the upgrade

Use the same steps as for [0.8.0](https://github.com/mvschwarz/openrig/releases/tag/v0.8.0) (stop, back up the database and its `-wal` file, install, start, or the systemd and launchd steps), with `@openrig/cli@0.8.1` and the backup named `before-0.8.1`. The bundled `openrig` plugin is 0.8.1, and `openrig-core` stays 0.1.64.

---

# What changed in OpenRig 0.8.0

OpenRig 0.8.0 comes with Studio, a web page on your own computer, and turns it on. Start OpenRig and `rig daemon start` prints Studio's address. There you see your agents and open any one of them, answer what they need from you in Needs you, follow their work in Work, and read the Press, the posts your team writes about its day. Give the Operator, OpenRig's own agent, a goal once and OpenRig's agents record it as a mission, which Work shows as your intent, the plan and what was delivered. New Claude Code teams start in Auto mode, a seat stopped at a permission prompt now waits on you instead of counting as stalled work, and a busy daemon does less work on a large database. Many of the other changes come from people using OpenRig, among them a long run of native Windows work. Before you upgrade, note that the web UI is now on by default, that the older web UI moves to its own address on this computer, and the nine database migrations.

## Before you upgrade

To upgrade, stop the daemon, back up its database, install 0.8.0 and start the daemon again. The daemon's own stop command leaves your agents running. If systemd or launchd manages it, first check the settings below that keep the manager from stopping the seats too. Don't use `rig down` for the upgrade. The exact commands are under "For the agent doing the upgrade" below.

The first start applies 9 database migrations. They change no existing data: two add a column to each seat's record (how its Claude permission mode is chosen, and what the agent is for), one records the reminders a rig spec declares, five add indexes, and one adds a table of each queue item's tags, filled once from the existing queue and kept in step from then on. Building the indexes and that table over existing events and queue history is a one-time cost at that start and can take a moment on a large database. Going back to 0.7.32 on a migrated database isn't established, so keep the backup.

At the first start, the daemon installs its bundled `openrig-core` plugin 0.1.64 over the installed copy (0.7.32 installed 0.1.49), as it does for every newer version, and keeps the files it replaced under `backups/managed-refresh/` in the OpenRig home. If you edited files in the installed copy, copy your changes back from there. In a Codex home, it's installed only where a Codex seat has selected the plugin, and waits until no Codex seat runs there. The new copy adds two skills: `digests`, which writes the Press, and `running-a-service`. The daemon doesn't update the `openrig` plugin in the Claude Code or Codex you're working in, outside your team; its 0.8.0 changes reach you when you update that plugin there.

**Studio starts with the daemon.** The web UI is now on unless you turned it off (`ui.enabled` defaults to `true`, and a value you set yourself is kept). At the first start, Studio starts beside the daemon on loopback ports between 20000 and 32000, keeping its settings and data under `studio/` in the OpenRig home, and `rig daemon start` waits up to two minutes for it. To keep the web UI off, run `rig config set ui.enabled false` before that start. Two parts of Studio need more on this computer: Sign-ins needs Python 3 (the `python3` command) to sign agents in to Claude and Codex, and the Terminal app's Shell tab needs `ttyd`. A later release moves the Claude and Codex sign-ins to Node, so Studio won't need Python 3. [Local Studio](studio-local-install.md#what-studio-needs) has the detail.

Studio trusts this computer. Any program that can connect to its ports, including one another user runs on the same machine, uses Studio as you, with no sign-in. If you put Tailscale Serve in front of it, so does anyone who can open that Serve address. Studio refuses requests that come through Tailscale Funnel, but it doesn't detect other tunnels or proxies, so don't put it on the public internet that way. [Local Studio](studio-local-install.md) has the detail.

**The older web UI moves.** It's now the classic UI, at `http://127.0.0.1:7433/classic/` (unless you changed `daemon.port`), and the daemon serves it only to a browser on this computer (a proxy or tunnel on this computer that adds no forwarding header, such as an SSH port forward, counts as this computer); [Moving from the classic UI](classic-ui-migration.md) covers what changed and keeping a fork running. The classic UI stays available on this machine at `/classic` for now; its removal will be announced ahead of a later minor release.

**You become the person OpenRig asks.** At Studio's first start, if no person is registered with OpenRig, it registers you as `owner`, by your computer account's full name, and makes you the default person, the one escalations and other unaddressed questions go to. On such an install, questions and notices that reached nobody now wait for you in Needs you.

## What gets better

**Studio comes with OpenRig, and it's on.** Studio needs no separate install or account. `rig daemon start` prints `Studio ready at http://127.0.0.1:<port>`, `rig ui open` opens it (`--print` or `--json` gives the address without opening anything), and the daemon's own address, `http://127.0.0.1:7433` unless you changed `daemon.port`, takes a browser on this computer there too. Home is where the Press and anything waiting on you appear. The Press holds your team's posts, a journal for each workstream and a morning front page. Studio sets it up by itself: within ten minutes of your first team starting, it schedules each team's daily post for 05:00 and a front page for 07:00, in your time zone. A workstream's journal starts once you ask an agent, such as your Advisor, the agent that helps you think through what you want, to set up the workstream. Each post or front page is a turn by one of your agents, on its Claude or Codex account. Needs you holds your team's questions and its seats' permission prompts. Work shows each mission with who is on it. Each agent has a page with its own terminal, and Sign-ins is where you sign this computer's agents in to Claude, Codex, GitHub, Vercel and Tailscale (Claude and Codex sign-ins need Python 3, and GitHub's needs `gh`), and connect 1Password. A later release moves the Claude and Codex sign-ins to Node, so Studio won't need Python 3. Studio comes with three apps: Files opens your teams' folders, Writing is for documents you write and keep in Studio, with their version history, and Terminal's Shell tab is a shell on this computer, which needs `ttyd` installed ([what Studio needs](studio-local-install.md#what-studio-needs)). Studio listens only on this computer: from another machine, forward its port over SSH or put Tailscale Serve in front of it. The terminal dashboard (`rig tui`) is still there.

**Herdr in the browser.** When you open Studio from another computer, **Open all terminals** on the Agents page and an agent page's Herdr button open your team's Herdr session in a browser tab. It needs ttyd and Herdr on the computer that runs OpenRig and a Herdr session that's already running, on Linux and macOS. It works with Herdr's own session locations, the default and named sessions. A Herdr session at a custom `HERDR_SOCKET_PATH` location isn't supported in the browser in this release; using Herdr itself is unchanged. [Local Studio](studio-local-install.md#herdr-in-the-browser-needs-ttyd-and-herdr) has the detail.

**Give the team a goal once.** When you give the Operator a goal that is continuing work, OpenRig's own agents record it as a mission and a slice with `rig scope` and tag the team's tasks with them, and Studio's Work shows a recorded mission as its intent, plan and what was delivered, with who is on it. On a new install the Operator greets you once, in plain words, with its own permission setting and a question about what you'd like to build, and doesn't narrate its startup checks. When work is done, the team's lead gives you the result as a link that opens in Studio; from the viewer, choose Open in Files to see it in Files. Apps can show a local preview of your own project, under Your product. Ask the Operator for standing work, such as a weekday morning digest, and it sets it up as a service with an owner, a runbook and a daily reminder, shown under its project in Work. ([#4823](https://github.com/mvschwarz/openrig/pull/4823))

**Questions and prompts wait for you in one place.** A seat stopped at a permission prompt now reads as waiting on you: its alert is titled "Waiting on the person", the stuck-work check files no stall for its claimed work while the prompt is open, and time spent at a prompt you answered no longer counts toward a stall. A Claude Code permission dialog is read as a permission prompt, not a plain choice. With Studio on, a seat's prompt shows as a card in Needs you, which shows you how to answer. Codex prompts link to the agent's terminal. A question your team sends to the conversation you're working in, outside your team, also shows in Needs you, and the first answer in either place settles it. When a Claude Code seat moves to another account, the new session's permission question now comes to you, and the move waits up to an hour for your answer. If a scheduled reminder can't reach its seat, OpenRig opens one notice about it for the registered person and closes it when a reminder gets through. ([#4806](https://github.com/mvschwarz/openrig/pull/4806), [#4861](https://github.com/mvschwarz/openrig/pull/4861), [#4879](https://github.com/mvschwarz/openrig/pull/4879), [#4778](https://github.com/mvschwarz/openrig/pull/4778))

**New Claude teams start in Auto mode.** A new team on Claude Code, a starter or factory team or one from your own rig spec, starts in Claude Code's Auto mode when you haven't chosen a policy, rules or mode for its seats: Claude decides which actions can proceed, its checks can still block one, and you may still see prompts. Before launch the Operator says so, and telling it "use Manual mode" switches the team, before or after it starts. Where Auto isn't available, the launch says so and uses the earlier defaults. Existing teams and explicit choices keep their settings, and `rig seat set-permissions` now says that a saved mode applies at the seat's next launch. First install explains itself better too: the install script takes `--providers claude` (or `codex`) and passes it to setup, so you can finish with only the provider you use; npm permission errors come with advice that fits them; a fresh Claude seat continues its startup by itself once you sign in; and saying "don't ask about the plugin" early now stops the later offers too. ([#4843](https://github.com/mvschwarz/openrig/pull/4843), [#4864](https://github.com/mvschwarz/openrig/pull/4864), [#4841](https://github.com/mvschwarz/openrig/pull/4841), [#4867](https://github.com/mvschwarz/openrig/pull/4867), [#4844](https://github.com/mvschwarz/openrig/pull/4844))

**A busy daemon does less work.** The daemon maps its database file for reads, caches compiled SQL and pages, and indexes the reads it repeats, so sends, its periodic check for waiting work, queue listings and restores stop walking whole histories. That periodic check now lets other work run between its steps, and Codex seats' token counts and conversations are read far more cheaply. A queue list filtered by tag (`rig queue list --tag`) reads that table of tags instead of every queue item. `rig queue update` and `rig queue block` no longer fail with `database is locked` when another write lands at the same moment. These changes remove specific slow paths; they don't establish that every stall is gone (see Known issues). ([#4842](https://github.com/mvschwarz/openrig/pull/4842), [#4858](https://github.com/mvschwarz/openrig/pull/4858), [#4774](https://github.com/mvschwarz/openrig/pull/4774), [#4779](https://github.com/mvschwarz/openrig/pull/4779), [#4837](https://github.com/mvschwarz/openrig/pull/4837), [#4859](https://github.com/mvschwarz/openrig/pull/4859), [#4924](https://github.com/mvschwarz/openrig/pull/4924), [#4980](https://github.com/mvschwarz/openrig/pull/4980), [#4983](https://github.com/mvschwarz/openrig/pull/4983), [#4865](https://github.com/mvschwarz/openrig/pull/4865), [#5014](https://github.com/mvschwarz/openrig/pull/5014), [#5008](https://github.com/mvschwarz/openrig/pull/5008))

**Teams and seats.** A rig spec can declare periodic reminders in a `watchdogs:` list, which follow the rig through `rig up`, `rig down` and `rig remove`. `rig seat set-env <seat> KEY=VALUE --reason <text>` saves one seat's launch environment for its next launch, and `rig launch <rig> <seat> --snapshot-id <id> --keep-model <model>` brings a seat back on the model it ran. An account move within one runtime keeps the seat's model and effort, and a Claude Code seat keeps running the `claude` it was started with. `rig ps --nodes --json --fields agentSummary,label` shows what each agent is for, from its agent spec's `summary`, and its readable name. Starting a team now warns about each Claude seat whose profile leaves out the `openrig-core` plugin, which carries OpenRig's skills, and gives the line to add; the seat still starts as written. `rig context work-install --deliver` now also prints the starting context of the System World and your project's worlds; a project world with no starting profile is printed whole, while the System World's large capability map is named with the command that loads it. After a compaction, a seat gets back a short summary of its work first: its project's intent, context and skills and, for a workflow step, the step and the command that closes it (`rig queue whoami --workflow-packets` lists those steps). Claude Code replaces hook output over 10,000 characters with a short preview, so a Claude Code seat's restore and refocus text now stays within that limit, and longer text is saved whole to a file the seat can read without a permission prompt. ([#4706](https://github.com/mvschwarz/openrig/pull/4706), [#4793](https://github.com/mvschwarz/openrig/pull/4793), [#4792](https://github.com/mvschwarz/openrig/pull/4792), [#4797](https://github.com/mvschwarz/openrig/pull/4797), [#4808](https://github.com/mvschwarz/openrig/pull/4808), [#4854](https://github.com/mvschwarz/openrig/pull/4854), [#4967](https://github.com/mvschwarz/openrig/pull/4967))

**Paired machines and networks.** A laptop paired with a team's machine (`rig host pair`) can collect the tasks staged for it with `rig queue pull` over the pairing, without SSH access. A file in a paired machine's `files.allowlist` folders can now be saved over the pairing, not only read. A conflicting change comes back as a conflict, a save whose answer was lost says so rather than reporting it unsaved, and where that machine's `files.studio_socket` setting names its Studio's Files service, a save to a folder whose history Studio keeps is recorded in that history, under the person who made it. Reading a paired machine's missions over HTTP with `?host=` now also covers their slice lists, slice progress and execution views. A checked send (an HTTP send naming the conversation it expects and a delivery ID) is typed at most once per ID, and can now go to a seat on a paired machine; see Known issues. `rig host dial-home` says what linking needs before it dials, and why a pairing was refused. On an OpenRig network (`rig network connect`), an agent can send a request to another team, end its turn and be woken when the outcome is recorded; a seat's answer goes back at once, and new work is looked for about every 10 seconds. For a daemon behind an optional sign-in door, reached with a `--headers-file`, an expired pass now says so in `rig start`, `rig daemon status`, `rig stream watch` and `rig chatroom watch`. ([#4838](https://github.com/mvschwarz/openrig/pull/4838), [#4882](https://github.com/mvschwarz/openrig/pull/4882), [#4968](https://github.com/mvschwarz/openrig/pull/4968), [#4970](https://github.com/mvschwarz/openrig/pull/4970), [#4896](https://github.com/mvschwarz/openrig/pull/4896))

**Native Windows (experimental).** PohpeDJH and dajiaohuang extended the psmux path: OMP (its RPC runner and terminal UI) and Pi seats start natively, `rig terminal open` opens views in Windows Terminal, and `rig file copy` copies local files and, over SFTP, remote ones. The daemon starts for an account whose TEMP folder has characters the system code page can't spell, such as a Chinese user name on English Windows, and the recovery commands OpenRig prints are PowerShell commands. A Windows runner now runs the Windows-only tests on pull requests. Native Windows remains experimental and was not part of our release testing. ([#4791](https://github.com/mvschwarz/openrig/pull/4791), [#4832](https://github.com/mvschwarz/openrig/pull/4832), [#4831](https://github.com/mvschwarz/openrig/pull/4831), [#4782](https://github.com/mvschwarz/openrig/pull/4782), [#4789](https://github.com/mvschwarz/openrig/pull/4789), [#4911](https://github.com/mvschwarz/openrig/pull/4911), [#4850](https://github.com/mvschwarz/openrig/pull/4850), [#4846](https://github.com/mvschwarz/openrig/pull/4846))

**Also,** fixes across the TUI, `rig stream watch`, `rig chatroom wait`, `rig up`, `rig attach` and `rig restore-packet validate`; Rex and Herdr views come back after their app restarts ([#4893](https://github.com/mvschwarz/openrig/pull/4893), [#4979](https://github.com/mvschwarz/openrig/pull/4979)); Codex seats launched into a shell pane take wakes again ([#4747](https://github.com/mvschwarz/openrig/pull/4747)); an opt-in setting delays a Claude seat's automatic compaction while someone is talking to it ([#4876](https://github.com/mvschwarz/openrig/pull/4876)), `retention.recaps_keep` limits kept recaps ([#4690](https://github.com/mvschwarz/openrig/pull/4690)), and the cooldown after a restore survives a daemon restart ([#4845](https://github.com/mvschwarz/openrig/pull/4845)); `rig seat set-resume-token` works for resumable community harnesses ([#4647](https://github.com/mvschwarz/openrig/pull/4647)); and `GET /api/scopes` with `selection=1` returns the SDLC components each mission and slice uses, as workflow guidance resolves them. The [comparison with 0.7.32](https://github.com/mvschwarz/openrig/compare/v0.7.32...v0.8.0) has the full list.

## Behaviour that changed

- **The web UI is on by default** (see Before you upgrade). A browser on this computer that opens the daemon's address goes to Studio. The daemon still serves the older web UI, but only to a browser on this computer: one on another machine that reaches the daemon (over Tailscale, say) no longer gets it, unless it comes through a proxy or tunnel on this computer that adds no forwarding header, such as an SSH port forward. It's now the classic UI, at `/classic/` on the daemon's port, and `rig ui open --classic` opens it. From another machine, `/classic/` answers 403 and other pages answer 404, each with a line that says where to go instead. `rig config set ui.enabled false` and a daemon restart turn both off.
- **`rig daemon start` waits for Studio,** up to two minutes. If Studio fails or isn't ready in that time, it prints `Core is running, but Studio …` with the reason, and a command to run when it has one, and exits with status 1 while the daemon keeps running.
- **Claude permission modes for new seats:** new Claude Code teams start in Auto, as above ([#4843](https://github.com/mvschwarz/openrig/pull/4843)). The Operator and other kernel agents of a new install start on Claude Code with no permission flag, so Claude Code's own setting decides: a `defaultMode` in your Claude settings, else Auto where it's available, else Manual. Seats created before 0.8.0, the kernel's included, keep the `acceptEdits` launch they had.
- **The Press:** a team's Claude seats on the team's default permissions may run the bundled `digests` script's draft and write commands without asking, so its posts don't wait on you.
- **The Operator after an upgrade:** when the guidance the Operator runs with has changed, OpenRig tells it once, as a task from OpenRig, so it reads the new guidance. Your earlier choices stand.
- **Claude Code's session survey:** Claude seats OpenRig starts run with `CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY=1`. To keep the survey, set that variable to `0` in a rig spec's `env:`, with `rig up --env`, or in the daemon's environment. ([#4927](https://github.com/mvschwarz/openrig/pull/4927))
- **Snapshots:** the automatic snapshots taken at startup and before each restore now keep the newest 10 of each kind per rig, plus the newest usable one; older ones are removed at that rig's next capture of the kind. ([#4885](https://github.com/mvschwarz/openrig/pull/4885))
- **Refused workflow operations:** a refused `rig workflow abort`, `route`, `project`, `resume` or `revise` on a running workflow now sends one urgent task, to the seat the workflow sends its failed steps to, with why it was refused, the workflow's current state and a next step that state supports; the command prints the same. The same refusal again sends nothing new, and a refusal that only asks you to correct your own request notifies no one.
- **Smaller changes:**
  - a Claude Code seat can read its own project's mission files ([#4852](https://github.com/mvschwarz/openrig/pull/4852)), and the restore and refocus text OpenRig saved for it, without asking;
  - blocking a task on a closed item is refused whatever the item's id, and a blocker that names no local item warns that nothing here will resume the task ([#4880](https://github.com/mvschwarz/openrig/pull/4880));
  - `rig agent validate` follows `wraps:` and fails for a missing base, a version mismatch, an absent profile or a cycle ([#4855](https://github.com/mvschwarz/openrig/pull/4855));
  - reminders that a seat hasn't picked up its work close by themselves once every task they name has ended ([#4929](https://github.com/mvschwarz/openrig/pull/4929));
  - a seat's watchdog jobs move with its work under `rig seat move-work` ([#4707](https://github.com/mvschwarz/openrig/pull/4707));
  - `GET /api/queue/commit-transitions` now also returns verdicts a reviewer recorded over MCP (`identityProvenance` `principal:v1`), with their `identityPrincipal`; check both against your own reviewer policy before counting one as a pass ([#4776](https://github.com/mvschwarz/openrig/pull/4776));
  - `rig network enroll` also sends the name you gave this computer (`host.name`, else the Mac's computer name or Linux's pretty hostname), for the network to show it by; nothing is sent when none is set;
  - a custom database path's missing folder is created, and `rig doctor` checks the actual OpenRig home ([#4904](https://github.com/mvschwarz/openrig/pull/4904));
  - `GET /api/files/read` with `rev`, for a folder whose history Studio doesn't keep, now answers 400 `not_versioned` where it returned the current content;
  - with its database file mapped for reads, a read error on a failing disk or a truncated file can stop the daemon rather than return an I/O error ([#4842](https://github.com/mvschwarz/openrig/pull/4842)).
- **Restore packets:** `rig restore-packet write` now refuses an unknown `--target-runtime` with exit code 2, before it reads the transcript, instead of quietly writing a Claude Code packet. It accepts `claude-code` and `codex`, and leaving the option out still means `claude-code`. Thanks to PohpeDJH (#5075).

## Known issues

- **An account move to a Codex session:** the new session's permission prompts aren't brought to you yet; only a Claude Code successor's are.
- **Which Claude Code a seat runs:** fixed in 0.8.0 ([#4854](https://github.com/mvschwarz/openrig/pull/4854)), except on macOS for a Claude Code that npm runs through Node, whose launcher isn't recorded, so 0.7.32's behaviour can still occur there.
- **An expired sign-in pass on a machine that dials in:** for a request relayed to that machine, the advice names this machine's headers file even when the other machine's pass is the one that expired.
- **A checked send to a machine still on 0.7.32 or earlier:** if the send is repeated under the same delivery ID, that machine types it a second time, though its own record shows one delivery, and the sending machine can't tell. Upgrade both machines before relying on a delivery ID to prevent a second input.
- **Saving a file on a paired machine:** both machines need 0.8.0; with an older one, the save is refused. On a machine whose `files.studio_socket` is set, saves to all its folders, not only Studio's, are refused from its daemon's start until that Studio first answers.
- **A built slice in Work:** Work may show "Paused · No one on this" for a built slice whose proof has not been recorded.
- **A new install's front page:** the front page may leave out a second team's work.
- **Herdr in the browser without ttyd or Herdr:** if either isn't installed on the computer that runs OpenRig, Studio's team view says to set `STUDIO_TEAM_SOCKET` instead of saying what's missing. The daemon log names the missing tool. After installing ttyd and Herdr, restart OpenRig and start a Herdr session.
- **Herdr in the browser on macOS:** if the process Studio runs for Herdr in the browser ends while its ttyd keeps running, Studio stops that ttyd before starting a new one. On macOS, Studio can report that stop as unconfirmed even after ttyd has exited, and then doesn't start a new one, so Herdr in the browser stays unavailable until Studio restarts, for example when you restart OpenRig. Studio uses the same stop when it shuts down, and when its web page restarts after a change to its own settings, such as the people it's set up for, so those can hit the same error if one of Studio's helpers is running a command at that moment. We found those two cases by reading the code and haven't reproduced them or what follows.
- **A queue command that timed out:** a `rig queue` command that gave up waiting for the daemon (it says the outcome is INDETERMINATE, or, for a create, that the row could not be read back) may or may not have been applied. Read the task with `rig queue show <id> --full` before running the command again. A create can be run again with the same `--id` it printed; a note added again without checking may be recorded twice.
- **Creating a task under heavy load:** in release testing under heavy queue load, one task creation waited about 28 seconds and then returned an internal error. It was rolled back, so no task was created, and no task the daemon had acknowledged was lost. The error came from a consistency check in how the daemon records a task and announces it to the rest of OpenRig. A fix to that path is planned for the first 0.8.x update.
- **Home's Needs you count:** after a quiet stretch, Home's Needs you line and the count beside Needs you can show an older count while they refresh, even when Agents already shows an agent waiting at a prompt.
- **What it knows:** Studio shows the notes an agent keeps in its OpenRig seat folder, including `LEARNED.md` and `RECAP.md`. An agent can also save something you tell it in its coding agent's own memory instead, and the view doesn't show that. Release testing saw this once, with a Claude Code seat.
- **Release testing:** Release checks did not cover upgrades managed by launchd, checked sends between two physical computers, a fresh install on macOS, getting started with OpenRig from Codex, Herdr in the browser on macOS, or a full GitHub sign-in from Sign-ins.
- **Carried from 0.7.32:** Codex hook trust under one spelling of the config path; machines that dial in (experimental and off by default); slower mission and slice views; repeated checks of unclaimed work every five minutes; how removing older compaction packets counts; and a daemon that stops answering `/healthz` ([#4489](https://github.com/mvschwarz/openrig/issues/4489)). The 0.7.31 and 0.7.30 items carried there still apply. See the 0.7.32 notes below. 0.7.32's "Typing off over a dial-home link" is fixed ([#4798](https://github.com/mvschwarz/openrig/pull/4798)).

## For the agent doing the upgrade

Run the upgrade in the environment that owns the daemon, keeping the same `OPENRIG_HOME` (legacy `RIGGED_HOME`) if it's set. If the daemon was started with `--db`, or with `OPENRIG_DB` (legacy `RIGGED_DB`) set differently from this shell, replace the `DB=` line below with that database path. Then pass the same `--db "$DB"` to every `rig daemon start`, including recovery: `rig config get db.path` reads this shell's configuration, not the running daemon's.

If systemd or launchd runs the daemon, skip this block and use the manager steps below it.

```sh
DB="$(rig config get db.path)" &&
STOP="$(rig daemon stop)" && printf '%s\n' "$STOP" &&
{ printf '%s\n' "$STOP" | grep -qx 'Daemon stopped' || { echo "The stop wasn't confirmed clean; see below before continuing." >&2; false; }; } &&
BACKUP="$DB.before-0.8.0-$(date -u +%Y%m%dT%H%M%SZ)" &&
{ [ ! -e "$BACKUP" ] || { echo "$BACKUP already exists; keep it and run again." >&2; false; }; } &&
cp "$DB" "$BACKUP" &&
{ [ ! -e "$DB-wal" ] || cp "$DB-wal" "$BACKUP-wal"; } &&
npm install -g @openrig/cli@0.8.0 &&
rig daemon start --db "$DB"
```

A failure stops the commands after it, so fix it before continuing. Back up and install only after `rig daemon stop` prints `Daemon stopped`. If it reports no recorded target or doesn't confirm the stop, make sure the daemon is running on its original home and database, then run the whole block again. `daemon-shutdown.json`, `daemon.log` and `rig context get help` explain an unconfirmed stop.

`rig daemon start` now also waits for Studio. If it prints `Core is running, but Studio …` and exits with status 1, the daemon is running and upgraded: follow the reason and any command it printed, then check that `curl -s http://127.0.0.1:<daemon port>/healthz` reports `studio.state` as `ready`. With the web UI off, it doesn't wait.

If systemd or launchd runs the daemon, stop and start it through that manager instead, so a `Restart=always` or `KeepAlive` setting doesn't start the old daemon again, and don't run `rig daemon start` beside it.

1. First check that stopping the unit keeps the seats running: systemd `KillMode=process`, or launchd `AbandonProcessGroup` set to true. Without that, stopping it ends every seat.
2. Stop the unit and confirm its daemon has exited, and that `daemon-shutdown.json` in that daemon's OpenRig home records this stop with `outcome` `clean`: an exit alone doesn't show the daemon finished its pending work. Then back up the database it opens and its `-wal` file if there is one. Check the unit's start command, service account, working directory and environment, not your interactive shell. For `rig daemon start`, use its `--db` path if supplied; otherwise use the path reported by `rig config get db.path` under those same settings. If the unit starts the daemon directly, use its non-empty `OPENRIG_DB`, then legacy `RIGGED_DB`; if neither names a path, use `openrig.sqlite` in that daemon's OpenRig home. Resolve any relative path from the unit's working directory.
3. Run `npm install -g @openrig/cli@0.8.0` into the npm prefix whose installed files the unit's start command runs, and start the unit again.

A daemon from 0.7.26 or earlier that a manager runs doesn't record itself, so `rig daemon stop` may refuse with `Daemon state is missing`. The `openrig-upgrade` skill walks these steps. The bundled `openrig` plugin is 0.8.0, and `openrig-core` is 0.1.64.

## Credits

Thanks to Artem Yakimenko (Temikus), billbenetti, BrickPhilosopher, dajiaohuang, Dery Ferdika (DeryFerd), Edward Bowie (Kayhusk), foliveirafilho, James B. Shields (Aummadour), JUSHUANGHUI LI (oodadoudou), Leon.C (zichen0116), Mike Schwarz, NIKHILA (Nikhila-Dhevi-R), PohpeDJH, Roberto Campos (cavalcanticampos), Samuel Smith (sn1thy), Shravan Sumanthanan (shravansumanthanan), syn (synscott) and tamikomssi.

---

# What changed in OpenRig 0.7.32

OpenRig 0.7.32 makes a team of coding agents more dependable day to day. Messages and wakes reach seats that 0.7.31 misread, more kinds of stalled work reach someone who can move it, and restores and handovers keep the right conversation. Queue listings and workflow reads do far less work as history grows. Most of the changes come from people using OpenRig. Before you upgrade, note the database migrations, the bundled plugin that replaces its installed copy at the first start, and the inventory a `rig network` enrollment may now share.

## Before you upgrade

To upgrade, stop the daemon, back up its database, install the patch and start the daemon again. The daemon's own stop command leaves your agents running. If systemd or launchd manages it, first check the settings below that keep the manager from stopping the seats too. Don't use `rig down` for the upgrade. The exact commands are under "For the agent doing the upgrade" below.

The first start applies 20 database migrations. They add tables, columns and indexes and change no existing data, though a few build an index over existing queue or usage rows once, which can take a moment on a large database. Going back to 0.7.31 on a migrated database isn't established, so keep the backup.

At the first start, the daemon installs its bundled `openrig-core` plugin 0.1.49 over the installed copy, as it does for every newer version, and keeps the files it replaced under `backups/managed-refresh/` in the OpenRig home. If you edited files in the installed copy, copy your changes back from there. In a Codex home, it's installed only where a Codex seat has selected the plugin, and waits until no Codex seat runs there. The daemon doesn't update the `openrig` plugin in the Claude Code or Codex you're working in, outside your team; its 0.7.32 changes reach you when you update that plugin there.

If this machine is enrolled with `rig network enroll`, then from the first start its daemon asks the network's account site whether your account there lists this machine as your own computer. On a network you own, if the machine is listed that way, about ten seconds after startup the daemon begins sharing its fleet inventory with that account page: the machines in `hosts.yaml` with their rigs, seats, runtimes, states and last activity, refreshed every 5 minutes. To stop, run `rig network sharing <network> off`; this also asks the account to delete what it holds for this machine. There is no documented setting to turn sharing off before the first start, so the first upload may already have happened when you turn it off. With no enrollment, nothing is sent; on a network you don't own, sharing stays off unless you choose `on`. ([#4394](https://github.com/mvschwarz/openrig/pull/4394))

## What gets better

**Messages and wakes reach the right seats.** Sends and wakes reach Claude Code seats whose footer shows the Remote Control hint, or whose finished reply quoted a prompt's numbered choices, and they're never typed into Claude Code's plan approval or AskUserQuestion. Idle Codex 0.169 and later seats stop flapping to working. A Codex seat resumed with `codex resume` keeps receiving sends after its first `/clear`, and a Claude Code seat keeps its identity after `/clear`. ([#4650](https://github.com/mvschwarz/openrig/pull/4650), [#4654](https://github.com/mvschwarz/openrig/pull/4654), [#4656](https://github.com/mvschwarz/openrig/pull/4656), [#4465](https://github.com/mvschwarz/openrig/pull/4465), [#4525](https://github.com/mvschwarz/openrig/pull/4525), [#4587](https://github.com/mvschwarz/openrig/pull/4587))

**Stalled work reaches someone who can move it.** On an install where nobody is registered to answer questions, work left for an agent seat that's gone now sends its sender the usual stuck-work notice instead of sitting silent. Pi and OMP turn failures go to the seat's escalation owner, and `rig ps --nodes` and `rig health` show those seats' recent turn results. `rig seat move-work <source> --to <destination>` moves a seat's open tasks to another seat, and an opt-in wake window (`rig seat set-wake-window <seat> --seconds <1-20>`) lets routine tasks share one wake. A `keep_alive` seat whose agent exited to its shell is relaunched in its own pane. ([#4578](https://github.com/mvschwarz/openrig/pull/4578), [#4434](https://github.com/mvschwarz/openrig/pull/4434), [#4479](https://github.com/mvschwarz/openrig/pull/4479), [#4561](https://github.com/mvschwarz/openrig/pull/4561), [#4613](https://github.com/mvschwarz/openrig/pull/4613))

**Restores and handovers keep the right conversation.** A seat stopped before it ever became ready, for example at Claude Code's workspace-trust prompt, starts fresh with `rig launch` instead of failing to resume. A Claude fork resumes the conversation its hook recorded, and when a fork handover's new fork can't open, the seat keeps its current conversation and process. Moving a seat to a community harness that takes its first input at launch, such as Cursor, passes the handover there. An interrupted kernel restore recovers at the next start. `rig seat restart --rig <rig> --keep-conversation` plans an in-place restart of every Claude Code seat in a rig, and `--apply` runs it one seat at a time. ([#4577](https://github.com/mvschwarz/openrig/pull/4577), [#4727](https://github.com/mvschwarz/openrig/pull/4727), [#4312](https://github.com/mvschwarz/openrig/pull/4312), [#4724](https://github.com/mvschwarz/openrig/pull/4724), [#4567](https://github.com/mvschwarz/openrig/pull/4567), [#4488](https://github.com/mvschwarz/openrig/pull/4488))

**Less work as history grows.** Queue listings, workflow reads and handing work to your team from the conversation you're working in do far less work as history grows, and `rig up` and `rig down` no longer fail with `database is locked`. ([#4668](https://github.com/mvschwarz/openrig/pull/4668), [#4669](https://github.com/mvschwarz/openrig/pull/4669), [#4667](https://github.com/mvschwarz/openrig/pull/4667), [#4679](https://github.com/mvschwarz/openrig/pull/4679), [#4665](https://github.com/mvschwarz/openrig/pull/4665))

**Starting a team.** A new Starter or factory team's lead claims your goal before it writes its roster, so its roster question reaches you where you asked for the work. Codex seats no longer stop at "Hooks need review" when the conversation plugin is installed in the Codex home they share, and the `rigs` skill now shows the whole Exa and Context7 entries for turning them off in Codex. The `rigs` skill also says exactly what each of its commands prints, reads, changes and asks, and the README has a direct install path. Before the commands that start OpenRig, the README now says that OpenRig also starts its operator and other kernel agents, and that their default permissions allow work without asking at every step and can reach beyond your project, with a link to the settings that change them. ([#4745](https://github.com/mvschwarz/openrig/pull/4745), [#4627](https://github.com/mvschwarz/openrig/pull/4627), [#4689](https://github.com/mvschwarz/openrig/pull/4689), [#4751](https://github.com/mvschwarz/openrig/pull/4751))

**Paired machines.** `rig host pair` records the paired machine's own id, so a reply to it routes without `rig host doctor`. Tasks staged for that machine before pairing go with `rig queue staged --push --for <alias>`, each with its own id. A pairing request says who is asking, and an account move within one runtime keeps the seat's own permission choice. Linking a machine the home can't reach (`rig host dial-home`) and an optional sign-in door are new and experimental; see Known issues. ([#4683](https://github.com/mvschwarz/openrig/pull/4683), [#4493](https://github.com/mvschwarz/openrig/pull/4493), [#4744](https://github.com/mvschwarz/openrig/pull/4744), [#4499](https://github.com/mvschwarz/openrig/pull/4499), [#4637](https://github.com/mvschwarz/openrig/pull/4637))

**Native Windows (experimental).** The contributor demonstrated the `starter` rig's Claude Code builder and Codex reviewer completing a queued change under psmux on Windows 10, without WSL. An opt-in installer script sets it up. Native Windows was not part of our release testing. ([#4441](https://github.com/mvschwarz/openrig/pull/4441), [#4710](https://github.com/mvschwarz/openrig/pull/4710))

**Also,** fixes across the TUI, `rig capture`, dotted tmux session names, `rig ui open` on Linux and Slack formatting; `wraps:` lets an agent spec extend a stock one; a rig spec can set `claude_remote_control`; `rig watchdog list`, `show` and `status` no longer show a token or percentage context watch as waiting to bind a transcript ([#4753](https://github.com/mvschwarz/openrig/pull/4753)); and the daemon moves to `@hono/node-server` 1.19.19 and tar 8. Every pull request in this release is listed in the [comparison with 0.7.31](https://github.com/mvschwarz/openrig/compare/v0.7.31...v0.7.32).

## Behaviour that changed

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

## Known issues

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

## For the agent doing the upgrade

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

## Credits

Thanks to Artem Yakimenko (Temikus), billbenetti, Dery Ferdika (DeryFerd), Duc (vanducng), Edward Bowie (Kayhusk), Evgeny Zotov (EZotoff), Hyein Cho (hyein-cbio), James B. Shields (Aummadour), JUSHUANGHUI LI (oodadoudou), Kevin (kevinb361), Leon.C (zichen0116), Mahmoud ElNeMeR (ElNeMeR70), Mike Schwarz, NIKHIL (Nikhi00718), Paul Eipper (lkraider), PohpeDJH, Roberto Campos (cavalcanticampos), Sajjad Pakdamansavoji (SajjadPSavoji), Samuel Smith (sn1thy), Shravan Sumanthanan (shravansumanthanan), syn (synscott), TlME, tomioe, ziadeh and 弹铁蛋 (NieZhuZhu).


---

# What changed in OpenRig 0.7.31

OpenRig 0.7.31 makes it easier to follow work across a team of coding agents. Chats sharing a local MCP connection can now keep their requests and replies separate, and a new command waits for tasks and returns when work is available. You can also ask for a short recap when starting a Claude Code or Codex seat fresh. The queue, the CLI and the TUI get a round of fixes, many of them from people using OpenRig. Before you upgrade, note the three database migrations, and that seats you add to a rig with an assigned Claude account now start on that account.

## Before you upgrade

Upgrading stops the daemon, backs up its database, installs the patch and starts the daemon again. The daemon's own stop command leaves your agents running. If systemd or launchd manages it, first check the settings below that keep the manager from stopping the seats too. Don't use `rig down` for the upgrade. The exact commands are under "For the agent doing the upgrade" below.

The first start applies three database migrations. One records whether an erased queue id belonged to a task or a staged item, and two record how each of a seat's conversations began and when it ended. Going back to 0.7.30 on a migrated database isn't established, so keep the backup. ([#4435](https://github.com/mvschwarz/openrig/pull/4435), [#4487](https://github.com/mvschwarz/openrig/pull/4487))

If a rig has a Claude account assigned with `rig provider assign`, seats you add with `rig add`, `rig expand` or `rig grow` now start on that account, and use it, instead of the default login. A member with its own `claude_token` or an absolute `CLAUDE_CONFIG_DIR` keeps it. ([#4524](https://github.com/mvschwarz/openrig/pull/4524))

## What gets better

**Waiting for work and keeping chats separate.** `rig queue wait` waits for new tasks addressed to its seat, prints them and exits, without claiming them. It can return the same task again if it changes while still pending, even when you pass the previous cursor. When you create a task, OpenRig tells you if its seat is listening, or if nothing can hear it now. Several chats sharing a local MCP connection can each use a separate seat when `OPENRIG_SEATS` names those seats. Each chat selects its seat with `rig_join` and passes the returned handle on its calls. OpenRig's setup guidance now tells your coding agent to offer the optional openrig conversation plugin at a point where you can weigh it, and in Codex before the team's seats start. Codex agents did not consistently make this offer in our setup tests, even after reading the guidance. ([#4507](https://github.com/mvschwarz/openrig/pull/4507), [#4505](https://github.com/mvschwarz/openrig/pull/4505), [#4526](https://github.com/mvschwarz/openrig/pull/4526))

**Continuing a seat's work.** `rig seat launch <seat> --fresh --recap --reason "start over with a recap"` requests a new conversation with a short recap of the seat's earlier saved conversation: its last few exchanges and where its full record is. Add `--stop` if the managed seat is still running. This is a new conversation, not a resume. A program connected to the daemon can list a seat's earlier conversations and read their records. When OpenRig can't prove which process runs in a seat, it now records "unconfirmed" instead of "mismatch", so a running seat no longer looks stopped. Two launch refusal messages have updated guidance. Before a rig's first usable snapshot, OpenRig suggests `rig snapshot <rig>` followed by `rig launch <rig> <seat>`. For a Claude Code seat stopped before it ever became ready, that second command still fails; follow the resulting fresh-start command if the seat was never used. When a session is no longer running and has no recorded conversation id, the hint advises a fresh start rather than waiting for an id. ([#4487](https://github.com/mvschwarz/openrig/pull/4487), [#4517](https://github.com/mvschwarz/openrig/pull/4517), [#4473](https://github.com/mvschwarz/openrig/pull/4473), [#4527](https://github.com/mvschwarz/openrig/pull/4527))

**Stalled work and the queue.** On a large backlog, the stuck-work sweep does its per-task work for at most 200 tasks a pass, oldest first, and reaches the rest in later passes; `queue.stuck_sweep_max_rows_per_pass` changes the cap. A note summary survives when a task's holder resumes it by claiming it, the context watches that follow a seat's transcript keep watching while that file doesn't exist yet, and a staged item stays visible when a task with the same id is erased from 0.7.31 on. For hosts that pull their tasks, pull receivers are listed on their own and a pull resumes only with the same sender. ([#4111](https://github.com/mvschwarz/openrig/pull/4111), [#4508](https://github.com/mvschwarz/openrig/pull/4508), [#4496](https://github.com/mvschwarz/openrig/pull/4496), [#4435](https://github.com/mvschwarz/openrig/pull/4435), [#4481](https://github.com/mvschwarz/openrig/pull/4481))

**Agents' own text.** Prepared text can now come from a file or stdin in `rig send` and `rig broadcast` (`--text-file`), `rig stream emit` (`--body-file`), and these `rig queue` subcommands: `relay-answer` (`--text-file`), `block`, `handoff` and `handoff-and-complete` (`--note-file`), and `unclaim` and `fallback` (`--reason-file`). These file options accept `-` to read stdin. Backticks, `$(...)` and quotes in text read this way stay text. OpenRig's refocus reminder no longer asks the agent to recite its checklist, and after a Codex seat compacts, it points the agent at its project's post-compaction context. For Codex seats, a skill file that can't be read or parsed is named, with the reason. ([#4522](https://github.com/mvschwarz/openrig/pull/4522), [#4531](https://github.com/mvschwarz/openrig/pull/4531), [#4323](https://github.com/mvschwarz/openrig/pull/4323), [#4475](https://github.com/mvschwarz/openrig/pull/4475))

**Machines.** A machine whose daemon sits behind a gateway that needs its own request headers can be reached with `rig host add --headers-file`. ([#4494](https://github.com/mvschwarz/openrig/pull/4494))

**Also,** smaller fixes across the TUI, the queue, `rig chatroom wait`, `rig stream watch`, model and transcript records, and faster workflow validation, and the reference docs now describe 0.7.30's behaviour. Every pull request in this release is listed in the [comparison with 0.7.30](https://github.com/mvschwarz/openrig/compare/v0.7.30...v0.7.31).

## Behaviour that changed

- **Recap on request:** `--fresh --recap` can add text from an available earlier conversation record to a new Claude Code or Codex session. Plain `--fresh` does not add a recap. Seats in execution environments, such as OpenShell, or outside tmux get none. ([#4487](https://github.com/mvschwarz/openrig/pull/4487))
- **Reading your own queue counts as listening:** a seat that read its own queue in the last 2 minutes, even with `rig queue list`, gets no "couldn't wake" finding from the stuck-work sweep; its tasks stay in the sweep's unclaimed check. `rig queue create` prints a `Reachability:` line on stderr when the seat is listening or nothing can reach it, and `rig queue show` on a pending task adds `reachability`. ([#4507](https://github.com/mvschwarz/openrig/pull/4507))
- **A new wait route and MCP tool:** `GET /api/queue/wait` lets a caller name any seat and returns task summaries, never bodies, with the same access as the daemon's other queue reads. `rig_queue_wait` is offered to local MCP clients and to token grants without `--allow`; a grant that lists its tools keeps exactly those. ([#4507](https://github.com/mvschwarz/openrig/pull/4507))
- **Codex plugin install:** the Codex process gets the daemon's environment without OpenRig's credential variables, `OPENRIG_RUN_GRANT_*` and the `bearer_env` names in `hosts.yaml`. ([#4536](https://github.com/mvschwarz/openrig/pull/4536))
- **Pulled tasks:** a saved pull position without a sender id is dropped, so each pulling host's next pull starts once from the first page. ([#4481](https://github.com/mvschwarz/openrig/pull/4481))
- **Paired machines:** removing a machine through the daemon (`POST /api/hosts/remove`) also deletes the token file pairing wrote for it, HTTP machines included, while that file still holds what pairing wrote. Pairing through the daemon now writes a marker beside that file; machines paired before 0.7.31 have none, so their token files stay, and `rig host remove` still removes only the registry entry. ([#4498](https://github.com/mvschwarz/openrig/pull/4498))
- **Claude Code context samples** are filed under the seat's name. After the upgrade, the daemon refreshes the collector a seat's status line runs the first time it checks that seat's context. The seat's old file then stops updating, and `rig ps --nodes` reads the new one once the status line runs again. OpenRig keeps a custom status-line command and does not add its collector; that command may already collect OpenRig samples itself. ([#4528](https://github.com/mvschwarz/openrig/pull/4528))
- **Smaller changes:** a Codex seat's launch, restore or runtime switch warns `seat_skill_not_indexed` once per skill file OpenRig can't read or parse ([#4475](https://github.com/mvschwarz/openrig/pull/4475)); transcript freshness can read older than in 0.7.30, and more truthfully ([#4544](https://github.com/mvschwarz/openrig/pull/4544)); a `rig send` to a seat on another machine now runs `rig send [options] -- <seat> <message>` there ([#4522](https://github.com/mvschwarz/openrig/pull/4522)).
- **Plugin text:** the bundled `openrig-core` plugin is 0.1.48, so an upgrade installs its new refocus reminder and skill text. In a Codex home where a Codex seat is running, that install waits until no Codex seat runs there. The daemon refreshes the `rigs` skill when it starts, if OpenRig installed it. ([#4323](https://github.com/mvschwarz/openrig/pull/4323), [#4522](https://github.com/mvschwarz/openrig/pull/4522), [#4531](https://github.com/mvschwarz/openrig/pull/4531), [#4505](https://github.com/mvschwarz/openrig/pull/4505), [#4526](https://github.com/mvschwarz/openrig/pull/4526))

## Known issues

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

## For the agent doing the upgrade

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

## Credits

Thanks to Dery Ferdika (DeryFerd), Devulapalli Naga Sri Vaishnavi (Vaishnavi220506), Edward Bowie (Kayhusk), Hyein Cho (hyein-cbio), James B. Shields (Aummadour), JUSHUANGHUI LI (oodadoudou), Leon.C (zichen0116), Mike Schwarz, PohpeDJH, Roberto Campos (cavalcanticampos), Samuel Smith (sn1thy) and Shravan Sumanthanan (shravansumanthanan). Thanks also to Adam (adam-nectar), billbenetti and Thomas Mustard (tjmustard), whose reports led to changes here.

---

# What changed in OpenRig 0.7.30

OpenRig 0.7.30 is a patch for people who run a team of coding agents. `rig launch <rig> <seat>` for one seat in a pod now follows the conversation the seat is in now. A fresh launch and a handover also take a restore snapshot, so when that snapshot is taken, a seat in a pod stopped and launched again soon after comes back in its latest conversation; a whole-rig restore or a launch with `--snapshot-id` can still resume the older one (see Known issues). Stopping the daemon with a terminal view open now finishes cleanly, and a daemon start interrupted before a reboot no longer blocks the next one. You can also enroll one OpenRig in several of an account's networks, and a program connected to this daemon can reach a seat's terminal on a paired machine. Known issues says what can still fall short. Behaviour that changed and Known issues matter most to an agent on an install that was just upgraded to 0.7.30.

## Before you upgrade

Upgrading stops the daemon, backs up its database, installs the patch and starts the daemon again. The daemon's own stop command leaves your agents running. If systemd or launchd manages it, first check the settings below that keep the manager from stopping the seats too. Don't use `rig down` for the upgrade. The exact commands are under "For the agent doing the upgrade" below. The first start applies two database migrations: one adds a column for Claude Code's own compaction figure, and one lets an OpenRig hold enrollments in several networks. Going back to 0.7.29 on a migrated database isn't established, so keep the backup. Once this OpenRig has had a second enrollment, even one since removed, a 0.7.29 daemon treats every enrollment as active and refuses `rig network connect` by name (`installation_ambiguous`); connecting with `--hub` still works. ([#4395](https://github.com/mvschwarz/openrig/pull/4395))

OpenRig now sends this machine's name to an account site when it enrolls, and shows it in Slack sender lines. The name is `host.name` if you've set it, otherwise the machine's hostname, or failing that the one rig it runs. If you'd rather not share the hostname, set `host.name` first. ([#4462](https://github.com/mvschwarz/openrig/pull/4462))

## What gets better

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

## Behaviour that changed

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

## Known issues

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

## For the agent doing the upgrade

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

## Credits

Thanks to ANIRUDDHA ADAK (aniruddhaadak80), Claudius (cmgramse), Danny Keane, Devulapalli Naga Sri Vaishnavi, Hyein Cho (hyein-cbio), James B. Shields (Aummadour), Kevin (kevinb361), Leon.C (zichen0116), Mike Schwarz and Roberto Campos. Thanks also to Edward Bowie (Kayhusk), Thomas Mustard (tjmustard) and TlME, whose reports led to changes here.

---

# What changed in OpenRig 0.7.29

OpenRig 0.7.29 is a patch for people who run a team of coding agents. It keeps working on three things 0.7.28 left unfinished: a first useful result in the conversation you're working in, a daemon that answers while your team works, and stalled work reaching someone who can move it. In the change's own comparison, without a CPU limit, a busy daemon answered quick reads sooner while it archived old queue history. A parked task's timer can also be cleared without ending its wait, and a seat that should stay down after a restore says so, with its reason. None of the three is finished: Known issues says what can still fall short. Behaviour that changed and Known issues matter most to an agent on an install that was just upgraded to 0.7.29.

## Before you upgrade

Upgrading stops the daemon, backs up its database, installs the patch and starts the daemon again. Your agents keep running, so don't use `rig down` for it. The exact commands are under "For the agent doing the upgrade" below. The first start applies eight database migrations. They add tables, rebuild an existing table while preserving its rows, and mark every seat that has already had a session as started, so existing seats behave as before. Going back to 0.7.28 on a migrated database isn't established, so keep the backup. If you move a host's whole queue to another machine, upgrade the destination first: an archive that holds a live task and a record that a task with the same id was deleted now uses a format an older importer refuses. ([#4363](https://github.com/mvschwarz/openrig/pull/4363))

## What gets better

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

## Behaviour that changed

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

## Known issues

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

## For the agent doing the upgrade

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

## Credits

Thanks to Danny Keane, Dery Ferdika, Devulapalli Naga Sri Vaishnavi, Edward Bowie (Kayhusk), James B. Shields (Aummadour), JUSHUANGHUI LI, Kevin (kevinb361), Leon.C (zichen0116), Mike Schwarz, Paul Eipper (lkraider), phoenixai (deveryman), PohpeDJH, Roberto Campos, TheoCui (TheoCui-Saulcy), Zach Rodgers and ziadeh. Thanks also to Mark Thompson (sh4i-yurei) and Matthew Tapper, whose reports led to fixes here.

---

# What changed in OpenRig 0.7.28

OpenRig 0.7.28 is a patch for people who run a team of coding agents. When you hand work to a team from the conversation you're working in, OpenRig now tells you when that work has no way back to you, and how to give it one. The CLI now sends a request again when its connection failed before the request could reach the daemon, such as a connection refused while the daemon restarts, and more stalled work reaches a seat that can act on it. None of this is finished: Known issues says what can still fall short. Behaviour that changed and Known issues matter most to an agent on an install that was just upgraded to 0.7.28.

## Before you upgrade

Upgrading stops the daemon, backs up its database, installs the patch and starts the daemon again. Your agents keep running, so don't use `rig down` for it. The exact commands are under "For the agent doing the upgrade" below. The first start applies eight database migrations. They add tables and columns, and rebuild the existing runtime-switch table in place; the queue-origin and pull-receipt tables are new in this release, so a 0.7.27 database gets them created, not rebuilt. Going back to 0.7.27 on a migrated database isn't established, so keep the backup. If you run a gateway relay bridge that accepts only a fixed list of keys, update it before the daemon: relay notifications and questions now also carry `qitemId` and `notificationKey`. ([#4262](https://github.com/mvschwarz/openrig/pull/4262))

## What gets better

**Handing work to a team.** A plain `rig send` to a team seat creates no task and no route back, so the seat can't send you its questions. Its result now says so, and gives the `rig queue create --destination <seat> --return-route auto` command that hands over the same goal with a route back. The note refuses nothing and adds no wake of its own; Known issues says what isn't established. After setup, the `rigs` skill's instructions now tell your coding agent to offer the openrig plugin, which brings the team's replies into the conversation you're working in, as a separate question, and to wait for your answer. In Claude Code 2.1.275 or later, installing it is one `/plugin install` command you approve. The same instructions tell your agent to promise automatic replies only when the app's wait or the plugin can actually bring them. An app started outside a terminal, such as Claude Desktop's Code tab, can now find an OpenRig that isn't on its PATH. ([#4254](https://github.com/mvschwarz/openrig/pull/4254), [#4261](https://github.com/mvschwarz/openrig/pull/4261), [#4242](https://github.com/mvschwarz/openrig/pull/4242), [#4259](https://github.com/mvschwarz/openrig/pull/4259), [#4282](https://github.com/mvschwarz/openrig/pull/4282), [#4207](https://github.com/mvschwarz/openrig/pull/4207), [#4217](https://github.com/mvschwarz/openrig/pull/4217))

**When the daemon is busy.** Regular database checkpoints move to a worker thread. The daemon can still checkpoint on its main thread when the database's write-ahead log reaches its size cap or the worker is unavailable, and heavy disk use can still delay requests. Database calls of 250 ms or more are logged by kind, without their SQL or values. The CLI retries a request that can't have reached the daemon (see Behaviour that changed). Several background checks read less, and `rig send`, `rig queue list` and `rig queue show` load less at start. ([#3958](https://github.com/mvschwarz/openrig/pull/3958), [#4018](https://github.com/mvschwarz/openrig/pull/4018), [#4178](https://github.com/mvschwarz/openrig/pull/4178), [#3516](https://github.com/mvschwarz/openrig/pull/3516), [#4279](https://github.com/mvschwarz/openrig/pull/4279), [#4089](https://github.com/mvschwarz/openrig/pull/4089), [#4211](https://github.com/mvschwarz/openrig/pull/4211))

**Getting stalled work to its owner.** A task stays claimed while its owner prepares for managed compaction, up to the existing 20-minute limit. Reminders and backlog notices no longer go to a seat that runs as a plain terminal, and a note you add to another seat's open task says that it doesn't wake that seat, and how to reach it. A Claude fork handover reports complete only once Claude shows its prompt. A seat declared `restore_policy: relaunch_fresh` stays fresh, and an in-place Codex restart keeps the same agent in the seat, and Codex's working folder. A message to a seat left in tmux copy mode goes through unless someone used that terminal in the last few seconds. ([#4267](https://github.com/mvschwarz/openrig/pull/4267), [#4215](https://github.com/mvschwarz/openrig/pull/4215), [#4216](https://github.com/mvschwarz/openrig/pull/4216), [#4221](https://github.com/mvschwarz/openrig/pull/4221), [#3751](https://github.com/mvschwarz/openrig/pull/3751), [#4234](https://github.com/mvschwarz/openrig/pull/4234), [#4268](https://github.com/mvschwarz/openrig/pull/4268), [#4264](https://github.com/mvschwarz/openrig/pull/4264), [#4276](https://github.com/mvschwarz/openrig/pull/4276))

**Also new.** `rig queue create --blocked-on <blocker> --wake-after <duration>` creates a task that already waits on a named blocker, with a timer that wakes it. `rig specs refresh` copies a spec added with `rig specs add` again from its source. A host no team daemon can reach, such as a laptop, can opt in to pull its queue tasks over SSH. `rig auth save` takes `--codex-home` and `--host`, to save a Codex login in a named home or on another registered machine. A RigSpec member can set `runtime: omp-tui` for an Oh My Pi seat you watch and steer in OMP's own screen. It's new in 0.7.28 and hasn't been tested with OMP itself yet, so try it on a test rig first. ([#3485](https://github.com/mvschwarz/openrig/pull/3485), [#4226](https://github.com/mvschwarz/openrig/pull/4226), [#4235](https://github.com/mvschwarz/openrig/pull/4235), [#4321](https://github.com/mvschwarz/openrig/pull/4321), [#4344](https://github.com/mvschwarz/openrig/pull/4344), [#3496](https://github.com/mvschwarz/openrig/pull/3496))

There are also fixes across the TUI, Herdr and Orca terminals, Slack threads, Claude model and usage checks, and help and setup guidance. The [changelog](https://github.com/mvschwarz/openrig/blob/v0.7.28/CHANGELOG.md#0728) lists every change with its pull request.

## Behaviour that changed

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

## Known issues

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

## For the agent doing the upgrade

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

## Credits

Thanks to Aniruddha Adak, billbenetti, brunobenetti-seazone, cmgramse, Danny Keane, Dery Ferdika, Devulapalli Naga Sri Vaishnavi, Edward Bowie (Kayhusk), Evgeny Zotov, Faried Safeyeddine, Hyein Cho, James B. Shields (Aummadour), Jung Jin Hyuk (salbang), JUSHUANGHUI LI, Leon.C (zichen0116), Mike Schwarz, NIKHILA (Nikhila-Dhevi-R), Patrick Baron, phoenixai (deveryman), Roberto Campos, Shravan Sumanthanan, TlME, tomioe, Zach Rodgers, ziadeh and 弹铁蛋 (NieZhuZhu), and to Daniel Svennberg (dansv59), whose diagnosis led to a fix here.

---

# What changed in OpenRig 0.7.27

This note is for an agent on an install that was just upgraded to 0.7.27.
OpenRig 0.7.27 is a patch aimed at three things, building on 0.7.26: a person's first team getting to a useful result in their own Claude Code or Codex conversation, a busy daemon that keeps answering, and stalled work reaching an owner who can act on it first. Known issues says what can still fall short. Seat pools now run: if you gave any rig member a `pool` block, read "Before you upgrade" first.

## Before you upgrade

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

## Your first team, from your own conversation

When a seat creates a task for part of its work without naming a route, the task now takes the route of the work the seat has in progress, so that part's permission prompts and result come back to your conversation; a seat's own address is never inherited, and when a seat names itself as the route while holding your conversation's work, `rig queue create` says so in a note. A permission ask that reaches your conversation now guides your agent to decide an action that an instruction you already gave clearly covers, recording your earlier words and telling you afterwards, and to read "stop asking" for what you mean: decide routine work under your words, offer `rig seat set-permissions` for the seat's later launches, or pause the work. ([#4168](https://github.com/mvschwarz/openrig/pull/4168), [#4167](https://github.com/mvschwarz/openrig/pull/4167))

A message from your conversation's OpenRig address now ends with a reply line a seat can use, `rig queue create --destination <your address> … --verify`, instead of a `rig send` that can't reach a conversation, and a reply hint to a person also says how to ask them to decide. Work for a conversation that named itself as its route reads as waiting for that conversation (`awaiting-pickup:`), not as a broken address, and the stuck-work sweep waits for the conversation's own read instead of filing recovery work. Recovery work the sweep does file keeps the stalled work's route. ([#4141](https://github.com/mvschwarz/openrig/pull/4141), [#4174](https://github.com/mvschwarz/openrig/pull/4174), [#4171](https://github.com/mvschwarz/openrig/pull/4171), [#4163](https://github.com/mvschwarz/openrig/pull/4163), [#4145](https://github.com/mvschwarz/openrig/pull/4145))

When you answer one of your team's questions in your own conversation, the seat that asked now gets your answer: its work parked on that question is released, and otherwise your answer and your exact words come back to it as a new task, so it can carry on. Permission and pairing prompts work as before. ([#4212](https://github.com/mvschwarz/openrig/pull/4212))

A Codex seat stopped at Codex's command approval reads as a permission prompt in `rig ps --nodes` and `rig seat status`, a `rig send` to it is refused instead of landing in the approval, and when its work came from your conversation, each new approval reaches you as its own task. A seat that handed its routed work on in the last 60 minutes sends its prompts to that work's route. When a seat's permission prompt is answered in its own terminal while OpenRig is still recording it, or the record's response is lost, the openrig-core plugin withdraws the question from your conversation instead of leaving one the seat no longer has. ([#4122](https://github.com/mvschwarz/openrig/pull/4122), [#4147](https://github.com/mvschwarz/openrig/pull/4147), [#4153](https://github.com/mvschwarz/openrig/pull/4153))

The front door's instructions (`rig mcp serve --front-door`) now fit in the 4,096 characters Claude Code shows a model, with the check for waiting items first. Before you agree to a Claude Desktop scheduled check, your agent mentions that Desktop turns on phone notifications for scheduled tasks by default. In Claude Code, the openrig plugin reads Claude Desktop's MCP settings once, on a chat's first prompt; when Desktop also runs an OpenRig server, it tells your agent that the team's questions about work handed over through that server don't come back into the chat by themselves, and that work handed over with the plugin's own tools does bring them back. In your own Codex conversation, the plugin's chat wake recovers on your next message after a Codex server restart; there is no on-screen sign of recovery before that message. ([#4164](https://github.com/mvschwarz/openrig/pull/4164), [#4131](https://github.com/mvschwarz/openrig/pull/4131), [#4160](https://github.com/mvschwarz/openrig/pull/4160), [#4155](https://github.com/mvschwarz/openrig/pull/4155))

A message typed to a Claude Code seat counts as sent only when Claude reports taking it. If OpenRig's own text is still in the box, it presses Enter again, at most twice, and `rig send` says `Typed into <seat>, unconfirmed` when it can't confirm. On a Claude seat that uses the opt-in hook bridge, a message that waits during your turn is delivered at the turn's end even when the bridge's waiter reaches its own deadline mid-turn, instead of being typed into the running turn. The `rigs` skill is shorter and starts from its principles, an agent that just added it is told to read the file (Claude Code doesn't list a skills folder made after the session started), and `rig setup` ends with a reminder for the installing agent. ([#4121](https://github.com/mvschwarz/openrig/pull/4121), [#4185](https://github.com/mvschwarz/openrig/pull/4185), [#4123](https://github.com/mvschwarz/openrig/pull/4123))

## A busy daemon keeps answering

`rig ps` looks up each seat's address once per read, and each lookup is cheaper. The start-up and daily retention sweep archives in short steps, so the daemon answers other requests while it runs, and a queue event refreshes only the waits blocked on its own task. The context collector leaves an identical copy of its script alone instead of rewriting it on every check, so a repository that tracks it stays clean. Runners redial the daemon with a growing, randomised delay, and the daemon sends a keepalive on their idle streams. `rig ps --nodes` exits 3 when it couldn't read some rig's seats, and `--json` names the rigs it skipped. ([#4150](https://github.com/mvschwarz/openrig/pull/4150), [#4154](https://github.com/mvschwarz/openrig/pull/4154), [#4151](https://github.com/mvschwarz/openrig/pull/4151), [#4170](https://github.com/mvschwarz/openrig/pull/4170), [#4175](https://github.com/mvschwarz/openrig/pull/4175), [#4130](https://github.com/mvschwarz/openrig/pull/4130))

## Stalled work reaches its owner first

A stall finding on claimed work now goes to the work's owner first. If the owner doesn't answer within 30 minutes (or twice `queue.wake_retry_interval_seconds`, when that's longer), it moves once to the owner's orchestrator. The finding says that a note, park, handoff or close on the task answers it. A seat that keeps reading its own queue, when OpenRig can't see its activity, isn't raised as stalled while it does. Work sent to a seat stopped on purpose says it waits in that seat's queue, and recovery keeps the reason the seat was stopped. ([#4144](https://github.com/mvschwarz/openrig/pull/4144), [#4162](https://github.com/mvschwarz/openrig/pull/4162), [#4133](https://github.com/mvschwarz/openrig/pull/4133))

## Seats, the daemon and seat pools

A Claude seat continued with its conversation (a restart that keeps it, or a provider switch) gets OpenRig's restore Read grants too. A seat whose `claude` launcher adds `--setting-sources`, or `--disallowedTools` with plain tool names, keeps a verified identity. `rig fork` carries the source seat's effort, advisor, launch wrapper, process limits and environment, and for Claude its MCP and status-line settings. A community harness that takes its startup text as its first input gets every startup text file, up to 100 KiB. ([#4109](https://github.com/mvschwarz/openrig/pull/4109), [#4129](https://github.com/mvschwarz/openrig/pull/4129), [#4126](https://github.com/mvschwarz/openrig/pull/4126), [#4118](https://github.com/mvschwarz/openrig/pull/4118), [#3562](https://github.com/mvschwarz/openrig/pull/3562))

A daemon that systemd or launchd runs records itself, so `rig daemon stop`, `rig status` and `rig crash-cart` see it, and on a held port it exits 69 before opening its database; getting-started gives a sample unit and agent. `rig daemon start` and `rig daemon status` say which bearer checks the running daemon started with. `rig doctor` checks only the runtimes you chose with `rig setup --providers`, and with no choice recorded it skips a runtime that isn't installed when the other one is. ([#4114](https://github.com/mvschwarz/openrig/pull/4114), [#4183](https://github.com/mvschwarz/openrig/pull/4183), [#4182](https://github.com/mvschwarz/openrig/pull/4182))

Seat pools run, as "Before you upgrade" says. If a pool agent was still starting when you ran `rig down`, it's stopped once it's up, `rig up` waits for the pool's calls still in flight after a `rig down`, and a `rig up --existing` of the rig the daemon starts by itself joins the start-up restore that kept a drained pool agent down. ([#4152](https://github.com/mvschwarz/openrig/pull/4152), [#4095](https://github.com/mvschwarz/openrig/pull/4095), [#4140](https://github.com/mvschwarz/openrig/pull/4140), [#4159](https://github.com/mvschwarz/openrig/pull/4159), [#4176](https://github.com/mvschwarz/openrig/pull/4176))

Also: `rig status`, `rig daemon start` and `rig terminal` say to read a waiting seat with `rig capture` and, when its ask is in your queue, answer it with `rig seat decide-permission`; an MCP task create whose id already exists says nothing new was created; a watchdog job OpenRig can't use is logged once, with its repair, not on every pass; `rig ask --wake` reports a timed-out wake as a timeout and names the seat's own Claude home; `rig workflow project --next-owner` is honoured for steps that depend on others; the TUI's execution view shows a working slice as working, with what it waits on; agent images refuse a name that resolves to the library root itself, through a link or, on Windows, in another letter case; the bundle install record keeps every entry after a partial line; a Pi seat's usage reads unknown, not current, for an undated sample; `rig context source update` explains a branch with no upstream; `rig workflow run` and `watch` use the sandbox proxy; `rig workspace` errors print as JSON with `--json`; `rig file copy dir/.` copies the folder's contents; faster TUI rows and name completion; help and reference corrections; and steadier tests. ([#4177](https://github.com/mvschwarz/openrig/pull/4177), [#4131](https://github.com/mvschwarz/openrig/pull/4131), [#4138](https://github.com/mvschwarz/openrig/pull/4138), [#4128](https://github.com/mvschwarz/openrig/pull/4128), [#3875](https://github.com/mvschwarz/openrig/pull/3875), [#4124](https://github.com/mvschwarz/openrig/pull/4124), [#4143](https://github.com/mvschwarz/openrig/pull/4143), [#4179](https://github.com/mvschwarz/openrig/pull/4179), [#4180](https://github.com/mvschwarz/openrig/pull/4180), [#4189](https://github.com/mvschwarz/openrig/pull/4189), [#4190](https://github.com/mvschwarz/openrig/pull/4190), [#4188](https://github.com/mvschwarz/openrig/pull/4188), [#4193](https://github.com/mvschwarz/openrig/pull/4193), [#4192](https://github.com/mvschwarz/openrig/pull/4192), [#4191](https://github.com/mvschwarz/openrig/pull/4191), [#4038](https://github.com/mvschwarz/openrig/pull/4038), [#4125](https://github.com/mvschwarz/openrig/pull/4125), [#4161](https://github.com/mvschwarz/openrig/pull/4161), [#4157](https://github.com/mvschwarz/openrig/pull/4157), [#4132](https://github.com/mvschwarz/openrig/pull/4132), [#4134](https://github.com/mvschwarz/openrig/pull/4134), [#4135](https://github.com/mvschwarz/openrig/pull/4135), [#4137](https://github.com/mvschwarz/openrig/pull/4137), [#4136](https://github.com/mvschwarz/openrig/pull/4136), [#4139](https://github.com/mvschwarz/openrig/pull/4139), [#4146](https://github.com/mvschwarz/openrig/pull/4146), [#4149](https://github.com/mvschwarz/openrig/pull/4149), [#4156](https://github.com/mvschwarz/openrig/pull/4156), [#4148](https://github.com/mvschwarz/openrig/pull/4148), [#4142](https://github.com/mvschwarz/openrig/pull/4142), [#4169](https://github.com/mvschwarz/openrig/pull/4169), [#4186](https://github.com/mvschwarz/openrig/pull/4186))

## Behaviour that changed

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

## Known issues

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

## Credits

Thanks to Danny Keane, Dery Ferdika, Evgeny Zotov, JUSHUANGHUI LI, Mike Schwarz, Nash Aschenbath, NIKHIL (Nikhi00718), NIKHILA (Nikhila-Dhevi-R), Samuel Smith, Zach Rodgers and billbenetti, and to adam-nectar, bobbiejaxn, haichongfu and sh4i-yurei, whose reports and traces led to fixes here.

---

# What changed in OpenRig 0.7.26

This note is for an agent on an install that was just upgraded to 0.7.26.
OpenRig 0.7.26 is a patch with two aims: a person's first OpenRig team gets to its first useful result in their own Claude Code or Codex conversation, and a busy daemon keeps answering. The openrig plugin can bring team questions and results into your own Claude Code conversation; in Codex, your agent can read results sent to your conversation's address. Some questions and results still fail to reach you; see Known issues. A new Claude Code seat that runs Claude's activity hooks no longer reads ready while its startup prompt sits unsent, and the daemon no longer stays stalled while native runners read their receipts.

## Before you upgrade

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

## Your first team, from your own conversation

The `rigs` skill walks a first user's journey in order. Its one background wait keeps running beside the plugin's hooks; after the person says yes, their Claude Code installs the plugin itself, and a Codex conversation is given `codex resume <id>` to trust its hooks. The team's lead hands work over as tasks, the operator asks you through your conversation's own route, and the team's guidance has a new task carry its own route instead of picking up another task's. ([#4098](https://github.com/mvschwarz/openrig/pull/4098), [#4108](https://github.com/mvschwarz/openrig/pull/4108))

`rig doctor` checks whether `rig` can be found the way apps started outside a terminal find it (a desktop app, for one) and gives the exact line to add to your shell profile; `rig setup` lists that warning at its end. Work sent to your conversation's own address reads as `conversation`, waiting for the conversation to read it, not "No live seat by this name". `rig setup --router-line yes|no` saves just that answer, and setup explains when its default bind adds this machine's Tailscale address. ([#4097](https://github.com/mvschwarz/openrig/pull/4097), [#4119](https://github.com/mvschwarz/openrig/pull/4119), [#4094](https://github.com/mvschwarz/openrig/pull/4094))

A new Claude Code seat that runs Claude's activity hooks counts its startup prompt as sent only when Claude reports taking it; otherwise it presses Enter again only while the exact prompt is still staged, or says the submission is unverified. ([#4096](https://github.com/mvschwarz/openrig/pull/4096), [#4100](https://github.com/mvschwarz/openrig/pull/4100))

## A busy daemon keeps answering

Native runners' receipt reads use an index, so the daemon keeps answering other requests while runners read them. A large backlog of receipts for running runners can still hold it for several seconds when it first arrives. A `--json` command whose request to the daemon fails says which failure it was. The watchdog and parked-owner passes, and the reads of many Codex homes, let other requests run in between; queue reads that need only a row's existence or state skip the waiting work, and the stuck-work sweep loads the people registry once per pass. `rig queue list` and `rig queue show` are faster again: most of 0.7.25's slowdown is gone, though some reads are still slightly slower than on 0.7.24. ([#4106](https://github.com/mvschwarz/openrig/pull/4106), [#4065](https://github.com/mvschwarz/openrig/pull/4065), [#4083](https://github.com/mvschwarz/openrig/pull/4083), [#4115](https://github.com/mvschwarz/openrig/pull/4115), [#4092](https://github.com/mvschwarz/openrig/pull/4092), [#4080](https://github.com/mvschwarz/openrig/pull/4080))

## Seats, permissions and restore

A Claude seat in a managed restore no longer stops at a Read prompt for its work and topology files (`SPEC.md`, `NOTES.md`, `PROGRESS.md`, `LEARNED.md`, its recap and restore maps) once it's launched on 0.7.26 (see Known issues for a seat already running), and the team permission hook no longer asks about read-only forms such as `rig compact --state`, `--plan` and `--dry-run`. A Claude seat's permission rules can include `ask` beside `allow` and `deny`, kept on every kind of launch; a relaunch that keeps the conversation sends the seat's recorded rules, and a rule you cleared stays cleared. `rig seat set-startup-text <seat>` shows, previews and changes one seat's saved startup text without relaunching it. ([#4104](https://github.com/mvschwarz/openrig/pull/4104), [#4073](https://github.com/mvschwarz/openrig/pull/4073), [#3848](https://github.com/mvschwarz/openrig/pull/3848))

A handoff to a seat where a person is typing no longer arrives about a minute after they press Enter, and a draft-aware Claude seat submits managed compaction requests instead of leaving them pasted. A compaction notice shows one attempt count. A Pi seat moved with `rig seat set-cwd` resumes the same conversation in its new folder. A community harness seat whose agent has exited reads `agent not verified` in `rig ps --nodes` and `rig seat status`. With automatic idle stop on, an open "Team seats and edges recorded" notice no longer holds a seat's idle timer. A seat's Herdr tile waits for its tmux session after a reboot, and `rig export` keeps a member's `compaction_strategy`, `mechanic` and `cold_start`. After `rig provider switch --token-file`, `tokenApplied` says whether the token was applied as Claude started (`null` when OpenRig can't tell), and the help says what each value means. ([#4041](https://github.com/mvschwarz/openrig/pull/4041), [#4086](https://github.com/mvschwarz/openrig/pull/4086), [#4103](https://github.com/mvschwarz/openrig/pull/4103), [#3902](https://github.com/mvschwarz/openrig/pull/3902), [#4067](https://github.com/mvschwarz/openrig/pull/4067), [#4078](https://github.com/mvschwarz/openrig/pull/4078), [#4088](https://github.com/mvschwarz/openrig/pull/4088), [#4116](https://github.com/mvschwarz/openrig/pull/4116), [#4107](https://github.com/mvschwarz/openrig/pull/4107), [#4105](https://github.com/mvschwarz/openrig/pull/4105), [#4120](https://github.com/mvschwarz/openrig/pull/4120))

## Daemon start, projects and accounts

If `rig daemon start` ran out of its readiness wait while the daemon was still starting, the next `rig daemon start` finishes that start instead of refusing. `rig crash-cart` keeps a live or uncertain start reading unverified, and `rig daemon status` agrees with it after a start a reboot interrupted. A member's `cwd` in a rig spec or bundle can name a registered project (`cwd: "${project:demo}/services/api"`). `rig auth sign-out` removes one person's Codex login files from one Codex home; it's local cleanup and doesn't revoke anything at OpenAI. ([#4081](https://github.com/mvschwarz/openrig/pull/4081), [#4090](https://github.com/mvschwarz/openrig/pull/4090), [#4077](https://github.com/mvschwarz/openrig/pull/4077), [#3954](https://github.com/mvschwarz/openrig/pull/3954), [#4091](https://github.com/mvschwarz/openrig/pull/4091))

Experimental and unsupported, as before: smaller `rig network` and seat-pool pieces; nothing arms a pool yet. ([#4066](https://github.com/mvschwarz/openrig/pull/4066), [#4068](https://github.com/mvschwarz/openrig/pull/4068), [#4079](https://github.com/mvschwarz/openrig/pull/4079), [#3963](https://github.com/mvschwarz/openrig/pull/3963), [#4069](https://github.com/mvschwarz/openrig/pull/4069), [#4070](https://github.com/mvschwarz/openrig/pull/4070), [#4071](https://github.com/mvschwarz/openrig/pull/4071))

Also: help and docs corrections, a package without Python caches that declares a dependency it was missing, and steadier tests. ([#4074](https://github.com/mvschwarz/openrig/pull/4074), [#4082](https://github.com/mvschwarz/openrig/pull/4082), [#4112](https://github.com/mvschwarz/openrig/pull/4112), [#4113](https://github.com/mvschwarz/openrig/pull/4113), [#4056](https://github.com/mvschwarz/openrig/pull/4056), [#3889](https://github.com/mvschwarz/openrig/pull/3889), [#4110](https://github.com/mvschwarz/openrig/pull/4110), [#4087](https://github.com/mvschwarz/openrig/pull/4087), [#3890](https://github.com/mvschwarz/openrig/pull/3890), [#3891](https://github.com/mvschwarz/openrig/pull/3891), [#4102](https://github.com/mvschwarz/openrig/pull/4102))

## Behaviour that changed

- The default scoped launch no longer inherits the daemon's Slack tokens, its notification target, or host bearer variables named by a readable, parseable `hosts.yaml`; see "Before you upgrade". ([#4076](https://github.com/mvschwarz/openrig/pull/4076))
- A `--json` command whose request to the daemon fails prints one coded error, `{"ok":false,"error":{…}}`. When the daemon is already known to be stopped, `rig ps --json` now prints that error on stdout, where it printed nothing; most other commands print the reason on stderr and exit 1. ([#4106](https://github.com/mvschwarz/openrig/pull/4106))
- An older OpenRig refuses to launch a seat whose rules include `ask`; before downgrading, record that seat's rules without `ask`. ([#4073](https://github.com/mvschwarz/openrig/pull/4073))
- Installing an agent image refuses a name that would put its folder outside the chosen library root. ([#4040](https://github.com/mvschwarz/openrig/pull/4040))
- With the web UI turned off, the daemon still accepts terminal WebSocket connections, under the usual terminal token and origin rules. ([#4075](https://github.com/mvschwarz/openrig/pull/4075))

Correction to 0.7.24's notes: after `rig provider switch --token-file`, OpenRig shows the token's label and whether it was applied. Claude doesn't report which account a token belongs to, so that account isn't verified.

## Known issues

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

## Credits

Thanks to Dery Ferdika, Evgeny Zotov, Faried Safeyeddine, Mike Schwarz, NIKHIL, Shravan Sumanthanan, billbenetti and dajiaohuang, and to bobbiejaxn for diagnosing the busy-daemon stall ([#4101](https://github.com/mvschwarz/openrig/issues/4101)).

## What changed in OpenRig 0.7.25

This note is for an agent on an install that was just upgraded to 0.7.25.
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

## What changed in OpenRig 0.7.24

This note is for an agent on an install that was just upgraded to 0.7.24.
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

- A team Claude Code seat running `rig seat decide-permission` now asks its person first by default, as `rig seat set-permissions` does, so the command doesn't approve that seat's own waiting tool call without its person. ([#3969](https://github.com/mvschwarz/openrig/pull/3969))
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

## What changed in OpenRig 0.7.23

This note is for an agent on an install that was just upgraded to 0.7.23.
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

## What changed in OpenRig 0.7.22

This note is for an agent on an install that was just upgraded to 0.7.22.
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

## What changed in OpenRig 0.7.21

This note is for an agent on an install that was just upgraded to 0.7.21.
OpenRig 0.7.21 is a patch of ordinary team fixes. An agent can find a team's declared entry point when the team has no single lead. The daemon narrows one source of stalls when reading a mission's execution view. A seat pool's agents stay out of exports, and a bad pool block is named where you will see it. A Pi seat's posted usage feeds the context lane. It also fixes a run of smaller daemon, CLI, terminal, scope and skill problems.

## Before you upgrade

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

## Teams and a person's agent

A roster entry can declare `lead_of`, a team name. When the daemon names no single lead for a rig (no `delegates_to` root, several, or one without a session) and exactly one entry in the rig declares a team, `rig_team` reports that entry as the rig's lead, marked declared, with its team and a note that it is that team's entry point and doesn't manage the network or its other participants. Two or more declarations give no lead, and the note names them; the same seat and team declared in two rosters counts once, and one seat declaring two teams counts as two. This tells an agent where to hand a team's work; nothing routes work automatically. ([#3593](https://github.com/mvschwarz/openrig/pull/3593), [#3606](https://github.com/mvschwarz/openrig/pull/3606))

When `rig attach --self` receives an HTTP error from the daemon, the CLI's text output keeps the error and adds one line naming the unjoined route: `rig queue create --destination <seat> --return-route auto --summary "<the goal>" --body-file <file>`. With `--json`, it prints the daemon's result instead, without that added line. The `rigs` skill says to take that route when the attach fails, names the fewer-prompts route in its top rules, and says what to do when the person's own app refuses a relay: tell them what was refused and why, let them choose, and don't retry another way. This release ships that guidance; it doesn't claim a measured change in how agents behave. ([#3569](https://github.com/mvschwarz/openrig/pull/3569), [#3574](https://github.com/mvschwarz/openrig/pull/3574))

`rig gateway human add` for a person with no connector binding says that they are reached only in the TUI's Feed and Steering until a binding is added, and names the command that adds one. ([#3590](https://github.com/mvschwarz/openrig/pull/3590))

## Queue work

A stuck-sweep finding says it is a diagnostic about its row, not a second assignment: act on the row, and the sweep closes the finding once the row is no longer stuck. The `queue-handoff` skill says tags can be added to a row later with `rig queue tag`, and that a receiver adds its own team's scope tags to a row it owns. ([#3591](https://github.com/mvschwarz/openrig/pull/3591), [#3581](https://github.com/mvschwarz/openrig/pull/3581), [#3599](https://github.com/mvschwarz/openrig/pull/3599))

An explicitly held seat that has never launched, with no assigned work, session, error or recorded launch or restore, reads as planned capacity: it stays visibly held, but no longer marks an otherwise running rig degraded or adds an attention item. A problem written only into such a seat's hold reason no longer adds attention. ([#3538](https://github.com/mvschwarz/openrig/pull/3538))

## Daemon

On a file-backed WAL database, when the main connection is not already in a transaction, a mission's execution view reads its candidates in size-adjusted windows, yielding between them and checking whether the caller has disconnected. The queue is scanned once instead of twice; the stuck sweep's candidate read uses the same conditional pacing. The time target is a soft bound: opening the database, native I/O or processing a large row can still block. Other database modes and calls inside a transaction retain the synchronous read. This narrows one source of daemon stalls; it isn't a cure for every stall or a release-wide speed-up. ([#3558](https://github.com/mvschwarz/openrig/pull/3558))

The daemon's writable SQLite connection keeps temporary storage in memory, so a sandbox whose temp directory refuses writes no longer fails nested writes inside a transaction. Large temporary structures may use more memory. ([#3486](https://github.com/mvschwarz/openrig/pull/3486))

A Pi seat that posts usage facts feeds the context lane: `rig usage top`, `rig ps` and a token `context-usage-threshold` watchdog see it as they see Claude and Codex seats. A relaunched Pi seat reads unknown until its new session's first post. ([#3244](https://github.com/mvschwarz/openrig/pull/3244))

## Seat pools

`rig spec export` leaves a seat pool's agents out and writes the model member with its pool block; an edge that touches a pool agent is left out and named in a "Not carried" line. `rig bundle create` no longer refuses a pooled rig for drift without `--allow-drift`; real drift still refuses. A bad `pool:` block shows its advisory in the warnings you see on preflight, import, launch, `rig expand` and the other paths, and a pod bundle drops a malformed block with a warning instead of failing. The seat pool stays off: nothing arms or dispatches a pool. ([#3546](https://github.com/mvschwarz/openrig/pull/3546), [#3547](https://github.com/mvschwarz/openrig/pull/3547))

## Terminal, scope and reference

Herdr tiles opened by OpenRig 0.7.5 through 0.7.9 keep a fixed size. Opening a Herdr view no longer reuses such a workspace as current, and names the command that closes one. ([#3560](https://github.com/mvschwarz/openrig/pull/3560))

A project nested in another project's workspace can set `scope.idPrefix` in its `project.yaml` (two or three uppercase letters) so its mission and slice ids stop repeating the enclosing project's; unset keeps `OPR`. Creating a mission with an id the enclosing project already uses names the mission that holds it. ([#3583](https://github.com/mvschwarz/openrig/pull/3583))

The reference lists 0.7.20's new flags and shows `rig seat set-statusline-throttle` with its required `--reason`. Project-selection hints name only options their command accepts. "Writing a daemon client" gains a companion-app recipe over the existing Core app job. ([#3550](https://github.com/mvschwarz/openrig/pull/3550), [#3552](https://github.com/mvschwarz/openrig/pull/3552), [#3592](https://github.com/mvschwarz/openrig/pull/3592))

## Known limits

- Successive permission prompts at one seat can stay on one open alert without a fresh wake for each new prompt. A fix is in review. Check a seat that has stopped at a permission prompt before assuming its alert is current.
- While a tmux server is gone, a stale probe observation can still release or reapply the delivery hold. Later observations correct it, with no guaranteed recovery time. The outage record is in memory, so a daemon restarted during a loss records it again.
- A restore or `rig start` can label a Claude seat `resumed` before its conversation is confirmed, including when Claude reports that no conversation was found. A send can still land on Claude's workspace trust dialog. Check the seat's screen after a restore or start before relying on it.
- A `rig send` message sent while Claude's `AskUserQuestion` dialog is open can become the answer to that question. This was observed on Claude Code 2.1.322 and 2.1.323 with OpenRig 0.7.19 and 0.7.20; nothing in this release changes it.
- When a Codex seat's `config.toml` or `hooks.json` is a symbolic link, OpenRig records its hook trust under the link's target, as in 0.7.20, so such a seat may be asked to review hooks again. With a linked `config.toml`, OpenRig can also miss a setting stored for it that turns OpenRig's hooks off, and set those hooks up anyway. Review any hook prompt yourself; don't treat this upgrade as prior consent.
- A percent `context-usage-threshold` doesn't fire for a Pi seat; use a token threshold.
- The seat pool's storage applies on upgrade even though nothing arms a pool.
- A return route records where questions should go; it doesn't guarantee arrival. Choice prompts and other hosts keep their own paths.

## Credits

Thanks to Evgeny Zotov, Mike Schwarz, Roberto Campos, Wu Shuwen, and billbenetti. Their contributions also improve the tmux-server tests' fixture root and the grouped native-input waits in tests.

## What changed in OpenRig 0.7.20

This note is for an agent on an install that was just upgraded to 0.7.20.
OpenRig 0.7.20 tells a person's own agent the consent rules first and where a handed-over task's result is, holds automatic delivery while a seat's tmux server is gone, and, when a parked row's wake is refused at a Claude seat's usage limit, retries it at the stated reset. It also lets a workflow instance stay on one pod, adds an opt-in Claude status-line throttle, and fixes a run of smaller CLI, TUI, scope and workflow problems.

## Before you upgrade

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

## A person's own agent

The `rigs` skill opens with the consent rules an agent must hold from its first handoff, even if it reads nothing else, and points to step 2 for the full rules. It hands work over with a return route: most of the team's questions come back to the person's conversation, and the result is in the handed-over task's resolution, which the agent reads with `rig queue show <id> --full`. This release ships that guidance; it doesn't claim a measured change in how agents behave. `rig setup`'s next steps and the install reference say the same. ([#3500](https://github.com/mvschwarz/openrig/pull/3500))

The `openrig-user` skill says that Claude Desktop picks up the team's work with a scheduled task, in a fresh session, and that Monitor is for a session kept open. The `rigs` skill can be added to OMP (Oh My Pi), installing the shared skill only. ([#3503](https://github.com/mvschwarz/openrig/pull/3503), [#3509](https://github.com/mvschwarz/openrig/pull/3509))

## Recovery and delivery

When the tmux server a seat depends on goes away, the daemon records it once and holds automatic delivery to that server's seats. It probes read-only every 5 s, backing off to 60 s, without starting the server, and offers owed work again when the server answers. An explicit `rig send` is still attempted. `rig status`, `rig ps` and `rig doctor` report the outage. ([#3448](https://github.com/mvschwarz/openrig/pull/3448))

When a parked row's wake is refused at a Claude seat that has reached its usage limit, the wake's record says so and retries at the stated reset; Codex's banner can name a retry time, but OpenRig keeps it only as text and never as a reset, so a Codex seat's wake keeps its ordinary retry. A Codex seat's generation record is read from its declared home. `rig seat status` reads a seat left at a bare shell as needing attention, as `rig ps` does. `rig daemon stop` acts on a start reservation's child only after confirming the reservation still names it. Queue-only manual compaction prepares under the lifecycle lease. The draft guard recognizes its own collapsed paste. ([#3508](https://github.com/mvschwarz/openrig/pull/3508), [#3507](https://github.com/mvschwarz/openrig/pull/3507), [#3515](https://github.com/mvschwarz/openrig/pull/3515), [#3447](https://github.com/mvschwarz/openrig/pull/3447), [#3465](https://github.com/mvschwarz/openrig/pull/3465))

These change how recovery and delivery decide. This release doesn't claim a measured recovery improvement on a running team.

## Workflows, scope and status

A workflow instance can be bound to a pod. A workflow packet's Continuation line names `--evidence-ref` when its step needs a receipt, as `rig workflow show` does, and `rig workflow route` and `rig workflow resume` point to that exact command. Scope and proof default to the calling rig's project. Current-state progress updates carry a timestamp. An empty plan lock written with CRLF line endings is refused. Block notes are kept beside continuations. ([#3161](https://github.com/mvschwarz/openrig/pull/3161), [#3533](https://github.com/mvschwarz/openrig/pull/3533), [#3151](https://github.com/mvschwarz/openrig/pull/3151), [#3156](https://github.com/mvschwarz/openrig/pull/3156), [#3517](https://github.com/mvschwarz/openrig/pull/3517), [#3499](https://github.com/mvschwarz/openrig/pull/3499))

One workflow's unreadable mission no longer hides the attention view's other outcomes. A renamed project keeps its rows by its declared former ids, and rows no project claims are counted. Changes to `files.allowlist` and `progress.scan_roots` through the daemon's settings API are recorded on the event stream on a best-effort basis after saving; direct `rig config set` and `rig config reset` writes are not covered. ([#3492](https://github.com/mvschwarz/openrig/pull/3492), [#3267](https://github.com/mvschwarz/openrig/pull/3267), [#3373](https://github.com/mvschwarz/openrig/pull/3373))

## Settings, seats and tools

An opt-in per-seat throttle limits how often the Claude status line is collected. `rig provider` bindings report what each seat is configured to use. `rig start` can select fresh seats. A settled Slack question card names the chosen option, redacted as the question card is. ([#3433](https://github.com/mvschwarz/openrig/pull/3433), [#3469](https://github.com/mvschwarz/openrig/pull/3469), [#3337](https://github.com/mvschwarz/openrig/pull/3337), [#3519](https://github.com/mvschwarz/openrig/pull/3519))

A model member can declare a seat-pool block, which is stored on its node, and a sizing planner exists for the pool. Nothing arms or dispatches a pool in this release: declaring one changes no seat's behaviour. ([#3480](https://github.com/mvschwarz/openrig/pull/3480), [#3478](https://github.com/mvschwarz/openrig/pull/3478))

The TUI degrades its control socket instead of ending the launcher, completes commands with leading whitespace, and measures health findings in terminal columns. The CLI aligns node rows by terminal column width, normalizes explicit daemon URLs, and brackets IPv6 targets in `rsync` operands. Mission and slice reads ask for the proof policy once per request, and slice-term matching runs in one pass; this release doesn't claim a measured speed-up. ([#3379](https://github.com/mvschwarz/openrig/pull/3379), [#3489](https://github.com/mvschwarz/openrig/pull/3489), [#3490](https://github.com/mvschwarz/openrig/pull/3490), [#3491](https://github.com/mvschwarz/openrig/pull/3491), [#3523](https://github.com/mvschwarz/openrig/pull/3523), [#3521](https://github.com/mvschwarz/openrig/pull/3521), [#3467](https://github.com/mvschwarz/openrig/pull/3467), [#3468](https://github.com/mvschwarz/openrig/pull/3468))

## Known limits

- While a tmux server is gone, a stale probe observation can still release or reapply the delivery hold. Later observations correct it, with no guaranteed recovery time. The outage record is in memory, so a daemon restarted during a loss records it again.
- A restore or `rig start` can label a Claude seat `resumed` before its conversation is confirmed, including when Claude reports that no conversation was found. A send can still land on Claude's workspace trust dialog. Check the seat's screen after a restore or start before relying on it.
- A `rig send` message sent while Claude's `AskUserQuestion` dialog is open can become the answer to that question. This was observed on Claude Code 2.1.322 and 2.1.323 with both OpenRig 0.7.19 and 0.7.20.
- Linked Codex configuration files keep version-specific hook-trust limits, as in 0.7.19. This release doesn't migrate existing noncanonical state or include the linked-path alias change. Review any hook prompt yourself; don't treat this upgrade as prior consent.
- The seat pool's migration and stored block apply on upgrade even though nothing arms a pool.
- A return route records where questions should go; it doesn't guarantee arrival. Choice prompts and other hosts keep their own paths.

## Credits

Thanks to Ary Rabelo, Dery Ferdika, Devulapalli Naga Sri Vaishnavi, Edward Bowie, Mike Schwarz, Roberto Campos, Samuel Smith, Wu Shuwen, and billbenetti. Their contributions also improve the daemon's memory-limit reasons, tests, CI on Ubuntu, the custom-view SQL contract, Claude readiness polling, startup probing, and documentation.

## What changed in OpenRig 0.7.19

This note is for an agent on an install that was just upgraded to 0.7.19.
OpenRig 0.7.19 improves how a team brings permission prompts to a person, reports interrupted recovery, and starts again after a failed launch. It also adds optional Claude hook delivery, per-seat Linux memory limits, and a versioned interface for apps answering human questions.

## Before you upgrade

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

## Questions and consent

A permission prompt can reach the existing alert route even when its seat has no open work. A recovery waiting directly on that prompted seat or row no longer hides the prompt. Clears from an earlier occupant do not clear the current occupant's alert. ([#3425](https://github.com/mvschwarz/openrig/pull/3425), [#3446](https://github.com/mvschwarz/openrig/pull/3446))

The installer guidance keeps your conversation unless you choose the operator's pane, and teaches reloading a skill added during the session. The guidance says an answer covers that prompt, rather than permission to answer unrelated prompts later. ([#3423](https://github.com/mvschwarz/openrig/pull/3423), [#3431](https://github.com/mvschwarz/openrig/pull/3431), [#3454](https://github.com/mvschwarz/openrig/pull/3454))

## Recovery and delivery

Restore now reports skipped saved hooks and missing working folders as gaps. Restore's working-folder projection skips a folder confirmed absent; adapter home/state setup is separate. A fresh launch from a spec can still create its declared folder. Recreated seats' notices and receipts agree about which seat launched, and a delivered sequence can close its notice. Closure is best-effort if bookkeeping fails; a later sequence can still owe work. ([#3430](https://github.com/mvschwarz/openrig/pull/3430), [#3436](https://github.com/mvschwarz/openrig/pull/3436), [#3450](https://github.com/mvschwarz/openrig/pull/3450), [#3350](https://github.com/mvschwarz/openrig/pull/3350), [#3415](https://github.com/mvschwarz/openrig/pull/3415))

`launch --fresh` can replace the shell left by a failed start without `--stop`. Fresh launch can reopen a terminal server after a host restart when the old process is confirmed gone. A missing tmux server is reported as a detached session, with guidance to restore or relaunch the seat; unavailable readings remain uncertain. Duplicate automatic watchdog registration no longer aborts startup. ([#3392](https://github.com/mvschwarz/openrig/pull/3392), [#3435](https://github.com/mvschwarz/openrig/pull/3435), [#3429](https://github.com/mvschwarz/openrig/pull/3429), [#3443](https://github.com/mvschwarz/openrig/pull/3443))

For a seat you type in, `rig seat set-typing-guard <seat> --mode queue-only --reason <text>` keeps ordinary automatic notices out of its input. Watchdog reminders can be noted on a matching row or recorded in a new queue row without a nudge; parked-owner reminders remain retained. Interrupted reminders survive daemon restart. Other delivery modes keep their own behavior. ([#3418](https://github.com/mvschwarz/openrig/pull/3418), [#3461](https://github.com/mvschwarz/openrig/pull/3461))

Claude hook delivery is opt-in: `rig seat set-hook-bridge <seat> --enabled true --reason <text>`, then inspect `rig seat hook-bridge <seat>`. On supported Claude versions, launch or restore installs the bridge; it takes messages only after this occupant's waiter has armed. Until then, ordinary typed delivery applies. If an already-routed bridge becomes unavailable, fallback follows the existing delivery checks and names why. The help's 20 seconds is not an arrival deadline: queued work, waiter state and the existing delivery checks determine waiting and fallback. A hook handoff is not proof the agent read or acted on it. ([#3270](https://github.com/mvschwarz/openrig/pull/3270), [#3445](https://github.com/mvschwarz/openrig/pull/3445))

## Settings and connected tools

On Linux with systemd, `process_limits: { memory_max: "512M" }` requests a per-seat memory limit alongside `tasks_max`; swap is separate. `rig seat status` shows the observed limit and counters. A limit that cannot be verified is reported, not silently claimed effective. Recovery may attempt a launch without a process limit, with a warning; that attempt can fail. An uncertain or already-started command is not repeated merely to obtain the limit. ([#3417](https://github.com/mvschwarz/openrig/pull/3417))

Apps can use the versioned [human-answer interface](https://github.com/mvschwarz/openrig/blob/v0.7.19/docs/reference/core-app.md) to read questions, submit answers and recover receipts. Credentials identify an app and permitted actors; they are not private per-person logins. Other improvements bind external input to its run, add optional webhook signatures, and pass advisory participant fields through `rig_team`. ([#3426](https://github.com/mvschwarz/openrig/pull/3426), [#3420](https://github.com/mvschwarz/openrig/pull/3420), [#3364](https://github.com/mvschwarz/openrig/pull/3364), [#3396](https://github.com/mvschwarz/openrig/pull/3396), [#3410](https://github.com/mvschwarz/openrig/pull/3410))

Capable runners offer `rig seat cancel <seat> --run-id <run> --native-turn-id <turn> --request-id <id>` for the exact target from `rig seat status <seat> --json`. Inspect its `requested`, `cancelled`, `not-this-turn` or `not-supported` result. Neither permission withdrawal nor an accepted cancellation request proves the operation stopped; raw Claude/Codex TUI seats do not gain this runner capability. ([#3364](https://github.com/mvschwarz/openrig/pull/3364))

## Known limits

- A later unreadable tmux sample can show recorded running again after an earlier stopped reading. “Liveness unconfirmed” is not evidence of a live process; inspect the seat before relying on that label.
- Linked Codex configuration files retain version-specific hook-trust limits. This release does not migrate existing noncanonical state or include the linked-path alias change wholesale. Review any hook prompt yourself; do not treat this upgrade as prior consent.
- Queue-only reminders are not exactly-once: a lost note receipt can repeat a note. Check the row before acting twice.
- Downgrading past the Claude hook `exec` change can leave generated settings unrecognized by the older daemon. Keep your settings backup and inspect them before restarting an older release. ([#3427](https://github.com/mvschwarz/openrig/pull/3427))
- Manual compaction preparation can be held at queue-only. Inspect `rig compact <seat> --state` and `rig seat held-messages <seat>` before deliberately choosing an existing delivery route or level; changing the level does not replay retained messages.
- A return route records where questions should go; it does not guarantee arrival. Choice prompts, foreign or conflicting routes, existing delivery custody, and a relay that cannot be made keep their existing paths. Tasks at a conversation's address are read on its next turn. When checking open routed tasks, include blocked rows: `OPENRIG_SESSION_NAME='<recorded address>' rig queue list --owned --state pending,in-progress,blocked`.

## Credits

Thanks to Dery Ferdika, Devulapalli Naga Sri Vaishnavi, Edward Bowie, Evgeny Zotov, James B. Shields, Mike Schwarz, NIKHIL, Roberto Campos, Samuel, Samuel Smith, Wu Shuwen, billbenetti, and dependabot[bot]. Their contributions also improve terminal column sizing, JSON errors, transcript searches, workflow ownership, account-label display, scope links, cleanup and documentation.

## What changed in OpenRig 0.7.18

This note is for an agent on an install that was just upgraded to 0.7.18.
OpenRig 0.7.18 can send a team's seat prompts to the conversation your person
handed the work over from, restore says more truthfully what it left running,
and three settings can be chosen per seat: native input, Claude's auto mode
and, on Linux, a task limit. It adds four database migrations. If you upgraded
from 0.7.16 or earlier, also read "What changed in OpenRig 0.7.17" below, and so
on back. For the full capability map, read
`rig context get onboarding-width/public-what-you-can-do.md`. After the upgraded
daemon starts, `rig context get reference/whats-new.md` describes this version.
Without a running daemon, read the packaged `daemon/docs/reference/whats-new.md`.

## After the upgrade

- **Restart the daemon** (`rig daemon stop`, then `rig daemon start`), with a
  database backup first. Your agents keep running through it; don't use
  `rig down`. If the daemon was started with `--db`, back up that path and pass
  the same `--db` to `rig daemon start`. Four migrations run before it listens
  (`171_claude_auto_mode`, `171_node_input_route`, `172_queue_return_route`,
  `173_node_process_limits`); each adds columns or indexes. Going back to
  0.7.17 after them isn't established.
- **The plugins:** `openrig` carries 0.7.18, and openrig-core moves to 0.1.32
  because its skills and refocus hook changed.

## Your person's own conversation

- **A return route:** when your person stays in their own conversation, hand
  their goal over with `rig queue create --return-route auto` (or
  `--return-route self` from a session that joined the team). Every handoff
  carries the route. When routed work is held at a seat's prompt, or waits on
  it, a prompt that isn't a choice dialog is sent to that conversation as a
  task. Choice prompts, a prompt already with the gateway, and a route that
  can't be used (another host's, two that disagree, or a relay that couldn't be
  made) keep their existing path. The `rigs` skill teaches this.
- **Guidance:** the kernel operator is instructed to answer a registered person
  where they wrote (not proof an answer is delivered), and
  `messaging-the-human` says how to close the ask an answer settles.
- **Slack and MCP:** a button answer keeps each option's history and who gave
  it; a click that fails to record enters the existing retry path, which fills
  only a still-unanswered question; and `rig_question_answer` sends the
  operator token when the daemon requires one.

## Recovery

- **A bare shell restore leaves no longer counts as running** in `rig ps`,
  including a recreated seat; a seat with a delegation parent or escalation
  destination gets that owner one queue item per restore.
- **After OpenRig's home moved:** `rig up --existing --cwd` honors `--cwd`,
  names a missing saved folder and leaves a declared project folder
  unscaffolded, and Claude seats keep the core plugin. Each restored seat's
  checkpoint is its own file, `.rigged-checkpoint-<session>-<digest>.md`.
- **Restore and `restore-check` name agents that share a recorded
  conversation,** and `rig seat handover --recover` accepts a successor alone in
  its session's current window.
- **Also:** a later `rig down` no longer exits 2 over a released session's kept
  skills (a plain `down` of a stopped rig still exits 1), and Codex 0.167.1 and
  0.167.2 seats read their real activity.

## Queue, delivery and settings

- **Per-seat choices, all opt-in:** `rig seat set-input-route <seat> --route
  native --reason <text>`; Claude's `autoMode` (`claude_auto_mode`, or
  `rig seat set-permissions --auto-mode`); and on Linux with systemd, a
  requested task limit, `process_limits: { tasks_max: N }`. A fresh start whose
  limit isn't seen to take effect is refused; a recovery that can't apply it
  may try without the limit, with a warning; an uncertain start is reported and
  not retried. OpenRig 0.7.17 rejects teams whose exported `rig.yaml` contains
  `claude_auto_mode` or `process_limits`. Upgrade the receiving install to
  0.7.18, or remove those fields from a copy only if you intend to share without
  those per-seat settings.
- **`rig compact <pi-seat>`** requests Pi's own compaction; `--state` reports
  the attempt.
- **Queue:** `rig queue tag <id> --add <tag>` adds tags to an existing row, and
  `rig queue list` names a handed-off row's successors.

## Limits to keep in view

- **A routed prompt waits for the conversation's next turn;** nothing wakes an
  idle one, and arrival isn't guaranteed. A prompt can still change between
  OpenRig reading it and sending the key.
- **Checkpoints:** the seat isn't told where its file is, and a written file
  isn't proof it was read. After a `--cwd` restore, `rig down` doesn't clean
  OpenRig's Claude settings, hooks and collector from that folder. When a full
  restore recreates a seat, its result can still list it as not started.
- **Native input route:** withdrawing a permission doesn't cancel a native
  seat's work in progress.
- **Queue help** says a human seat such as `human@host` asks no one; that holds
  only for an unregistered one.
- **The older notes below are each version's own:** their upgrade steps install
  that version, and where one points to a 0.7.8 or 0.7.9 section below, read
  that version's GitHub Release instead. 0.7.17's maintenance drain lets
  delivery go on when its record can't be read; the daemon log then says
  `control read unavailable; allowing automatic delivery`.
- **Linked Codex config files:** when a Codex seat's `config.toml` or
  `hooks.json` is a symbolic link, OpenRig records its hook trust under the
  link's target, as in 0.7.14. A change to key it by the file's own name isn't
  in this release, and such a seat may be asked to review hooks again. With a
  linked `config.toml`, OpenRig can also miss a setting stored for it that
  turns OpenRig's hooks off, and set those hooks up anyway when it moves them
  into `hooks.json`.
- **0.7.17's limits below still apply,** except the bare-shell count, the
  second `rig down`'s exit 2 and Codex 0.167.1 and 0.167.2's `unknown`.

## What changed in OpenRig 0.7.17

This note is for an agent on an install that was just upgraded to 0.7.17.
OpenRig 0.7.17 teaches the installer, the kernel operator and the `rigs` skill
to bring a team's questions to the conversation your person started it from:
when they stay in their own Claude Code conversation, a seat's prompt is to go
there as a task, and only their recorded words back to the seat. In this
release's first trial, that guidance didn't complete the journey (see "Limits
to keep in view"). Restore and
`rig down` report more of what they did, a rig's automatic delivery can be held
during maintenance, and three daemon read paths changed. It adds two database
migrations. If you upgraded from 0.7.15 or
earlier, also read "What changed in OpenRig 0.7.16" below, and so on back. For
the full capability map, read
`rig context get onboarding-width/public-what-you-can-do.md`. After the upgraded
daemon starts, `rig context get reference/whats-new.md` describes this version.
Without a running daemon, read the packaged `daemon/docs/reference/whats-new.md`.

### After the upgrade

- **Restart the daemon** (`rig daemon stop`, then `rig daemon start`), with a
  database backup first. Your agents keep running through it; don't use
  `rig down`. Migration 168 records the occupant generation with each Claude
  context sample, and migration 170 adds `rig_delivery_drains`. Going back to
  0.7.16 after them isn't established.
- **The `openrig` plugin carries 0.7.17,** because its
  `working-with-an-openrig-team` skill changed. openrig-core stays 0.1.31.
- **One new setting:** `ui.topology_remote_seats` (off by default) lets the TUI's
  topology TABLE read a remote rig's seats, read-only.

### Your person's own conversation

- **If your person installed OpenRig from their own Claude Code conversation and
  stays there,** the installer is instructed to hand their goal to the team as a
  task from that conversation's address, and no longer says they'll answer in
  the operator's pane. Ask where they'll answer only when that's genuinely unclear.
- **The kernel operator is instructed to bring a seat's prompt to that address
  as a task,** with the prompt and its choices verbatim, the seat, what it was
  doing and the escalation's id, and to relay only the person's recorded words:
  the key from a fresh capture, the reason starting `task <id>:`, and the effect
  checked. It is to tell the person the lead has their goal, that the team is
  instructed to bring its questions and the result to that conversation but a
  seat's prompt may still wait without reaching it, and to offer the team's
  space or a seat's terminal only if they choose to watch or answer in the pane.
  A person who chose the panes gets the earlier instructions unchanged.
- **If you're the person's agent,** check your address while work is open, show
  a forwarded prompt whole, and read the newest review before saying the work is
  done (the `rigs` skill and `working-with-an-openrig-team`).
- **The launch plan** now says a team seat with no permission policy gets the
  team default. An empty person registry reads
  `undeliverable:no-registered-human`; a registry that failed to load still
  reads `unavailable:human-registry`.
- **The installing-for-someone procedure** is no longer in every seat's
  startup text; read it from the `rigs` skill's
  `references/installing-for-someone.md` when you need it.

### Recovery

- **Restore** reads `partially_restored`, and names the seat, when it skipped a
  seat that isn't in the snapshot's roster or left one attached. Which seats
  launch is unchanged. An adopted seat keeps its recorded session name when tmux
  and OpenRig's addressing keep it as given; otherwise restore names the old and
  new address.
- **Resume one banked original conversation** (opt-in): read
  `GET /api/startup/<rigId>/nodes/<nodeId>/original?snapshotId=<id>&historySessionId=<id>`,
  then POST `action: "resume"` with that `revision`, an `operationId` and the
  exact `expectedOriginal`. Keep the operation id after a timeout: repeating the
  same request reconciles instead of dispatching again. A result that can't be
  proven stays partial. Details: `docs/reference/daemon-http-clients.md`.
- **Hold one rig's automatic delivery during maintenance:**
  `POST /api/rigs/<rigId>/delivery-drain` with a `drainId`, `owner` and
  `reviewAt` holds its queue wakes, watchdog delivery and stuck-sweep findings;
  `POST /api/rigs/<rigId>/delivery-drain/end` ends it. A review deadline prompts
  the owner and never ends the drain. Direct sends and native starts aren't
  held, and unknown delivery isn't replayed. If the drain record can't be
  read, delivery isn't held: the daemon log says
  `control read unavailable; allowing automatic delivery` and delivery goes on.
- **A restore that can't confirm it stopped a blank session** keeps that
  session's record and binding: the seat reads `attention_required` and says the
  session may still be running. Check with `rig capture`, stop it with
  `rig seat stop`, then retry.
- **`rig down` releases a claimed tmux session** (self-attached inside tmux,
  adopted, bound or reconciled), prints `Released, not stopped: <session>`, and
  exits 0; the session keeps running. An external CLI attachment is unchanged on
  `down`. Separately, `rig remove` or `shrink` of a member that joined with
  `rig attach --self` outside tmux no longer fails with `409 kill_failed`.
- **Claude resume and handover:** a pane that moves during resume-token capture
  leaves the token unknown; discovered handover resolves a relative
  `CLAUDE_CONFIG_DIR` against the seat's directory.

### Delivery, workflows and tools

- **Three daemon read paths changed:** the stuck sweep reads undelivered ids in
  windows and yields between them (a window and one row's derivation are still
  synchronous); Codex thread lookup reads only new log rows after its first full
  read per process and Codex home (a cold or fallback read is still full); a work
  node's `SPEC.md` is reread when its file metadata changed, within a two-second
  settle window, or when that metadata can't be read. No speed claim is made for
  this release.
- **Draft-aware delivery** reads an empty input box under Claude Code 2.1.322 or
  2.1.323's wide paste hint and auto-update failure as empty and sends once
  (checked with Claude Code 2.1.322 and 2.1.323 in a test run), and
  `rig send --dangerously-interact` without `--type-without-checking` now stops
  on a person's text there (shown by its tests; not yet checked with Claude
  Code itself).
- **Claude's question dialog,** in the several-question, editor-shortcut and
  preview layouts OpenRig recognizes, refuses an ordinary send with
  `target_needs_input` (shown by its tests; not yet checked with Claude Code
  itself).
- **A send at a model picker** says to close it with Esc; don't use
  `--dangerously-interact` there. A Claude seat that won't start under managed
  `disableSideloadFlags` names the setting.
- **A resumed Codex conversation** isn't told to sign in again because of an old
  token-refresh failure that newer output follows. A refusal that is still the
  latest thing Codex printed, or a marked quote in an unfinished code block with
  nothing newer above the composer, can still read current.
- **`rig provider switch --token-file`:** the Claude token step is now kept for
  pane readings it used to drop (Claude itself, nothing, another POSIX shell);
  after a failed environment correction it's kept only for a session proven to
  be this seat's, and never for fish or Nushell. An account-home or wrapped
  launch in a non-POSIX pane still refuses. A command carrying the step doesn't
  prove the token was applied; check the seat's account.
- **A hosted member with no wake trigger** gets an `awaiting-pickup:` record: its
  work waits in its queue until it reads it. Don't read that as a failure.
- **A `rig queue handoff` whose answer was lost** names the source row to read
  (`rig queue show '<id>' --full --json`) before any retry.
- **`rig workflow revise`** can remove an obsolete required order from unstarted
  work and projects the newly ready work once. Replaying a `rig workflow route`
  that adopted a queue handoff's sole successor, without `--packet`, selects that
  successor and writes nothing.
- **An external connection's `rig_queue_show`** adds `viewer`, `item.createdBy`
  and actor labels, with `you` true only for this connection.
- **Also:** `rig bundle check` reports schema-invalid configuration names;
  `rig queue erase --members <empty file> --rig <id>` erases an account rig that
  never had a member; a Pi or OMP runner pane names its model and state;
  `rig environment recreate` handles a replaced Podman socket (not run against a
  live engine); the text output of `rig network status` and the connect
  confirmation hide a hub URL's query string (`--json` keeps the full URL);
  `rig setup` prints the harness login line.

### Limits to keep in view

- **Your person's conversation isn't woken.** A seat's question waits until
  they return to it, and a prompt that changes between the capture and the key
  can take the key. In this release's first trial, with Claude Code and a
  simulated person, a reviewer's permission question never reached the person,
  the person's agent twice offered a bare terminal attachment as a way to
  answer a seat's prompt, and the work didn't reach a reviewed commit. No
  return address for the person's conversation had been established, and no
  escalation for the reviewer's question was recorded. This route doesn't
  reliably complete that journey, and a second trial wasn't run.
- **Restore's overall result:** `restore-check`'s recovery plan still counts
  seats restore leaves alone, and says restore tries the conversation for an
  in-roster external CLI seat. A seat left as a bare shell after "Harness not
  started" still counts as running in `rig ps`.
- **A second `rig down`** while a released session runs reports that seat's
  kept skills as an error and exits 2. After `rig down --delete`, a later
  `rig down` of another rig in the same working directory may remove OpenRig's
  shared guidance and Claude additions there while the released session runs.
- **A Codex seat resumed on 0.167.1 or 0.167.2** can read `unknown`
  (`unrecognized_client_version`).
- **Draft-aware delivery beside the wide footer** accepts only Claude Code's two
  known failure wordings; a new one reads unknown and holds.
- **Claude's preview question dialog** in a pane too narrow for its 30-column
  option column plus 4-column gap can render differently and read unknown, so
  an ordinary send isn't refused there.
- **`rig scope` and `rig proof` can't be limited to a rig's own project.**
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
- **"Person approved" entries** an agent recorded for its own approvals don't
  establish the person's approval; check the conversation.
- **Slack buttons:** in 0.7.16's tests, an answer given by button wasn't seen to
  reach OpenRig, and the cause isn't known. Type the reply instead.
- **Managed compaction with Claude Code 2.1.322:** typed text in the input box
  can carry `/compact` along as text while `rig compact --state` reports it
  sent, and the draft-aware guard can leave the preparation prompt unsent.
  Empty the box first and check the seat compacted.
- **No memory claim** is made for this release.
- **0.7.16's limits** below still apply unless this release changes them (the
  wide-footer case and restore's overall result).

## What changed in OpenRig 0.7.16

This note is for an agent on an install that was just upgraded to 0.7.16.
OpenRig 0.7.16 keeps the team's launch default for a seat whose policy is the
built-in `standard` or `open`, and the `rigs` skill has you bring a seat's
permission, trust and hook-review prompts to your person as questions, then
run the `rig seat continue` a seat shows after its startup prompt is answered.
A failed handover's running successor can be adopted, a
seat's runtime home can be recorded, an upgrade keeps OpenRig's packaged
recovery skills, and a send to a missing seat is kept and says so. It adds two
database migrations. If you upgraded from 0.7.14 or
earlier, also read "What changed in OpenRig 0.7.15" below, and so on back. For
the full capability map, read
`rig context get onboarding-width/public-what-you-can-do.md`. After the upgraded
daemon starts, `rig context get reference/whats-new.md` describes this version.
Without a running daemon, read the packaged `daemon/docs/reference/whats-new.md`.

### After the upgrade

- **Stop, back up, install, then start.** These were the steps for upgrading to
  0.7.16; for a later version, follow the steps in that version's note.
  `rig daemon stop` (seats keep running, so don't use `rig down`), copy the
  database file (`rig config get db.path` shows it), install 0.7.16 with the
  existing installation method, then `rig daemon start`.
- **Two migrations run before the daemon listens.** Migration 167 adds
  `seat_handover_attempts` and migration 169 adds `seat_runtime_home_records`.
  Going back to 0.7.15 after them isn't established; keep the backup.
- **The plugins:** the `openrig` plugin's manifests carry the CLI's version,
  0.7.16. openrig-core moves to 0.1.31, because its skills changed.

### A person's first team

- **`standard` and `open` keep the team default.** A seat whose effective policy
  is the built-in `standard` or `open` launches with the team default's
  allowances, as a seat with no policy does; before, any recorded policy turned
  the team default off. The member's policy decides over the rig's, other
  recorded choices keep their meaning. The Claude team default includes ask
  rules for lifecycle commands such as `rig up` and `rig down`; the Codex team
  default does not add equivalent per-command ask rules, and native settings
  and explicit permission choices still apply. The launch plan says whether a seat gets the team
  default's allowances. ([#3230](https://github.com/mvschwarz/openrig/pull/3230))
- **Bring a seat's permission, trust or hook-review prompt to your person as a
  question** by default (the `rigs` skill). Show the prompt, capture the seat
  again before sending, and send the digit or letter the screen shows for their
  choice, never their words; when the screen shows no key, ask. A yes to one
  prompt isn't a yes to the next, and an instruction they gave outright lets you
  decide that kind of prompt within what they said. Never record your own
  answer as theirs. ([#3206](https://github.com/mvschwarz/openrig/pull/3206))
- **After your person answers a prompt a seat stopped at while starting,** check
  `rig ps --nodes --rig <rig>` again: if it shows `Startup details (<seat>)`
  ending in `rig seat continue <seat>`, run that command, which delivers the
  seat's startup instructions in the same conversation. Send Escape as the key
  itself: `rig send <seat>@<rig> $'\e' --dangerously-interact --reason "…"`.
  Repeat the prompt check while you wait for a seat's result. ([#3271](https://github.com/mvschwarz/openrig/pull/3271))
- When more than one assistant on the team could be the one your person means,
  list the team and ask which. ([#3179](https://github.com/mvschwarz/openrig/pull/3179))
- On an external grant, `rig_team` names the team the way the person knows it
  and its members by their roster `label`; a label that breaks the rules is set
  aside with `label_problem`. ([#3221](https://github.com/mvschwarz/openrig/pull/3221), [#3249](https://github.com/mvschwarz/openrig/pull/3249))
- The `rigs` skill's setup path teaches an installing assistant the person
  stays with to keep its own return address, so the team's questions come back
  to it. ([#3134](https://github.com/mvschwarz/openrig/pull/3134))

### Recovery

- **After an upgrade, a seat's packaged recovery skills come back current:**
  on `rig up --existing`, a seat's own unedited copies of OpenRig's packaged
  skills, such as `claude-compaction-restore` and
  `seat-continuity-and-handover`, follow the current packaged source instead of
  staying at the earlier version or being named missing. An edited copy (its
  bytes or a file mode), a file OpenRig didn't write and a copy recorded from
  another source are kept, and the restore names each. A skill the seat's
  profile selects itself keeps its own restore policy. ([#3279](https://github.com/mvschwarz/openrig/pull/3279))
- **A handover failed but its successor is running:** for a Claude seat, try
  `rig seat handover <seat> --recover --reason "<why>"`, which adopts the
  running successor, before another handover or a fresh launch. It records the
  conversation the successor holds now, or the one its launch named with a
  warning when that can't be read. Recovery from a real failed handover wasn't
  checked when this release was tested. ([#3044](https://github.com/mvschwarz/openrig/pull/3044))
- **A seat's conversation lives under a home OpenRig doesn't know:**
  `rig seat runtime-home <seat>` shows the home the next launch uses, and
  `rig seat record-runtime-home <seat> --home <abs> --expect-occupant <gen>
  --expect-original <id> --expect-revision <n> --reason "<why>"` records it,
  with no relaunch or manual database edit. Recording sets the home used by the
  seat's next launch; a later explicit home change is retained, and restoring a
  selected conversation shows and applies the home selected for that original. ([#3220](https://github.com/mvschwarz/openrig/pull/3220))
- **A runtime switch stuck after a reboot:** a switch still before commit,
  past its deadline, with its staging session gone and no sign of its
  successor, settles as `abandoned` at daemon start or on
  `rig seat set-runtime <seat> --recover`. ([#3109](https://github.com/mvschwarz/openrig/pull/3109))
- A manual `rig compact` whose preparation stops at a prompt waits instead of
  disarming; `rig compact <seat> --state` shows the prompt. A manual compaction
  no longer needs a context-usage reading, so `rig compact <seat> --skip-map`
  compacts a seat at Claude Code's "Context limit reached" screen (checked once,
  in Claude Code's default mode). ([#3144](https://github.com/mvschwarz/openrig/pull/3144))
- A failed managed restore or preparation notice for a seat with no
  independent parent goes to the receiving agent or kernel operator, then a
  registered person. ([#3235](https://github.com/mvschwarz/openrig/pull/3235))
- An attached or adopted Claude seat can capture its resume token from process
  metadata. ([#3242](https://github.com/mvschwarz/openrig/pull/3242))
- `rig launch` isn't refused because another seat is paused or being typed in,
  and takes a seat's session name. ([#3184](https://github.com/mvschwarz/openrig/pull/3184))
- For the default `http://127.0.0.1:<port>` target, the TUI's daemon-only
  start passes only the port, so it honours the daemon's configured bind, or
  its default loopback-plus-Tailscale bind when none is configured. It doesn't
  promise a kernel that isn't listed. ([#3181](https://github.com/mvschwarz/openrig/pull/3181), [#3227](https://github.com/mvschwarz/openrig/pull/3227))

### Delivery, workflows and tools

- **A send to a missing seat prints "Recorded, not delivered"**: the message is
  in the sender's outbox, `--verify` exits nonzero, and a queue row keeps its
  exact address with a destination advisory (`destination_status`, or
  `unmatched_destination_seat` for a missing seat in a known rig). It isn't lost and it wasn't
  delivered: restore the seat or redirect the work. ([#3142](https://github.com/mvschwarz/openrig/pull/3142))
- A state-changing park or close carrying `--summary` or `--evidence-ref` is
  applied and stores the supplied non-blank fields; note-append and re-estimate
  rules are unchanged. ([#3136](https://github.com/mvschwarz/openrig/pull/3136))
- A draft typed while a conditional Enter's own checks wait makes the guard
  refuse with `draft_input_changed`. ([#3176](https://github.com/mvschwarz/openrig/pull/3176))
- A send to a busy Codex seat (0.167.1 and 0.167.2) with an empty input is
  delivered once. That's shown by the change's own tests; it wasn't checked
  with the real programs when this release was tested. ([#3232](https://github.com/mvschwarz/openrig/pull/3232))
- **A workflow whose frontier packet someone handed off:** `rig workflow route`
  to the same target adopts the handoff's successor, and `rig workflow project`
  records the exit on the closed packet. Replay with the original `--packet`. ([#3252](https://github.com/mvschwarz/openrig/pull/3252), [#3255](https://github.com/mvschwarz/openrig/pull/3255))
- `rig workflow list` filters by mission, project, rig, workflow, slice or
  tag. ([#3170](https://github.com/mvschwarz/openrig/pull/3170))
- MCP tools whose verb takes `--host` accept `host` on an owner connection, and
  `rig mcp token rotate <name>` replaces a file-backed grant's token in place,
  with no grace window. ([#3010](https://github.com/mvschwarz/openrig/pull/3010), [#3200](https://github.com/mvschwarz/openrig/pull/3200))
- Per-seat Codex filesystem policies (`codex_permissions` filesystem form) are
  carried through managed launch, resume, restore and rebuild, and the resume
  command `rig ps` shows carries their flags. When this release was tested,
  enforcement wasn't checked with a real Codex seat, and neither were a manual
  resume with that command nor two seats keeping their policies apart. ([#3108](https://github.com/mvschwarz/openrig/pull/3108), [#3239](https://github.com/mvschwarz/openrig/pull/3239))
- `rig ps` names the daemon it answered from, and `--fields activityState`
  works with `--nodes --json`. The TUI's Projects view can span registered
  hosts. ([#3107](https://github.com/mvschwarz/openrig/pull/3107), [#3240](https://github.com/mvschwarz/openrig/pull/3240), [#3191](https://github.com/mvschwarz/openrig/pull/3191))

### Limits to keep in view

- **Restore's overall result:** a rig can still read `fully_restored` while a
  seat restore didn't start, or a seat kept in its external CLI attachment,
  goes unnamed. A seat restore left as a bare shell after "Harness not started"
  still counts as running in `rig ps`. `restore-check` can also say "Restore
  tries …" for a self-attached member that restore leaves out; that member
  isn't restored.
- **Draft-aware delivery ([#3076](https://github.com/mvschwarz/openrig/issues/3076)):** typing after the guard's final check and before
  the paste can still leave the notice beside the person's draft, and text
  typed after the input read before a conditional Enter can still be submitted
  with OpenRig's text. Neither narrowing is checked with the real programs on
  this release.
- **A wide Claude Code footer:** with Claude Code's full-width
  auto-update-failure footer on screen, a seat in the opt-in draft-aware typing
  mode whose input is empty can hold an ordinary send. The message is kept;
  `rig seat held-messages` shows it.
- **Seats at the edit floor can stop for approval, OpenRig's own commands
  included.** A Claude seat at the harness's edit floor can ask before shell
  commands, including read-only `rig` commands. A `standard` or `open` seat now
  keeps the team default; other recorded choices keep their meaning. A seat that
  keeps the team default can still ask before the project's own commands, such
  as running its tests or `git add` and `git commit`. Each prompt waits until
  someone approves it, so a team can stall while nobody answers.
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
  0.7.15 behaves the same): if someone has typed text in the seat's input box
  when managed compaction runs, `/compact` can be sent as part of that text
  instead of as a command. The seat isn't compacted, but `rig compact --state`
  reports the compaction, restore and audit as sent. Make sure the input box is
  empty before compacting, and check that the seat actually compacted. With the
  draft-aware typing guard on, the long preparation prompt can stay unsent (it
  shows as `[Pasted text #1]`), and the attempt stops as
  `preparation_incomplete`.
- **Packaged skills across an upgrade:** a Claude seat that loads the vendored
  openrig-core plugin reads these skills from the plugin and keeps no seat
  copies. A resumed Codex conversation isn't sent its skill catalog again until
  a fresh start; the files are current. When an upgrade changes only one file's
  mode and another file's bytes, and `rig down` had already removed the first,
  the copy is kept and named rather than followed. If saving a skill's new
  record fails, files whose source changed are named missing, as before, and a
  later restore tries again.
- **Linked Codex config files:** when a Codex seat's `config.toml` or
  `hooks.json` is a symbolic link, OpenRig records its hook trust under the
  link's target, as in 0.7.14. A change to key it by the file's own name isn't
  in this release, and such a seat may be asked to review hooks again. With a
  linked `config.toml`, OpenRig can also miss a setting stored for it that
  turns OpenRig's hooks off, and set those hooks up anyway when it moves them
  into `hooks.json`. ([#3078](https://github.com/mvschwarz/openrig/issues/3078))
- **Daemon memory:** 0.7.14's comparison under load established neither equal
  memory nor a regression against 0.7.13. This release makes no memory claim.
- **From 0.7.15:** its limits below still apply, except where this release
  changes them: [#3232](https://github.com/mvschwarz/openrig/pull/3232) repairs the input read behind the busy Codex seat case,
  [#3230](https://github.com/mvschwarz/openrig/pull/3230) changes which seats launch at the edit floor, and [#3176](https://github.com/mvschwarz/openrig/pull/3176) narrows the
  conditional Enter window.

## What changed in OpenRig 0.7.15

This note is for an agent on an install that was just upgraded to 0.7.15.
OpenRig 0.7.15 takes some repeated synchronous work off a busy daemon's read
paths and names more of what it was doing when it stalls. `rig daemon start`
has a 180-second readiness budget for a slow start. Restore tries a saved
conversation when an eligible seat has no saved startup context, and records it
as a gap. Slack previews on
posts to a person are off by default. It adds one database migration. If you
upgraded from 0.7.13 or earlier, also read "What changed in OpenRig 0.7.14"
below, and so on back. For the full capability map, read
`rig context get onboarding-width/public-what-you-can-do.md`. After the upgraded
daemon starts, `rig context get reference/whats-new.md` describes this version.
Without a running daemon, read the packaged `daemon/docs/reference/whats-new.md`.

### After the upgrade

- **Stop, back up, install, then start.** `rig daemon stop` (seats keep running,
  so don't use `rig down`), copy the database file (`rig config get db.path`
  shows it), install 0.7.15 with the existing installation method, then
  `rig daemon start`.
- **One migration runs before the daemon listens.** Migration 165 adds four
  columns and two indexes to `activity_grants`. Going back to 0.7.14 after it
  isn't established; keep the backup.
- **A slow start:** `rig daemon start` now gives the daemon child it started a
  180-second readiness budget, printing "Waiting for daemon child <PID>
  readiness …" about every 20 s. Let it finish, then read `rig daemon status`.
  Synchronous work can run past the budget. A child still not ready when that
  budget is exhausted is reported pending as before; follow that message's
  restart steps before starting again. The longer budget doesn't identify or
  cure the cause of a slow start.
- **The plugins:** the `openrig` plugin's manifests carry the CLI's version,
  0.7.15. openrig-core moves to 0.1.30, because its skills changed.

### Restore, seats and delivery

- **A seat with a resume token but no saved startup context:** for an eligible
  seat in a rig with pods that restore starts in its own pane, restore now
  tries the saved conversation with an empty plan and records the
  `startup_context` gap. A successful resume with that gap makes the rig read
  `partially_restored`: that's the honest result, not a failure. A missing
  conversation or failed start keeps its own status. No saved startup plan is
  replayed; the adapter's ordinary bootstrap and existing skill restoration
  still run. An external CLI attachment is kept, and no-token seats still wait
  for a decision. `restore-check` reads an eligible seat with a token yellow. ([#3177](https://github.com/mvschwarz/openrig/pull/3177))
- **`rig seat restart --keep-conversation`** names `rig launch '<rig>' '<node>'`
  when it refuses a recoverable seat whose tmux session is gone. ([#3135](https://github.com/mvschwarz/openrig/pull/3135))
- **When a daemon stalls,** read `logs/slow-operations.jsonl`: it adds three
  queue sites and three selected steps of an ordinary nodes read
  (`nodes.inventory.build`, `nodes.inventory.activity_sync`,
  `nodes.inventory.terminal_work`). These nodes records are written after a
  slow call completes; a missing record does not rule out unfinished work or
  work outside those steps. ([#3100](https://github.com/mvschwarz/openrig/pull/3100), [#3138](https://github.com/mvschwarz/openrig/pull/3138))
- **Draft-aware pastes** re-check the input right before pasting, and hold
  after recent client activity or when tmux can't be read. An ordinary guarded
  paste waits about 300 ms longer. This is shown by the change's own tests; it's
  not yet checked with the real programs on this release. ([#3097](https://github.com/mvschwarz/openrig/pull/3097))
- **A terminal seat whose tmux session has another name** gets the exact text
  of a send, with no From/To envelope typed into its shell. ([#3074](https://github.com/mvschwarz/openrig/pull/3074))
- **Slack:** when the arrival note is recorded before the answer is routed, an
  answer to a reply in an older thread posts back into that thread; otherwise
  it posts top-level (see the limits below). ([#3120](https://github.com/mvschwarz/openrig/pull/3120))

### Other changes to act on

- **Slack previews on posts to a person are off by default.** An existing
  install stops showing link and media previews after its next connector rewire
  or daemon restart. `rig slack setup --unfurl on` turns them back on, and
  `rig slack status` shows the mode. Earlier previews aren't removed. ([#3157](https://github.com/mvschwarz/openrig/pull/3157))
- **OpenRig's own changed Codex hook declarations are renewed** from its record
  at the start or seat launch that installs a new openrig-core, instead of
  stopping at Codex's hook review. It runs in the daemon's Codex home at start,
  when hooks are on and a Codex seat selected openrig-core, and in each such
  seat's own Codex home at its launch. A person's own choice in any layer
  OpenRig reads keeps the review. ([#3143](https://github.com/mvschwarz/openrig/pull/3143))
- `restore-check` and restore warn when a snapshot's named Codex profile was
  cleared from the current seat. ([#3155](https://github.com/mvschwarz/openrig/pull/3155))
- Runner activity grants are bound to the actual launch, and the
  replacement's activation revokes its predecessor's grant. A grant made before
  this release stays tied to the seat's occupant until then. ([#3060](https://github.com/mvschwarz/openrig/pull/3060))
- `rig context work-install --mission <missing>` warns that the mission doesn't
  exist. ([#3141](https://github.com/mvschwarz/openrig/pull/3141))
- A connected assistant is told to leave `rigId` out of `rig_team` to see its
  own team, and an external inbox grant is told only about the tools it's
  offered. ([#3104](https://github.com/mvschwarz/openrig/pull/3104), [#3140](https://github.com/mvschwarz/openrig/pull/3140))
- The TUI keeps connected assistants' check-in lines when a rig's inventory
  can't be read. ([#3105](https://github.com/mvschwarz/openrig/pull/3105))
- The `openrig` plugin needs Claude Code 2.1.119 or later. ([#3137](https://github.com/mvschwarz/openrig/pull/3137))
- Terminal views find tmux again when its cached path is gone, and a
  `SKILL.md` with CRLF line endings is discovered. ([#3129](https://github.com/mvschwarz/openrig/pull/3129), [#3153](https://github.com/mvschwarz/openrig/pull/3153))

### Limits to keep in view

- **Daemon memory:** 0.7.14's comparison under load established neither equal
  memory nor a regression against 0.7.13. This release makes no memory claim.
- **Restore's overall result:** a rig can still read `fully_restored` while a
  seat restore didn't start, or a seat kept in its external CLI attachment,
  goes unnamed. A seat restore left as a bare shell after "Harness not started"
  still counts as running in `rig ps`. `restore-check` can also say "Restore
  tries …" for a self-attached member that restore leaves out; that member
  isn't restored.
- **Draft-aware delivery ([#3076](https://github.com/mvschwarz/openrig/issues/3076)):** typing after the guard's final check and before
  the paste can still leave the notice beside the person's draft. In the tested
  append-mode schedule Enter was refused and nothing was submitted or deleted;
  this is not a guarantee for every interleaving. The prior conditional-send
  Enter-window case is unchanged.
- **Slack reply threads:** recording the arrival note is best effort: a failed
  write is not retried and that answer posts top-level. Creating the message
  and recording the arrival note are separate writes, so a notification can
  also be posted before the note is recorded, with the same top-level outcome.
  The person's message is kept. ([#3120](https://github.com/mvschwarz/openrig/pull/3120))
- **A wide Claude Code footer:** with Claude Code's full-width
  auto-update-failure footer on screen, a seat in the opt-in draft-aware typing
  mode whose input is empty can hold an ordinary send. The message is kept;
  `rig seat held-messages` shows it.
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
- **From 0.7.14:** its limits below still apply, except where this release
  changes them: the TUI keeps check-in lines ([#3105](https://github.com/mvschwarz/openrig/pull/3105)), and the draft-aware paste
  window is narrower, as [#3097](https://github.com/mvschwarz/openrig/pull/3097)'s own tests show.

## What changed in OpenRig 0.7.14

This note is for an agent on an install that was just upgraded to 0.7.14.
OpenRig 0.7.14 makes concurrent node reads take turns and indexes bounded queue
listings over retained history. In the change's own tests, taking turns kept
health checks and queue reads from waiting behind a whole burst; a comparison
under load didn't attribute that gain to this change. A connected assistant
reaches a seat by its plain name and hears three new errors when it can't.
Connected assistants show in `rig ps`,
`rig_team` and the TUI. It adds three database migrations. If you upgraded from
0.7.12 or earlier, also read "What changed in OpenRig 0.7.13" below, and so on
back. For the full capability map, read
`rig context get onboarding-width/public-what-you-can-do.md`. After the upgraded
daemon starts, `rig context get reference/whats-new.md` describes this version.
Without a running daemon, read the packaged `daemon/docs/reference/whats-new.md`.

### After the upgrade

- **Stop, back up, install, then start.** `rig daemon stop` (seats keep running,
  so don't use `rig down`), copy the database file (`rig config get db.path`
  shows it), install 0.7.14 with the existing installation method, then
  `rig daemon start`.
- **Three migrations run before the daemon listens.** Migration 163 adds the
  `network_installations` table and four columns to `network_bindings`.
  Migrations 164 and 166 build indexes. The author's measurement of 166 took
  3.47 s on 28,976 rows, not a real installation's size, so a large database can
  take longer. The write overhead, and going back to 0.7.13 after these three
  migrations, aren't established; keep the backup.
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
- **The plugins:** openrig-core stays 0.1.29. The `openrig` plugin's manifests
  carry the CLI's version, 0.7.14.

### Reads, seats and people

- **Node reads take turns** through their three synchronous steps (inventory;
  activity; terminal and work). A nodes response is no longer one snapshot
  across those steps, and in a burst each response comes later: about 43 ms
  against 21 ms median in a 24-request burst. One very large rig is still one
  step. ([#3101](https://github.com/mvschwarz/openrig/pull/3101))
- **A plain seat name over MCP** resolves to the seat's actual session: its own
  name, then its pod-member form, then that name's slug, among seats the grant
  can address. Three errors are new: `destination_ambiguous` (pass one of the
  listed candidates), `destination_not_found` (no reachable seat has that name;
  `rig_team` lists the names) and `destination_unchecked` (the team couldn't be
  read; try again). ([#3088](https://github.com/mvschwarz/openrig/pull/3088))
- **Connected assistants** are listed with their check-in line in `rig ps`,
  `rig_team` and the TUI's tables. The check-in is a status, never a gate on
  delivery. ([#3057](https://github.com/mvschwarz/openrig/pull/3057), [#3058](https://github.com/mvschwarz/openrig/pull/3058))
- **Before a first team launches, check the logins it needs.** `rig doctor` and
  setup now explain that a missing login matters when a seat you would start
  runs on that harness. The operator is taught to check before launch;
  `rig specs preview <team> --kind rig --json` shows each seat's runtime.
  ([#3077](https://github.com/mvschwarz/openrig/pull/3077))
- **Registration guidance:** when the readable person registry holds nobody,
  `rig daemon start` and `rig gateway participants` tell the setup agent to
  offer registration. The kernel operator is taught to offer it in its greeting
  and register only on a yes. ([#3041](https://github.com/mvschwarz/openrig/pull/3041), [#3071](https://github.com/mvschwarz/openrig/pull/3071))

### Other changes to act on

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
- `rig queue list --tag <t>` (repeatable, all must match), `--mission` and
  `--slice` filter exactly. ([#3066](https://github.com/mvschwarz/openrig/pull/3066))
- `rig broadcast` prints a held recipient as retained; nothing was typed there.
  ([#3054](https://github.com/mvschwarz/openrig/pull/3054))
- `rig compact --state` names the input check that stopped a managed
  compaction (`inputReadFailure`). ([#3053](https://github.com/mvschwarz/openrig/pull/3053))
- `rig workflow validate` adds a `harness_pin_unchecked` warning for each
  pinned step. ([#3102](https://github.com/mvschwarz/openrig/pull/3102))
- Account erasure also removes OpenRig's own wakes and notices for the
  account's seats. ([#3089](https://github.com/mvschwarz/openrig/pull/3089))
- With `recovery.auto_drive_provider_prompts` on, Claude Code's gated-grants
  trust check is never answered for you. ([#3073](https://github.com/mvschwarz/openrig/pull/3073))

### Limits to keep in view

- **Queue listings:** the new indexes aren't a cure for every stall. Listings of
  active work showed no gain, one case was slower, and writes weren't measured.
  ([#3090](https://github.com/mvschwarz/openrig/pull/3090))
- **Daemon memory:** in a comparison under load, the daemon's resident
  anonymous memory and its memory when idle afterwards had medians about
  23-25 MiB higher than on 0.7.13, but the runs overlapped. Neither equal
  memory nor a regression is established.
- **Draft-aware delivery ([#3076](https://github.com/mvschwarz/openrig/issues/3076)):** an automatic notice can still be left beside a
  draft started during delivery. On a conditional send, one that names the
  conversation it expects, an isolated test with a scripted terminal also showed
  characters typed during OpenRig's last checks before Enter submitted with
  OpenRig's text; that hasn't been tested with a real client or model.
- **The TUI's tables** can drop a connected assistant's check-in line when its
  rig's seat inventory can't be read; `rig roster` still prints it.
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
- **From 0.7.13:** its limits below still apply, except where this release
  fixes them. The runtime fixes cover adding missing guidance on the eligible
  Codex resumes described above and the unquoted pairing description. The fix
  for recognized model pickers is shown by the change's own tests and hasn't
  yet been checked with the real programs on this release. This release also
  changes the operator-first registration and pre-launch login guidance. In a
  few test runs with real agents, the operator offered registration once in its
  greeting, on Claude Code and on Codex (one run each); a no registered nobody,
  and a yes registered the default person. The person saw the offer in 3 of 4
  runs; in the fourth, the setup agent didn't pass the operator's offer on. The
  login guidance worked in both runs tested.

## What changed in OpenRig 0.7.13

This note is for an agent on an install that was just upgraded to 0.7.13.
OpenRig 0.7.13 writes a person a note after they answer a runner's permission
request and wakes the waiting runner on the decision. It tells a receiving agent
what an answer typed at the machine means and how to ask the person back.
`rig daemon start` tells the setup agent to offer to register the person when nobody is registered,
and a usage-limited Claude seat waits for the reset its message states. It adds
three database migrations. If you upgraded from 0.7.11 or earlier, also read
"What changed in OpenRig 0.7.12" below, and so on back. For the full capability
map, read `rig context get onboarding-width/public-what-you-can-do.md`. After the
upgraded daemon starts, `rig context get reference/whats-new.md` describes this
version. Without a running daemon, read the packaged
`daemon/docs/reference/whats-new.md`.

### After the upgrade

- **Back up the database, install 0.7.13, then restart the daemon:** `rig daemon stop`,
  copy the database file (`rig config get db.path` prints its path), install
  OpenRig 0.7.13 using your existing installation method, then `rig daemon start`.
  Your agents keep running through a daemon restart; don't use `rig down`, which
  ends them. Three migrations run on the daemon's first start: 160 and 161 (for
  the experimental hub connector below) and 162 (indexes for session reads).
  Going back to 0.7.12 after them isn't established.
- **The plugins:** openrig-core moves from 0.1.28 to 0.1.29 (its activity relay
  and refocus hooks changed). The `openrig` plugin's manifests now carry the
  CLI's version, 0.7.13. A Codex seat can ask for hook approval after the
  upgrade; see Codex hook review after an upgrade below.

### Answers, setup and seats

- **A runner's permission answer gets a note back to the person:** who decides
  it and in what state, or that it's kept and the tool hasn't run. A runner
  already waiting sees the decision at once. If a person asks what happened to
  an answer, read that note before asking them to answer again. If it says the
  answer couldn't be passed on, follow its retry instruction or use the
  `rig seat decide-permission` command it names.
  ([#3001](https://github.com/mvschwarz/openrig/pull/3001))
- **If you receive a person's answer**, the text you read now says what an answer
  typed at this machine's terminal or TUI means (recorded as `human@host`): act
  on a clear one with the request's own decision command, and don't ask them to
  confirm. When it's unclear, ask them back with a new ask to them
  (`rig queue create --destination <person> …`), never to `human@host`. When the
  default receiving agent asks back, the question reaches the person's Feed and
  their reply decides. Closing a runner's request without deciding permits nothing.
  ([#3030](https://github.com/mvschwarz/openrig/pull/3030))
- **Setup:** when the person registry can be read and holds nobody,
  `rig daemon start` ends by telling the setup agent to offer to register the
  person, with the command to run only on their yes; pass it on. Asking to be
  reachable registers the person as the default directly. In fresh-install
  tests the setup agent passed the offer on in 5 of 6 installs, and a no
  registered nothing. `rig up`, `rig start` and `rig context` start the daemon
  without printing it. A person who talks to the
  kernel operator first isn't offered registration in this release: offer
  `rig gateway human add` yourself. ([#3028](https://github.com/mvschwarz/openrig/pull/3028))
- **A first team's permissions:** in the change's own tests, before launch, the
  kernel operator names the commands the team will ask for, reuses a choice the
  person made, or makes one project-scoped offer, applied on their yes. Don't
  tell the person it means fewer asks: that hasn't been shown. Chained commands
  and OpenRig's own lifecycle commands still ask on Claude seats. ([#3029](https://github.com/mvschwarz/openrig/pull/3029))
- **A usage-limited Claude seat** whose limit message states a reset time parks
  its pending work until then. Don't release it on a timer.
  ([#2917](https://github.com/mvschwarz/openrig/pull/2917))

### Other changes to act on

- **Handover:** a handover whose successor launched but isn't ready says it may
  be running. Look at the pane (`rig capture '<seat>'`) before another handover
  or a fresh launch, either of which ends it. A handover also cleans up the
  retiring occupant's own claims and jobs. ([#3003](https://github.com/mvschwarz/openrig/pull/3003), [#3024](https://github.com/mvschwarz/openrig/pull/3024))
- **Adopted sessions:** release one with `rig unclaim <session>`, then end its
  process and its tmux session. Closing its viewing window only detaches it. A
  fresh launch after that ended the server's last session reopens the server.
  ([#2996](https://github.com/mvschwarz/openrig/pull/2996), [#3006](https://github.com/mvschwarz/openrig/pull/3006), [#3009](https://github.com/mvschwarz/openrig/pull/3009))
- **Connected assistants** show a check-in status against the cadence their
  roster entry states (`check_in_minutes` or `check_in_on_request: true`), as a
  Check-in line in `rig roster show` and `find`. It's a status, not a delivery
  gate, and a cadence is the person's statement, not proof the assistant ran.
  ([#3023](https://github.com/mvschwarz/openrig/pull/3023))
- **Passive SSH host status reads `unknown`** now that routine listings don't
  probe SSH hosts. Use `rig host doctor` to check one. ([#2979](https://github.com/mvschwarz/openrig/pull/2979))
- **Guidance files:** cleanup removes redundant recognized copies of a managed
  block and keeps distinct edited copies. A saved write record lets OpenRig keep
  a person's edits; on a fresh start, a differing block with no write record is
  refreshed and named, while an exact resume or restore keeps it. A recognized
  block whose marker pair is incomplete is named
  (`guidance_block_markers_damaged`) and left as it is; repair the marker by
  hand. If both marker words were changed, it can read as no block. ([#3020](https://github.com/mvschwarz/openrig/pull/3020))
- **Delivery reads truer:** Claude's auto-update failure footers (one clipped form
  too) no longer hold a send, an unrecognised wake result reads unknown, and an
  ordinary one-time park wake is kept and retried while its park is
  current and the failed attempt typed nothing (an unknown effect needs checking;
  repeating waits and usage-limit expiry keep their own lifecycle). ([#2948](https://github.com/mvschwarz/openrig/pull/2948), [#3016](https://github.com/mvschwarz/openrig/pull/3016), [#3011](https://github.com/mvschwarz/openrig/pull/3011), [#3038](https://github.com/mvschwarz/openrig/pull/3038))
- **The TUI:** for a quiet seat the daemon explicitly reads as unknown, the
  list, explorer and agent-detail status rows show unknown. Screen motion still
  shows active, a daemon that serves no activity keeps the screen fallback, and
  the topology graph is unchanged. Feed times use `ui.timezone`. ([#3012](https://github.com/mvschwarz/openrig/pull/3012), [#3022](https://github.com/mvschwarz/openrig/pull/3022))
- **Experimental, at the person's own risk:** `rig network` connects one local
  seat to a hub they already have. The connector uses the MCP SDK, which the
  installed package already included in 0.7.12. The daemon starts it even with
  no binding.
  ([#2993](https://github.com/mvschwarz/openrig/pull/2993))

### Limits to keep in view

- **Not in this release:** a Codex snapshot restore or `rig up --existing` can
  write OpenRig's managed guidance into a tracked `AGENTS.md`, leaving the
  worktree modified; check `git status` after either operation.
- **Not in this release:** the kernel operator's own registration offer, as above
  ([#3041](https://github.com/mvschwarz/openrig/pull/3041)). While nobody is registered, `rig daemon start` repeats its offer
  even after a no; nothing is registered without a yes.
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
- **A first team with Codex installed but signed out:** a Claude person's starter
  team includes a Codex reviewer that waits for a Codex sign-in, and the person
  isn't told beforehand. If Codex is installed, tell the person about the
  possible sign-in wait before the team starts; signing in first was not tested
  as a remedy.
- **The hub connector isn't inert:** it starts, sweeps leftover credential
  folders and schedules local rounds even with no binding; only the hub pass is
  absent. Don't describe it as off. ([#2993](https://github.com/mvschwarz/openrig/pull/2993))
- **The recorder:** a queued begin record can be lost before the durable append,
  and a stalled worker has no acknowledgement timeout. ([#3019](https://github.com/mvschwarz/openrig/pull/3019))
- **Proof reads** are much more responsive, but still pause briefly, and a whole
  read takes slightly longer. It isn't a hard latency bound or an atomic snapshot. ([#2970](https://github.com/mvschwarz/openrig/pull/2970))
- **Usage-limit parking** was tested with `claude -p`'s message; if an
  interactive seat's report lacks it, the seat is retried as before. ([#2917](https://github.com/mvschwarz/openrig/pull/2917))
- **Handover:** a context delivery failure, and a Codex launch failure after an
  undismissed update prompt, can still say "retry" while a successor runs.
  ([#3003](https://github.com/mvschwarz/openrig/pull/3003))
- **Answers:** an ask-back can stop at Claude Code's own permission prompt,
  which the person doesn't see. A receiving agent the person chose can still
  decline to act on a clear answer. A pairing requester's description is quoted
  for the receiving agent but not yet in the request's summary or notices.
  ([#3030](https://github.com/mvschwarz/openrig/pull/3030))
- **0.7.12's limits below** still apply, except that [#2970](https://github.com/mvschwarz/openrig/pull/2970) and [#2948](https://github.com/mvschwarz/openrig/pull/2948)
  are now in this release, runner answers are confirmed and reach a waiting
  runner at once ([#3001](https://github.com/mvschwarz/openrig/pull/3001)), and `rig seat stop` no longer suggests `rig down`
  for an adopted session ([#3006](https://github.com/mvschwarz/openrig/pull/3006)). 0.7.12's not-run list was for that release.

## What changed in OpenRig 0.7.12

This note is for an agent on an install that was just upgraded to 0.7.12.
OpenRig 0.7.12 routes a person's typed, clicked or qualified answers with the
question to the configured receiving agent or the kernel operator to decide.
Answers wait when no receiver is available. Setup's guidance asks the agent to
offer to register the person, which it didn't reliably do in testing. `rig down` stops
only terminals it can show belong to the seat. It adds five database
migrations. If you upgraded from 0.7.10 or earlier, also read "What changed in
OpenRig 0.7.11" below, and so on back. For the full capability map, read
`rig context get onboarding-width/public-what-you-can-do.md`. After the upgraded
daemon starts, `rig context get reference/whats-new.md` describes this version.
Without a running daemon, read the packaged `daemon/docs/reference/whats-new.md`.

### After the upgrade

- **Back up the database, then restart the daemon.** Five migrations run on the
  daemon's first start: 155, 156 and 157 (queue erasure and its batches), 158
  (queue inbox check-ins) and 159 (an index for handed-off rows). If
  `$OPENRIG_DB` isn't backed up yet, copy that file (`rig config get db.path`
  shows it) with the daemon stopped, then `rig daemon start`. Going back to
  0.7.11 after these migrations isn't established.
- **New settings:** `retention.closed_content_days` (`0`, keeps closed work's
  content), `retention.closed_metadata_days` (`0`) and `retention.erasure_ledger`
  (empty, no ledger). Erasing closed work is opt-in. `rig config` shows each with
  its source.
- **The openrig-core plugin moves from 0.1.27 to 0.1.28.** Its activity relay
  and refocus hooks changed (with a new `refocus-state.cjs`), as did the
  agent-operated-software, claude-compaction-restore, openrig-user,
  retiring-and-inheriting-a-seat, seat-continuity-and-handover and
  session-compaction-and-restore skills. A Codex session kept running across the
  upgrade can ask for hook approval until it's relaunched.
- **`rig down` now leaves some terminals running.** It stops only a tmux session
  carrying the seat's own `OPENRIG_NODE_ID`, on the server and session it read.
  For a terminal OpenRig didn't create, or a mismarked or replaced one, it exits
  2 and names the terminal and how to stop it. A seat joined with `rig attach` as
  an external CLI is listed as not stopped, which alone doesn't make it exit 2.
  Tell the person, and stop those by hand if they're theirs to stop.
  ([#2962](https://github.com/mvschwarz/openrig/pull/2962))

### Answers from a person reach an agent

- Answers nothing else reads, such as a host pairing request or a mode's
  scheduled end, use the configured receiving agent or the kernel operator.
  Answers wait when no receiver is available, and nothing decides them
  meanwhile; a direct decision uses the request's own command (`rig host approve`
  or `rig host deny`, `rig seat decide-permission`). An ordinary close isn't
  permission, and kept words aren't a default permit. ([#2923](https://github.com/mvschwarz/openrig/pull/2923))
- Pairing answers go to the receiving agent, and a person can decide directly in
  the TUI's pairing settings. ([#2931](https://github.com/mvschwarz/openrig/pull/2931), [#2935](https://github.com/mvschwarz/openrig/pull/2935))
- A runner's permission answer goes to the receiving agent, which decides while
  the runner waits, so a qualified answer ("only if it's the test file") is
  read before anything acts. The answer is kept and an explicit decision works,
  but the runner's confirmation updates to the person aren't written in this
  release: no Feed confirmation, receiver-state notice or immediate wake. The
  decision reaches the runner at its next read (up to about 21 seconds in
  testing). Decide one directly with `rig seat decide-permission`. ([#2934](https://github.com/mvschwarz/openrig/pull/2934))
- **What to do:** design for an agent to read the person's answer with its
  question and decide. If no receiver is available, say the answer is waiting;
  don't describe it as read or decided. Pairing settings in the TUI also offer
  the direct decision described above.
- **A chosen receiver** (`agents.operator_session`) in an explicit or auto
  permission mode gets no OpenRig allowance for `rig host approve` or `deny`, so
  Claude's review can refuse them; a kernel receiver in auto mode is included.
  The default kernel with the default policy passed at its tested scope.
- **A receiver that was stopped and then started** may not act on an answer
  that waited for it. When it needed to ask back in testing, the question
  appeared in its own conversation, not in the Feed or Steering.

### Other changes to act on

- **Setup's guidance** asks the agent to offer to register the person; in
  testing it didn't reliably make the offer (0 of 5 runs). Registering works
  when the person asks for it (`rig gateway human add`): nothing is registered
  without their yes, an existing default is kept, and no person is chosen
  automatically. A team started from the person's own assistant fits their
  logins, with a review before commit. ([#2924](https://github.com/mvschwarz/openrig/pull/2924), [#2905](https://github.com/mvschwarz/openrig/pull/2905))
- **Harnesses:** `protocol: pi-rpc`, launch wrappers in presets, and Pi
  cross-runtime switches. ([#2870](https://github.com/mvschwarz/openrig/pull/2870), [#2759](https://github.com/mvschwarz/openrig/pull/2759), [#2669](https://github.com/mvschwarz/openrig/pull/2669))
- **A relay connector** that can't accept incoming connections can pull
  (`OPENRIG_RELAY_MODE=pull` in the relay secrets file); push stays the default.
  ([#2844](https://github.com/mvschwarz/openrig/pull/2844))
- **herdr-app:** `rig terminal open <view> --provider herdr-app` opens a view in
  the herdr-app window. Following isn't claimed. ([#2744](https://github.com/mvschwarz/openrig/pull/2744))
- **Queue erasure** for closed-work retention and account deletion, off by
  default. ([#2837](https://github.com/mvschwarz/openrig/pull/2837), [#2843](https://github.com/mvschwarz/openrig/pull/2843))
- **Delivery evidence:** each send records one `transport.delivery_evidence`
  event. Read it as what was known about a delivery, not proof the agent read
  it. ([#2937](https://github.com/mvschwarz/openrig/pull/2937), [#2943](https://github.com/mvschwarz/openrig/pull/2943))
- **Seat self-knowledge:** managed guidance points to skills, help and project
  context; `rig seat status` shows when guidance was written relative to the session's recorded moments, and what the
  refocus hook recorded. ([#2918](https://github.com/mvschwarz/openrig/pull/2918), [#2920](https://github.com/mvschwarz/openrig/pull/2920), [#2916](https://github.com/mvschwarz/openrig/pull/2916))
- **Codex "Hooks need review" with smol-toml 1.9** is fixed; stop working around
  it by hand. ([#2804](https://github.com/mvschwarz/openrig/pull/2804))
- **A start reservation left after a reboot** is archived by `rig daemon start`;
  don't clear it by hand. ([#2915](https://github.com/mvschwarz/openrig/pull/2915))

### Limits to keep in view

- **Not in this release:** daemon pauses of up to about a second while reading
  proof on large mission trees ([#2970](https://github.com/mvschwarz/openrig/pull/2970)), and a delivery stall to a Claude seat
  showing Claude's auto-update failure footer ([#2948](https://github.com/mvschwarz/openrig/pull/2948)). Don't tell a person
  either is fixed.
- **`rig down`** keeps no stored host or boot identity, doesn't guard against
  another program running as the person, and a daemon restart between losing the
  tmux server and the stop wasn't exercised. ([#2962](https://github.com/mvschwarz/openrig/pull/2962))
- **Codex working counter:** a capture that doesn't name its pane keeps the old
  comparison, and a restart that keeps the pane and its process id isn't seen.
  ([#2980](https://github.com/mvschwarz/openrig/pull/2980))
- **Custom blocker IDs** explain the wait but give no event wake; the timer
  remains. ([#2983](https://github.com/mvschwarz/openrig/pull/2983))
- **Runner permission answers** were run end to end with a real receiving agent
  and the example runner, whose requesting agent was a stand-in; a model-driven
  runner waiting on a person's answer hasn't been run. ([#2934](https://github.com/mvschwarz/openrig/pull/2934))
- **An already-running tmux server** keeps its old environment, daemon
  credentials included, until it restarts. ([#2850](https://github.com/mvschwarz/openrig/pull/2850))
- **Delivery:** events are best effort, so a missing event isn't proof nothing
  was sent. A footer row OpenRig doesn't recognize can still hold a delivery ([#2925](https://github.com/mvschwarz/openrig/issues/2925)),
  and a held message's full envelope can stay held; clearing a draft doesn't
  deliver it ([#2515](https://github.com/mvschwarz/openrig/pull/2515)). With unreadable input, `--dangerously-interact` pastes
  with a warning and doesn't press Enter ([#2800](https://github.com/mvschwarz/openrig/pull/2800)).
- **Not run for this release** (not run, not passed): the two-seat Codex journey
  with `AGENTS.md` restore; Codex account-home, upgrade and continuity checks;
  the OpenShell worker's second report; Pi model switches on real providers; ACP
  in a desktop app; Slack directory paging; some Slack setup cases; native
  checks of [#2786](https://github.com/mvschwarz/openrig/pull/2786), [#2799](https://github.com/mvschwarz/openrig/pull/2799), [#2807](https://github.com/mvschwarz/openrig/pull/2807) and [#2813](https://github.com/mvschwarz/openrig/pull/2813) ([#2947](https://github.com/mvschwarz/openrig/pull/2947) partly); a button-and-words
  answer, a non-pairing ask with an explicit owner, Steering's Approve page, and
  the answer and setup checks on a default model; `--wait-for-kernel` ([#2888](https://github.com/mvschwarz/openrig/pull/2888)),
  [#2800](https://github.com/mvschwarz/openrig/pull/2800)'s installed effect, and [#2720](https://github.com/mvschwarz/openrig/issues/2720) beyond one platform. Don't tell a person
  these work.
- **0.7.11's limits below** still apply, except Codex hook setup with smol-toml
  1.9.x ([#2720](https://github.com/mvschwarz/openrig/issues/2720)), fixed by [#2804](https://github.com/mvschwarz/openrig/pull/2804).

## What changed in OpenRig 0.7.11

This note is for an agent on an install that was just upgraded to 0.7.11.
OpenRig 0.7.11 sends ordinary messages and work notices into a person's typed
draft by default instead of refusing them, lets a person reach the team from
their own coding agent (the `openrig` plugin) or an ACP app (`rig acp serve`),
holds a prepared managed compaction until the seat is idle, and clears a
restore that stopped at a prompt. On Linux, a daemon run as a systemd user
service keeps its seats when its unit restarts. It adds five database
migrations. On OpenShell 0.1.6 the worker's maintained cleanup now works, but
the worker still isn't end to end. If you upgraded
from 0.7.9 or earlier, also read "What changed in OpenRig 0.7.10" below, and
from 0.7.8 or earlier, the
[0.7.9 release notes](https://github.com/mvschwarz/openrig/releases/tag/v0.7.9)
too. For the full
capability map, read `rig context get onboarding-width/public-what-you-can-do.md`.
After the upgraded daemon starts, `rig context get reference/whats-new.md`
describes this version. Without a running daemon, read the packaged
`daemon/docs/reference/whats-new.md`; `$OPENRIG_HOME/reference/whats-new.md` can
still be the previous copy until startup.

### After the upgrade

- **Back up the database, then restart the daemon.** Five migrations run on
  the daemon's first start: 150 (node launch wrapper), 151 (Pi account
  switches), 152 (workflow instance spec), 153 (events retention marks) and 154
  (workflow instance root objective). If `$OPENRIG_DB` isn't backed up yet,
  copy that file (`rig config get db.path` shows it) with the daemon stopped,
  then `rig daemon start`. Going back to 0.7.10 after these migrations isn't
  established.
- **New settings:** `transport.draft_delivery` (`deliver`), `acp.to` (empty),
  `daemon.seat_poll_interval_ms` (1000) and `retention.events_days` (`0`, keeps
  every event). `rig config` shows each with its source.
- **The openrig-core plugin moves from 0.1.26 to 0.1.27.**
  Its activity relay and refocus hooks changed, as did the refocusing,
  openrig-user and openrig-skills skills. Managed refresh preserves replaced
  files under `$OPENRIG_HOME/backups/managed-refresh/<id>/`; reapply local edits
  you still need from the preserved copy.
- **Linux, with the daemon as a systemd user service:** the seats move into
  their own scope only when their tmux server next starts fresh; until then,
  stopping or restarting the daemon's unit still takes them down.
- **Tell the person sends now join their drafts** (below). To keep the refusal,
  run `rig config set transport.draft_delivery refuse`; it applies from the
  next send, with no restart.
- **Pi seats:** a Pi seat that declares an absolute `PI_CODING_AGENT_DIR` in its
  `env:` now uses it as its account home and needs a readable `auth.json`
  there, or the launch stops. Prepare one, or remove the declaration to keep
  the managed seat login. Ask the person before changing their spec.
- **herdr-core terminals:** new starts no longer inherit `HC_SCOPE`,
  `HC_TERMINAL_ID` or `HC_TERMINAL_SOCKET`; a daemon or tmux server already
  running with them keeps them until it's restarted.
- **Claude seats that load openrig-core themselves** lose OpenRig's unchanged
  copies of its skills at their next launch, so each skill loads once; the
  launch result warns with the copies removed or kept.

### Sends and drafts

- **Under `deliver` (the default),** an ordinary `rig send` or work notice to a
  seat whose prompt holds a person's typed draft pastes the message at the
  cursor and submits the combined input as one prompt. The result says whether
  submission was confirmed and, when OpenRig saw the draft, that it joined it.
  An unset, unreadable or invalid value follows `deliver`.
- **Still refused or held under either value:** menus, permission prompts, a
  seat's typing guard (`draft-aware`, `hold`), managed compaction's sends and
  `--wait-for-idle`.
- **Under `refuse`,** a send is refused, and a work notice retried once the
  prompt is clear, where OpenRig detects the draft. Claude Code and Codex sends
  now also read the input box before pasting, so a draft only the box shows
  refuses too (`target_needs_input` / `prompt_draft`).
- **The draft-aware typing guard** reads a Claude composer with a statusLine or
  the background task panel, and Claude Code 2.1.319's bare
  `✔ Update installed · Restart to update` row in a narrow pane, so an empty box
  gets the wake instead of `draft_input_unknown`.
- **Held messages coalesce:** a sender's newest held message at a seat retires
  its earlier ones. Read them with `rig seat held-messages <seat>` (each with
  `--id <id>`); an older backlog clears at that sender's next held message or
  with `rig seat retire-held-message`.
- **Stopped seats aren't woken at each daemon start:** their rows stay owed, and
  the start-up log says `waiting=N (not replayed: …)`. That isn't delivery.

### Compaction, restore and handover

- **A prepared managed compaction is held, not re-requested.** When the map is
  complete but `/compact` couldn't go in, the attempt stays `waiting`, marked
  `prepared`, and sends `/compact` at the next idle moment with an empty box.
  `rig compact <seat> --state` shows it; a manual `rig compact` reads
  `already_in_progress`; `--cancel` disarms it. It ends on a context dip, a
  conversation change, a stale map (`prepared_map_stale`: 15 points of growth or
  2 hours) or a map that stops reading ready.
- **The final `/compact` waits out the preparation's own fresh activity** (up
  to about 23 s, against 9 s), so an idle seat that ran out of context compacts
  instead of being refused; a busy seat can wait up to about 14 s longer.
- **A queue wake refused at a prompt** no longer goes in right after
  "Compacted" while the compaction still owes its turn boundary and restore
  request; it goes in at the next idle moment after that step clears.
- **A full restore stopped at a prompt clears itself** once the seat runs the
  conversation it was restoring. If a seat still reads `attention_required`, run
  `rig seat clear-attention <seat>`, with `--reason` after a partial restore or
  a community harness's assisted startup. `proof_superseded` means the restore
  changed mid-check.
- **A Codex helper inside a Claude seat** no longer takes the seat's resume
  token (`transcript_not_this_session`).
- **A Claude rebuild handover may report its priming packet unconfirmed.**
  Submit the existing packet once, only if it's still staged. Never resend it
  blindly or rerun the handover.
- **`on_restore: follow_source`** on a spec's `resources.skills[]` entry
  refreshes that skill from its source on restore; `keep_saved` is the default.

### Working with the team from outside

- **The `openrig` plugin** lets a person use their own Claude Code or Codex
  with their local team: hand it work, follow it, answer the team's questions
  in their own words, and read the result. Install it from the package
  (`claude plugin marketplace add "$(npm root -g)/@openrig/cli/daemon/assets/plugins/openrig"`,
  then `claude plugin install openrig@openrig-app`) or from this repository on
  GitHub. Everyone using the app on a machine acts as the seat it names.
- **VS Code, Copilot CLI and Cursor** start its server with no seat: add your
  own `rig mcp serve --front-door` server with `OPENRIG_SESSION_NAME` set and
  turn the plugin's off. A seatless app can create tasks, send and post as
  `unknown-mcp-<8 hex>`, but can't claim, update, hand off or answer.
- **ACP apps:** `rig acp serve --to <member@rig>` (or the `acp.to` setting)
  makes the team an agent in an app that launches a custom ACP agent, such as
  Zed or T3 Code. Nothing runs until an app starts it, and it uses the daemon
  `rig` uses. A question left unanswered in the app stays open in the TUI and
  Slack. The `@openrig/acp` launcher is packed beside the CLI at the same
  version. See `docs/reference/acp-agents.md`.
- **Assistants through a grant service** are experimental, unsupported and off
  by default: they need your own internet-reachable `rig mcp serve --http
  --grant-service <url>` and an outside grant service. A registered person can
  answer the team's questions from one, and `--task-destination <member@rig>`
  names where its tasks go (`docs/reference/hosted-members.md`).
- **The `relay` gateway connector** is off unless you add a relay binding. It
  hands questions and updates to a bridge the operator runs on loopback;
  "Accepted by bridge" isn't delivery (`docs/reference/gateway-relay.md`).

### OpenShell workers

On OpenShell 0.1.6 the maintained cleanup (`delete-owned`) now works for a
custom image, and recreate and an exact resume passed in our native run. A
restored guest still receives its startup text again, so strict recall after a
restore isn't met, and the worker isn't end to end. The CA fix holds on 0.1.6.
"Never grant the guest access to the daemon's main API
port (normally 7433)."

### Other changes to act on

- Denying or dropping a host pairing request in Steering now gives the requesting machine no access; in 0.7.9 and 0.7.10, that action could return the daemon access token. ([#2884](https://github.com/mvschwarz/openrig/pull/2884))
- **Pairing answers now reach the target's kernel operator.** On a 0.7.11 target with a receiving kernel operator, typed words and Approve or Deny choices in the TUI, Steering or Slack are replies for that agent to read. Receiving a reply neither grants nor denies access. The operator acts on clear intent with `rig host approve <code>` or `rig host deny <code>` and asks back when the answer is unclear. The commands also work from a plain terminal on the target; they use its operator bearer (`OPENRIG_AUTH_BEARER_TOKEN`, or `--bearer <token>`). ([#2900](https://github.com/mvschwarz/openrig/pull/2900))
- **An Approve click on an operator-owned request waits for the operator to act.** A stopped operator keeps ownership; the answer waits in its queue. A stopped or unknown running state is named with the terminal route, without claiming the answer was read. If there is no operator, it cannot receive answers, or OpenRig cannot determine one, the request names that case and uses the agent-free path: Approve and Deny decide directly, and replies lead to another ask rather than denial. File-only replies and the literal `[file reply]` have no words stored on the agent-free ask; they still do not deny it.
- **TUI answers use the daemon's operator bearer when configured.** Ordinary terminal calls keep their separate terminal credential. A missing or wrong action credential leaves the answer unrecorded and shows what to set; this does not weaken the daemon's authentication.
- **Receipt, clarification and outcome are separate steps.** Receipts, agent-free re-asks and outcomes inferred from clicks or closes need the requesting machine to keep polling. An explicit `rig host approve` or `rig host deny` attempts its outcome update directly. An expiry timer closes the ask even if polling stopped; an unanswered expired ask gets no further update. Requests and decisions live in daemon memory, so a restart drops an open request. Approval still must be collected before expiry. This target-side change does not change older targets.

- **Rows on another host:** `rig queue show`, `list`, `transitions`, `update`
  and `block` take `--host <id>`; `claim` doesn't, since only the destination
  seat on its own host claims. `--host` never follows `rig host select`.
- **A seat's unclaimed backlog:** a seat with no escalation route or delegation
  parent gets one `unclaimed-backlog` notice. To route its findings to a
  watching seat:
  `rig edge add <rig> <root seat's logical id> <watching seat> --kind escalates_to`.
- **Claims read `working`** for up to 60 minutes while a Claude owner has a
  live background shell, and 20 while a managed restore is owed.
- **A cross-host handoff that overrides your claim** wakes you with the
  successor's id: stop and coordinate with that seat.
- **Code results:** set an `openrig.code-result/v1` manifest as `evidenceRef`;
  `rig queue artifact <qitemId>` and `rig_artifact_read` return the commit pair.
- **Workflows:** runs keep their own spec; `rig workflow unregister
  <name>[@<version>]` (or `--prune-missing`) removes registered versions;
  `rig workflow trace <id> --full` returns the whole trail; `show`, `trace` and
  `status` print `objective:`.
- **`rig stream emit` timeouts:** repeat with the same `--id`, or check with
  `rig stream list` before emitting again.
- **Launch and setup:** `launch_wrapper` works for local Claude Code, Pi and
  Codex seats; `rig provider switch --seat <pi seat> --to-account <name>
  --account-home <dir> --reason "<why>"` switches a Pi seat's account (`--dry-run`
  first), and a Pi seat with a declared account home starts again; `rig config set` says when
  an environment variable masks the saved value.
- **Linux seats:** when the daemon runs as a systemd user service, the seats'
  tmux server starts in its own user scope (`openrig-tmux-<id>.scope`), so the
  daemon's unit can stop or restart without ending them. Otherwise the server
  starts as before, with one log line giving the reason.
- **Writable terminal tiles** attach as in 0.7.10: the screen in use sizes the
  seat and text reflows on resize. Read-only tiles keep showing without attaching
  or resizing the seat. Web fixed geometry is opt-in through
  `terminal.fixed_geometry` (off by default). As in 0.7.10, Enter or Ctrl-C while
  the first attach is in flight can close that viewer; the agent keeps running,
  so reopen the view. Kept writable tiles from 0.7.8, 0.7.9 or pre-reflow 0.7.11
  need a manual refresh: close only the owned viewer and reopen with
  `rig terminal open`; for `--follow`, use `--no-follow` first, then open a fresh
  view. The agent and conversation are preserved; no automatic migration runs.
  ([#2868](https://github.com/mvschwarz/openrig/pull/2868), [#2757](https://github.com/mvschwarz/openrig/pull/2757), [#2821](https://github.com/mvschwarz/openrig/pull/2821))
- **A Claude seat launched with `--settings` JSON written with spaces** can be
  verified again.
- **`view.changed` is no longer stored,** and `/api/events` no longer sends it.
- **Old history-only events can be pruned, if you choose to.** `retention.events_days` (default `0`, which keeps every
  event) turns on a pass in the retention sweep (at daemon start and daily) that deletes `view.changed`,
  `snapshot.created`, `watchdog.evaluation_fired` and the `queue.created`, `queue.updated`, `queue.claimed`,
  `queue.unclaimed` and `queue.handed_off` events older than that many days; 14 is a reasonable value
  (`rig config set retention.events_days 14`). Every other type is kept at any age, because restore, startup proof and
  the seat readers fold from them, and the newest event is always kept. What you give up: pruned events no longer
  replay from `/api/events` (an older cursor or a large `?replay`), no longer appear in `rig telemetry events` (which
  reports the gap) or in older log and feed entries, and a later change of the setting can't bring them back. A new
  value is read at the next sweep: the daily one, or the next daemon start. The first sweep after turning it on works
  through the old history in short steps while the daemon keeps answering. `retention.enabled false` stops every
  retention pass from the next daemon start.
- **The database file does not shrink by itself.** Pruned rows free pages that new events reuse, which slows the file's
  growth; other tables still grow. To give the space back to the disk: find the file with `rig config get db.path`, stop the daemon
  (`rig daemon stop`), copy the file aside, run `sqlite3 <that file> "VACUUM;"` (it needs free disk about the size of
  the file and can take a few minutes), then `rig daemon start`. Never vacuum the file of a running daemon.
- **With pruning on, `rig telemetry events` reports the pruned ranges.** A page that spans pruned events inside the
  retained window has a `retained_sequence_gap` for each missing seq range and `coverage.status` `partial` (it used to be
  `retained_window`); events pruned from the start of the log show up as `before_retained_floor`.
- **Large fleets:** `daemon.seat_poll_interval_ms` (up to 2000) lowers CPU at
  the cost of activity freshness; keep 1000 if tmux is slow.
- **Terminals:** Herdr follow views work on macOS (protocol 22) and open a
  snapshot (`follow_unsupported`) where live following isn't supported.

### Limits to keep in view

- **OpenShell:** a restored guest gets its startup text again, strict recall
  isn't met, and the worker isn't end to end (above).
- **Drafts:** detection isn't complete. Under `refuse`, an unreadable input box
  lets the send go ahead; under `deliver`, a result may not mention a draft.
- **A post-compaction step can still hold** when the box reads as typed, under
  draft-aware delivery or the typing guard, or after a lost `/compact`. Run
  `rig compact <seat> --cancel`, then send a restore request naming the newest
  restore map, marker and packet. A refused queue wake now waits for that step,
  but recovery at daemon start and a new handoff's wake don't check yet.
- **`keep_saved` skills:** a skill whose source changes between `rig down` and
  the restore comes back missing, named in the restore's warnings; an edited seat
  copy is kept.
- **Terminal tiles** each run one tmux command a second while showing (8 tiles
  used about 6–8% of one core on an Apple Silicon Mac mini).
- **A message held as `draft_input_unknown`** isn't retried, and whether
  managed compaction gets past the update banner wasn't retested.
- **Claude provider switch:** the "probe pane returned to a shell" failure in
  [#2341](https://github.com/mvschwarz/openrig/issues/2341) isn't shown fixed;
  the launcher-script rebuild timeout and `--no-chrome` are fixed.
- **ACP apps** were checked in T3 Code (Beta) 0.1.7 and with a scripted client;
  the unanswered-question notice hasn't run in a live app. A cancel stops
  waiting; the team's work carries on.
- **The `openrig` plugin** hasn't run in Claude Desktop, the Codex app or
  Copilot CLI. **Grant-service assistants** still aren't woken.
- **Claude `launch_wrapper`** hasn't run with zsh, on macOS arm64 or with a real
  installed Claude; an alias or shell function named `claude` fails closed.
- **Going back to 0.7.10** isn't established; an older permission hook also
  gives named-policy Claude sessions no decision until they're relaunched.
- **The other 0.7.10 limits below still apply:** `rig exec` cancels,
  permission requests in seat status, Codex hooks (including
  `rig seat restart --keep-conversation` refusing a Codex seat launched with
  developer instructions), smol-toml 1.9.x, Slack, Claude Code 2.1.319's auto
  mode, Codex snapshot restores and `AGENTS.md`, unretried reminders, SSH host
  status, advisories on a native resume, seats handed over before 0.7.9, `rig`
  in the TUI's shell after a project-local install, the "Startup prompt still
  staged" message, and a partial install from two npm installs at once.
  0.7.10's bare-banner and launcher-script limits are fixed, and its OpenShell
  limit is replaced by the one above.

---

## What changed in OpenRig 0.7.10

The changes from 0.7.9 to 0.7.10, published on 2026-11-08, for an install
upgrading from 0.7.9 or earlier. 0.7.10 added `rig exec` for finite runs on
Claude Code or Codex, sent a held post-compaction step after two idle polls that
can't read the input box, left every tmux mode before a delivery, and showed
agent spec advisories at launch. Its OpenShell line below is corrected.

### After the upgrade

- **Restart the daemon** to load the new code: `rig daemon stop`, then
  `rig daemon start`. This release adds no migrations.
- **The bundled openrig-core plugin goes from 0.1.25 to 0.1.26.** Its Claude
  hooks add a `PermissionRequest` hook that reports permission requests to seat
  status, and its refocus hook and the refocusing skill's trace script changed.
  Managed refresh preserves replaced files under
  `$OPENRIG_HOME/backups/managed-refresh/<id>/`; reapply local edits you still
  need from the preserved copy.
- **Check agent specs before relaunching seats:** run `rig agent validate <path>`
  and read any `agent spec advisory` line. A profile's `uses.<category>` written
  as a single value now selects that resource; if the resource pool doesn't hold
  it, a member using that profile fails to resolve with "not found in resource
  pool". Ask the person before you change their spec.
- **Codex hooks:** a Codex seat kept running across the upgrade can show "Hook
  failed — plugin contents changed; hook approval required" until relaunched; in
  0.7.9's upgrade test, one seat restarted with OpenRig's managed restart showed
  no review afterwards.
- **OpenShell:** rebuild a guest image with this release's `guest.py` before
  using it; the CA repair is in that file, which the image carries.
- **Codex tool commands use a non-login shell:** managed Codex seats now pass
  Codex `-c allow_login_shell=false`, so plain `rig` works however OpenRig was
  installed, with a Codex that supports `allow_login_shell` (checked in Codex's
  source at 0.162.1 and 0.166); not yet run with a live Codex seat. Setup that lives only in login or rc files, and shell functions and
  aliases, may be missing from tool commands, and a model request for
  `login: true` gets Codex's refusal, "login shell is disabled by config". To
  defer to Codex's own setting, run `rig config set launch.codex_login_shell
  true`; a login file that sets `PATH` outright can then hide `rig`. It applies
  at each seat's next launch, and a restart in place keeps the running choice.
  ([#2613](https://github.com/mvschwarz/openrig/pull/2613))

### Finite runs: `rig exec`

`docs/reference/acp-agents.md` is the rule. Read it before handing a row to
Claude Code or Codex.
- **Install the adapters first:** `@agentclientprotocol/claude-agent-acp`
  0.101.0 and `@agentclientprotocol/codex-acp` 2.5.0, as that page shows.
  `rig exec harnesses` reports the adapter and native versions it finds.
- **Run:** `rig exec run <row> --harness claude` (or `codex`). `--plan` shows
  what would run and starts nothing; `--wait` waits for the outcome. A connector
  owns the run, so leaving `--wait` or closing the terminal doesn't stop it.
  Running it again returns the row's run instead of sending the task twice;
  `--again` starts another turn once that run has ended.
- **Read the outcome** with `rig exec status <runId|row>`. `interrupted` means
  the connector died without recording an outcome, so the outcome is unknown. A
  `completed` turn is the agent's report, not finished work: check the work
  before you close the row. `--wait` exits 0 for `completed`, 2 for any other
  outcome and 3 when you stop waiting.
- **Cancel** with `rig exec cancel <runId>`, not `rig acp cancel`. An
  acknowledgement isn't a settled shutdown, and it says nothing about further
  spend.
- **Usage and cost** the agent reported are on the row's outcome note, for
  `rig acp run` too, each with its source; what it didn't report reads unknown.

### Compaction and delivery

- **A held post-compaction step goes in.** After two idle polls in a row that
  can't read a seat's input box, the next poll sends the step (the turn
  boundary, the restore request or the audit). `rig compact <seat> --state` and
  `rig seat status` say it went in over a box OpenRig couldn't read; they never
  call that box empty. A draft OpenRig can't recognise in that box may receive
  the restore text.
- **Still held:** a box that reads as typed, with or without a suggestion; a
  seat whose draft-aware delivery or typing guard holds OpenRig's input; and the
  step after a `/compact` whose result was lost. To take over a held restore by
  hand, run `rig compact <seat> --cancel`, then send the seat a restore request
  naming its newest restore map, its restore marker and its packet. A step
  already being pasted can still land.
- **tmux modes:** a send or wake now leaves every tmux mode in a seat's pane,
  including a chooser, customize or clock mode a person has open. If a send is
  still refused for a tmux mode, the refusal names why leaving failed.
- **A scrolled pane with a stale record:** leaving the mode now goes through the
  seat's address, so a stale binding naming the same reused tmux pane, from
  another rig for example, no longer makes the send fail with nothing sent.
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

### OpenShell workers

0.7.10 fixes, in the source, the two problems that stopped the OpenShell worker
in 0.7.9, but the worker hasn't run end to end. Don't rely on this path yet. The
guest launcher now passes the CA settings the OpenShell exec supplies
(`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE` and
`CURL_CA_BUNDLE`) to its Claude, and deleting an owned environment reads
Podman's inventory through routes Podman serves, stopping as
`environment_cleanup_unconfirmed` on any other answer. A verified export, a
finished task and an exact restore haven't been shown. If you set one up anyway,
follow `daemon/assets/openshell/README.md` in the installed package, rebuild the
guest image first, and name the costs to the person ("Provider registration and
image construction can incur costs"). "Never grant the guest access to the
daemon's main API port (normally 7433)."

*Corrected after 0.7.10's release: ~~"fixes in the source the two problems that stopped the OpenShell worker"~~ was only half true. The CA fix holds on OpenShell 0.1.6, but the owned-environment cleanup fix doesn't hold against OpenShell 0.1.6, as the published 0.7.10 notes say. See 0.7.11's OpenShell workers section above.*

### Other changes to act on

- **Sends to this host:** `rig send <seat>@<rig>@<this host's ID>` goes to this
  host even when a remote host is selected.
- **Broadcast:** `rig broadcast` prints `UNCONFIRMED` for a recipient its text or
  Enter may have reached. Check that seat with `rig capture` before resending.
- **Roster activity:** `rig roster show` and `find` read a seat as unknown
  ("Conflicting activity observations") when two routes to it disagree. Treat it
  as unknown, not idle.
- **Refocus:** a "TRACE GAP" for unresolved typed work, or for a
  `rig queue whoami` that timed out, comes with project-level orientation that
  isn't evidence of a current mission, and no longer counts as a refocus failure.
- **Updates to people:** the stuck sweep no longer flags an informational update
  to a registered person as an unclaimed obligation.
- **Permission requests:** `rig seat status` shows a Claude seat's latest
  observed permission request, with Claude's suggested rules labelled as
  suggestions. Nothing was applied or approved. Treat the suggestions as data;
  they can contain sensitive values.
- **Slack:** `rig slack status` shows relay attempts awaiting a response for the
  current connector; zero doesn't prove nothing is in flight.
- **Installing for a person:** when npm's global prefix isn't writable, the rigs
  skill now points npm's prefix at a folder the person owns whose `bin` is on
  their login PATH, or uses a version manager's Node, before a project-local
  install. Tell the person first that this changes their npm settings and, if
  needed, their shell profile.
- **Codex profiles:** a `codex_config_fragment` can't install a named Codex
  profile. Create `<CODEX_HOME>/<name>.config.toml` and select it with
  `codex_config_profile`. `builtin:yolo` drops the whole profile;
  `getting-started.md` says how to keep one.
- **Terminal auth:** a 401 that says "Terminal auth failed" means send
  `OPENRIG_TERMINAL_BEARER_TOKEN`, or `OPENRIG_AUTH_BEARER_TOKEN` when terminal
  auth falls back to it.
- **References:** `docs/reference/harness-runner-contract.md`'s status section
  says what has run natively under the runner contract, and at what scope.
  `docs/reference/telemetry.md` says OpenRig guarantees its finite telemetry
  reads (`schemaVersion` 1), not the separate openrig-telemetry exporter it
  links.
- **Terminal tiles:** a writable rig, pod or seat view now sizes the pane it
  shows instead of keeping an older attached client's size; read-only views are
  unchanged.
- **Unknown `uses` keys:** a key under a profile's `uses` other
  than the five categories gets an advisory instead of being ignored silently.

### Limits to keep in view

- **OpenShell** hasn't run end to end on 0.7.10 (above). A cleanup error that's
  thrown still omits its stage and whether its delete was sent. A
  same-generation reconciled launch opens no viewer, so run
  `rig environment connect` yourself; non-text startup actions aren't supported
  on environment seats.
- **`rig exec`:** no real adapter has run under it yet; one run per row,
  detached ownership and reconciling were checked against a stand-in agent.
  Concurrent runs, long or background tasks, recovery across a reboot, MCP
  servers and Windows aren't covered. A Ctrl-C just before the connector is
  launched isn't caught by `--wait`.
- **Draft-aware delivery to Claude:** a narrow Claude pane showing
  `✔ Update installed · Restart to update` on its own line can still hold
  deliveries at an empty prompt, queue wakes included; 0.7.10 doesn't recognize
  that bare banner. A held message isn't replayed automatically by that path.
- **Seats handed over before 0.7.9** keep their adopted origin until a later
  launched handover or managed launch records a new session. Until then
  `rig seat stop`, `clean` and in-place restart refuse them, and now say why.
  Don't use `rig unclaim` to get around it: that ends OpenRig's management of
  the seat.
- **Permission requests in seat status** show only the latest one, held in
  memory for five minutes and lost on a daemon restart.
- **Agent spec advisories** don't show for a native resume that continues a
  saved conversation.
- **The other limits in the
  [0.7.9 release notes](https://github.com/mvschwarz/openrig/releases/tag/v0.7.9)
  still apply:** open updates for a person, Slack,
  SSH host status, shared asks, permit records, existing seats, Codex hooks, and
  grant-service assistants not being woken. 0.7.9's limits on a restore request
  held after compaction, `rig broadcast`'s `FAILED`, what has run under the
  runner contract, and Codex seats' `rig: command not found` are fixed or
  changed. The limits in the
  [0.7.8 release notes](https://github.com/mvschwarz/openrig/releases/tag/v0.7.8)
  that 0.7.9 didn't fix or change, and the
  [0.7.7](https://github.com/mvschwarz/openrig/releases/tag/v0.7.7) and
  [0.7.6](https://github.com/mvschwarz/openrig/releases/tag/v0.7.6) limits, still
  apply.

---
