# Local Studio

Studio trusts programs that can connect to its loopback ports, including programs run by other OS users on the same machine. They can use Studio with owner access. Studio is meant for a computer or isolated environment whose local users and programs you trust.

Studio keeps loopback Host checks and checks write Origins; it does not admit arbitrary web origins.

With the web UI enabled, OpenRig’s normal local web entry opens the managed Studio page. Core’s API keeps its existing endpoint. The UI host and SDK supervisor start and stop with the daemon. The classic UI, OpenRig's older web UI, is at `http://127.0.0.1:<daemon port>/classic/`, for a browser on this machine only; see [Moving from the classic UI](classic-ui-migration.md).

Studio configuration, registered extensions and data live under `OPENRIG_HOME/studio`, or the existing `OPENRIG_STUDIO_DIR` selection. Updates use the SDK’s managed workspace and preserve owner settings and data. Code remains in the installed OpenRig package: Studio's page and its server ship inside `@openrig/cli`, and so does the Studio SDK that runs Studio's apps, built from the `@openrig/studio` npm package at the exact version OpenRig pins (`0.9.0-pre.6`).

## No sign-in door

By default Studio has no sign-in: it answers only this computer. To put your own admission in front of it, such as a sign-in, set `studio.environment_file` to a JSON file that names a door, a server hooks module that Studio's UI and its SDK both load (the Studio package's `server/door.md` describes the file and the module). Core reads and checks the file at every Studio start. If it can't be read or fails a check, Studio stays off: `/healthz` shows `studio.state` as `failed` with the reason, and `rig daemon start` prints it. Fix the file, or clear it with `rig config set studio.environment_file ""`; Studio starts on the daemon's next try, with no restart.

## Turning off the Press

Studio schedules each team's daily post, the front page and the workstream journals as reminders registered by `openrig-studio`. To turn
that off and keep it off:

```bash
rig config set press.enabled false
rig daemon stop && rig daemon start
```

The setting is read at every Studio start (`OPENRIG_PRESS_ENABLED` sets it too); the default is `true`. With `false`, Studio registers
no Press reminder and stops the active ones `openrig-studio` registered, recording why; `rig watchdog list --all` still shows them.
Reminders you, a seat or anyone else registered keep running, as do another Studio's (those naming a different `--config`). Turning it
back on and restarting sets the reminders up again, without duplicates; one you stopped yourself with no reason stays off.

Turning Studio itself off (`ui.enabled false`) stops no reminder and removes no one: change `press.enabled` while Studio is on if you
want the reminders stopped.

## Turning off the Needs you notes reminder

When it starts, Studio makes sure one daily reminder keeps each person's Needs you notes up to date. It is a watchdog reminder, every 24
hours, to the seat `agents.operator_session` names, which runs the packaged `needs-notes` skill. Studio registers it only when none is
active, and never registers a second one.

To turn it off on this computer, stop that reminder with no reason, and it stays off, across restarts too:

```bash
rig watchdog list --full     # the needs-notes reminder is the periodic-reminder whose spec names the needs-notes skill
rig watchdog stop <jobId>
```

Studio reads a reminder stopped that way as the person's choice and doesn't register it again. A stop with `--reason` doesn't count
as that choice, so Studio registers a new one at its next start.

A Studio started with its own config file (`--config <file>`) also takes `"needsNotes": false` in that file: Studio then doesn't
register the reminder at all. That doesn't stop one already registered; stop it as above. The Studio that OpenRig starts writes its own
config at every start and has no setting for this yet, so on that Studio use `rig watchdog stop`.

## What Studio needs

Studio runs on the Node.js that runs OpenRig. Three parts of it need more on this computer: Sign-ins needs Python 3 to sign agents in to Claude and Codex, the Terminal app's Shell tab needs ttyd, and Herdr in the browser needs ttyd and Herdr. A later release moves the Claude and Codex sign-ins to Node, so Studio won't need Python 3. Each is described below.

Studio starts with three apps on: Files, Writing and Terminal. A new Studio starts with those and a folder for Writing; a Studio you already set up keeps its own choices. It ships other apps turned off: `rig ui apps` lists every app it ships and whether each is on, and `rig ui enable-app <id>` turns one on (Studio restarts for a moment). Apps can also show a local preview of your own project, under Your product.

### Reading an agent's terminal with a screen reader

An agent's Terminal tab can give its output to a screen reader. It's off at first, because a busy terminal can be noisy. In the Terminal tab, press Tab until you reach Terminal options (a "…" button beside Live, which appears when it has the keyboard's focus), open it and choose Turn on screen reader mode. This browser remembers the choice for every agent's terminal. While it's on, the button stays in view, and the same menu turns it off. When more than about 20 lines arrive at once, it says there's too much output, then reads the last lines on the screen once the output stops. Read the terminal line by line to hear the rest.

### The Terminal app's Shell tab needs ttyd

The Terminal app's Shell tab, a shell on this computer, needs [ttyd](https://github.com/tsl0922/ttyd). The rest of Studio works without it, each agent's own Terminal tab included. Without ttyd, the Shell tab says "Terminal needs ttyd on this computer." with the reason "ttyd isn't installed on this computer. Install it (https://github.com/tsl0922/ttyd), then start the Studio again: a local Studio starts its own shell." and a Check again button.

Install ttyd as [its README](https://github.com/tsl0922/ttyd#installation) describes, for example:

- on macOS, `brew install ttyd`, or `sudo port install ttyd` with MacPorts;
- on Debian or Ubuntu, `sudo apt install ttyd`;
- on Linux with snap, `sudo snap install ttyd --classic`;
- otherwise, a prebuilt binary from the project's [releases page](https://github.com/tsl0922/ttyd/releases).

Studio finds ttyd on the PATH the daemon starts with, or at the absolute path that `STUDIO_TTYD_BIN` gives there. It checks once, when Studio starts, so after you install ttyd, start Studio again by restarting the daemon: `rig daemon stop && rig daemon start`. Agents running in tmux keep running.

### Herdr in the browser needs ttyd and Herdr

Studio shows its [Herdr](https://herdr.dev) buttons only while Herdr is installed and running on the computer that runs OpenRig, and never on a phone-width screen. Which ones you see depends on where your browser is:

- **On the computer that runs OpenRig**, they open the Herdr app there. On the Agents page, this computer's page has **Open in Herdr ↗** (every agent's terminal side by side) and a rig's page has **Open the rig in Herdr ↗** (that rig's agents). An agent's page has an **Open in ▾** menu with **Terminal** (here, in Studio) and **Herdr on <computer>** (that agent in a space of its own, or brought to the front if Herdr already shows it).
- **From another computer**, through Tailscale Serve for example, only this computer's page on the Agents page has **Open in Herdr ↗**. It's a link that opens your team's Herdr session in a new browser tab, at `/team/` on Studio's address. A rig's page and an agent's page show no Herdr button there; an agent's page keeps its Terminal tab. Through an SSH-forwarded port, Studio is asked for at `localhost` with nothing proxying it, so it treats the browser as the computer that runs OpenRig: the buttons are the ones above, and they open the Herdr app on that computer.

The link from another computer needs two programs on the PATH the daemon starts with, ttyd (installed as above) and `herdr`, and a Herdr session that is already running: the one `HERDR_SESSION` names, or Herdr's default session. If `HERDR_SOCKET_PATH` points anywhere other than Herdr's own location for that session, the link isn't offered, and the daemon's log says why. Studio picks up a Herdr session started later within about 15 seconds. It doesn't create a session or start an agent. Without ttyd or `herdr`, the link isn't offered, and the daemon's log says which one is missing, for example "Herdr in the browser: ttyd isn't installed on this computer." After installing either, start Studio again by restarting the daemon: `rig daemon stop && rig daemon start`. Until then, `/team/` opened directly answers 503 and names `STUDIO_TEAM_SOCKET`; OpenRig sets that for you, so there's nothing to set by hand.

To install Herdr, run `curl -fsSL https://herdr.dev/install.sh | sh`, which `rig setup` also runs by default unless you pass `--no-herdr`. Herdr in the browser works on Linux and macOS, not Windows.

### Sign-ins

Sign-ins is where you sign this computer's agents in to Claude, Codex, GitHub, Vercel and Tailscale, and connect 1Password. Signing in to Claude and Codex needs Python 3 (the `python3` command), and each sign-in needs the command-line tool the agents use, on their PATH: `claude` and `codex`, and `gh` and `vercel` for GitHub and Vercel. A later release moves the Claude and Codex sign-ins to Node, so Studio won't need Python 3. Without Python 3, Sign-ins says it needs it, and the Claude and Codex cards say the agents keep their own sign-in. GitHub's sign-in doesn't need Python. To check for it, run `python3 --version`, and if it's missing, install Python 3 from your system's packages. Tailscale stays off unless the computer's owner sets it up. Sign-ins looks for those tools once, when the daemon starts: after installing one, run `rig daemon stop && rig daemon start`. Until then, starting that tool's sign-in says it isn't installed, and the other sign-ins keep working.

To sign in, open Sign-ins in Studio, choose the service's card and select Sign in:

- **Claude:** open the link, sign in, and paste the code back.
- **Codex:** approve the device sign-in in your browser.
- **GitHub and Vercel:** complete their device sign-ins.

A sign-in is saved for this computer's agents, and Sign out ends it. Claude is signed in the way the agents run it: in the Claude home that the daemon's `CLAUDE_CONFIG_DIR` names, or in Claude's default home (`~/.claude`) when it names none. An agent whose own settings use a different `CLAUDE_CONFIG_DIR` isn't covered by Studio's sign-in.

### 1Password

Connecting 1Password lets agents use secrets from it. You need a 1Password account where you can create a service account. For agents to use the secrets, this computer also needs 1Password's command-line tool, `op`; without it the 1Password card's status says "unsupported", though connecting still works.

1. In 1Password, create a service account with read access to the vaults you choose, and copy its token. It starts with `ops_`.
2. In Studio, open Sign-ins, choose 1Password, paste the token and select Connect. The token is stored on this computer and never shown again.
3. Add each secret an agent needs as an environment variable name and a 1Password reference, for example `API_TOKEN` and `op://Vault/Item/field`. You can add up to 32.

The page shows only variable names, references and state, never a value or the token. Disconnect removes the stored token, and revoking the service account in 1Password ends its access everywhere.

An agent runs a command with those variables through `openrig-credentials`. OpenRig doesn't put it on the agents' PATH, so run it by its path. With Studio in its default folder, `~/.openrig/studio`:

```sh
~/.openrig/studio/.studio-release/current/studioApps/providers/studio-secrets/bin/openrig-credentials.mjs run --only NAME -- <command>
```

`--only` takes the variable names to pass, separated by commas. 1Password's `op run` fills in their references for that one process and masks the values in its output. With another OpenRig home or Studio folder, start the path from that Studio folder instead.

## Saving files in folders Studio serves

The `files.studio_socket` setting names the local socket of Studio's Files service (`rig config set files.studio_socket <absolute path>`, then restart the daemon: Core reads it only when it starts). With it set, Core saves a file in a folder Studio serves through Studio, including a save that reaches Core from a paired machine. Studio keeps version history only for the folders it's configured to version. In those folders, changes saved this way appear in that history under the person who made them. Files in other folders, Studio's or not, have no versions, and files in folders Studio doesn't serve keep Core's own save. With the setting empty, the default, Core saves every folder itself.

With it set, Core never falls back to its own save for a file that may be Studio's: if Studio's Files service doesn't answer, that save fails and says so. From the daemon's start until Studio first answers, every save fails, because Core can't yet tell Studio's folders from the others. After that, saves to other folders continue while Studio is away.

## Reaching it through Tailscale Serve

If you put Tailscale Serve in front of Studio's page (`tailscale serve` to the UI's loopback port), Core reads that Serve configuration and lets Studio answer at its Serve address too. It restarts Studio when the configuration changes, and drops the address when you remove Serve.

Through Serve, requests reach Studio from this machine's own loopback, so **anyone who can open the Serve address uses Studio as you, the owner**. On your own tailnet that's you and your devices. On a shared or company tailnet, it's every member who can reach that address. Limit it with your tailnet's access controls, or don't serve Studio there.

## Keep Studio off the public internet

Studio has no sign-in, so don't put it on the public internet. Tailscale Funnel puts an address on the public internet, and Studio refuses what comes through it in two ways:

- **A request that Tailscale marks as coming through Funnel.** Tailscale's daemon marks requests on an HTTP funnel from version 1.72. Studio answers each one with 403 and a page that says: "This Studio has no sign-in, so it doesn't open from the internet. Open it on its own computer or over your tailnet."
- **A funnel the mark can't cover.** Core reads what's funneled on this machine and tells Studio. When a funnel reaches Studio in a way the mark can't guard, such as a TCP forward, or a Tailscale daemon older than 1.72 or whose version Core can't read, Studio refuses every request, on this computer too, and shows: "Anyone on the internet could reach this Studio: Tailscale Funnel shares it, and it has no sign-in. So it's closed, on this computer too, until you stop sharing it with Funnel (tailscale funnel reset)."

Core reads Tailscale's Serve status every 30 seconds. That's how often Core looks, not the longest a funnel can go unnoticed: an unmarked funnel added since Core last read the status can reach Studio until a later read sees it and Studio has restarted, and a read or a restart that fails makes that longer. When Core can't read the status, Studio keeps what Core last told it, and a Studio started while the status can't be read isn't told what's funneled. So a Studio that isn't closed hasn't proved that no funnel reaches it.

Core detects only Tailscale Funnel. Any other way of putting Studio on the public internet, such as another tunnel or a proxy in front of it, isn't detected, and Studio doesn't close for it, so don't use one. To use Studio from another computer, forward its port over SSH, or put Tailscale Serve in front of it on a tailnet whose members you trust (above).

If Core can't read the Serve configuration at first start, Studio starts on loopback only. If a later refresh can't read it, Studio keeps its current running addresses. In either case, `/healthz` shows `studio.serveConfig` as `unread` with the reason. Core reads it only through a `tailscale` CLI on its own PATH. On a Mac it never runs the Tailscale app's own binary, which opens the app when it isn't started from a terminal.

## Finding the address for another computer

Run `rig ui open --json` to read Studio's addresses without opening a browser. `--print` still prints only
its usual local address. JSON keeps that same address in `url`; it never chooses one of
several Tailscale addresses for you.

A successful lookup has `studioRead: "read"`. When `studio.state` is `ready`, `studio.url` is the local
page, `studio.upstream` is the running Studio page's own local address, and `studio.served.origins` lists the Tailscale addresses used by the running
Studio. `studio.served.publicOrigins` identifies the Funnel subset. Preview slots aren't included.

Read `studio.serveConfig` too. `state: "read"` with empty address arrays means Core found no matching
root Serve/Funnel proxy for the running Studio page. `state: "unread"` means it could not read the
configuration; the listed addresses, if any, are retained from the running setup. Missing fields mean
unknown, as with an older daemon. These results do not rule out another way to reach Studio.

Use the address you know the person can reach, or offer labelled choices: Serve requires access to your
tailnet. Don't use a Funnel address: Studio refuses requests that come through Funnel (see "Keep Studio off the public internet" above). A loopback address
(`127.0.0.1`, `localhost`, `[::1]`) works only on Studio's computer. Add the page path to any chosen address, such as `/needs`, `/home` or `/work`.

If the health request fails, JSON says `studioRead: "unread"` and gives the reason. If `OPENRIG_UI_URL`
or its legacy alias overrides the address, JSON says `studioRead: "skipped"`: the daemon was not read.
If Studio is starting, failed or absent, the top-level `url` can be the daemon's status page rather than
Studio. These reports don't test reachability from the person's computer or change who can use Studio.
