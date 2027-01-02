# OpenRig setup reference

This is the full reference for installing and running OpenRig, written for the agent doing the setup and for anyone
who wants the detail. The short version for people is [Getting started](quickstart.md).

## For the agent doing the setup

The `rigs` skill is the procedure: follow it in order. This page is what it looks things up in.

- **Done** means the person is talking to the Operator, OpenRig's own agent, in a visible OpenRig view. A healthy daemon, a started kernel
  or an opened window isn't done on its own. If they'd rather talk later, the handoff is still pending: say so, and
  leave them the exact command.
- **Read readiness; don't assume it:**
  - **The kernel:** the `Kernel:` line in `rig status`, and `rig ps --nodes --rig kernel`.
  - **A team:** `rig ps --nodes --rig <team>`.
  - A missing or unknown signal isn't ready.
  - `rig up` exiting 1 with `Status: partial` and `Startup attention` means a seat is waiting at a prompt. Answer it,
    or ask the person to, then run the `rig seat continue <seat>` it names.
- **Prerequisites:** check the person's existing toolchain first (mise, nvm, Homebrew or the nodejs.org installer)
  and the PATH. Use what's there. Don't change a shared Homebrew's ownership, and don't make a local workaround the
  standard route. If Node.js is installed after your session started, check that new shells and the session's hooks
  can find it. In one published-0.6.11 Mac run, OpenRig's Claude hooks reported `node: command not found` until the
  PATH was fixed.
- **Ask once, then reuse the answer:** the provider (Claude Code, Codex or both), Herdr, Ghostty on macOS,
  remembered command allowances, and the team.
- **Before changing their machine:** say what applies to their route, then wait for a yes. See
  [what OpenRig changes on your machine](../../README.md#what-openrig-changes-on-your-machine).
- **When something stops:**
  - [Incomplete setup and restart](#incomplete-setup-and-restart) maps what you see to the next action.
  - [What can interrupt installation and the OpenRig view](#what-can-interrupt-installation-and-the-openrig-view)
    covers the view.
  - [Headless or SSH handoff](#headless-or-ssh-handoff) covers no-display cases.
  - A timed-out command may still have taken effect. Read `rig ps` or `rig seat status <seat>` before you run it
    again.
- **Don't:**
  - relaunch a team to reopen its view;
  - start another seat to clear a prompt;
  - build the person's project yourself. Give the goal to the Operator.

## Before you start

Setup and launch are separate: declining `rig setup` avoids its `~/.tmux.conf` change, but starting Codex seats can
still write workspace trust and selected MCP/config fragments. `runtime.codex.hooks_enabled=false` controls hooks;
it isn't a no-global-config option. Setup has no project-only mode. Trusted project `.codex/config.toml` settings
don't redirect OpenRig's home-config writes. A separate selected `CODEX_HOME` keeps Codex config, login and sessions
together in that home; it needs its own working sign-in and doesn't relocate `~/.tmux.conf`. A new home, such as one
made inside a project to avoid these writes, has no login, so a team can't start on it until it's signed in. To keep
your existing login, keep your home (`~/.codex`, or `~/.claude` for Claude Code) and accept these few writes there.
Don't copy credentials into a project to get around them.

> **What OpenRig changes on your machine**
> - **Install:** `@openrig/cli` goes in globally with npm.
> - **Setup:** `rig setup` adds an OpenRig block to `~/.tmux.conf`. It can install tmux (with Homebrew on macOS), and
>   Herdr unless you pass `--no-herdr`. Plain `rig setup`, which is what the one-command install runs unless you give it
>   `--providers`, checks both Claude Code and Codex and may install a missing one; `rig setup --providers claude`
>   (or `codex`), or the same option on the one-command install, limits it to yours.
> - **Starting OpenRig, for the coding agent you use** (paths are the usual defaults):
>   - Codex: hooks, workspace trust and team-selected config fragments (including MCP) in the selected
>     `CODEX_HOME/config.toml`, default `~/.codex/config.toml`. These affect other Codex sessions using that home.
>     OpenRig's activity hooks go in `hooks.json` beside it instead when that file exists, unless your own hooks are
>     only in `config.toml`; when that changes they move, keeping any you turned off and their trust.
>     Activity hooks use a daemon-owned relay copy under `OPENRIG_HOME/runtime/assets/`. Existing hooks migrate
>     once to that stable path; moving the same OpenRig version to another Node installation then leaves hook
>     commands and trust records unchanged. The daemon refreshes the copy from its own shipped relay at startup.
>   - Claude Code: workspace trust in `~/.claude.json`, plus activity hooks and context collection in each managed
>     launch's own settings, not your project's files; your own status line takes precedence. A Claude session that's
>     already running and joins a team inside tmux (with `rig attach --self`, for example) gets OpenRig's status line
>     in the project's `.claude/settings.local.json` instead, unless that file already sets your own. `rig down` takes
>     OpenRig's entries back out of that file once no Claude seat uses that directory.
>   - Discovery skills go in `~/.claude/skills` and `~/.agents/skills`.
>   - Each seat's `CLAUDE.md` or `AGENTS.md` gets OpenRig's managed blocks (culture, identity, onboarding). One more
>     line, pointing an agent at its seat skills, is added only on a yes: saved at setup, or set where the daemon runs
>     (`OPENRIG_SKILLS_ROUTER_LINE_ENABLED`).
> - **Starting a team in your project:** adds managed guidance to `AGENTS.md` or `CLAUDE.md`, plus the team's skills
>   and plugins.
> - **Permissions:** by default, OpenRig's own kernel gets broader permissions than a project team gets by default.
>   On Codex that's full access with no approval prompts (`-s danger-full-access -a never`). On Claude Code, its file
>   tools, web fetches and operational commands, including reads under your home folder, run without asking. A
>   permission policy, per-agent choice or Codex profile changes that. What your team can do depends on the team you
>   choose and your settings; `workshop`, for example, ships with broad access.
> - **Backups:** OpenRig doesn't guarantee it can preserve or roll back these files, so back them up first.
>
> [Everything OpenRig writes, and why →](https://github.com/mvschwarz/openrig#what-openrig-changes-on-your-machine)

You need Node.js 22 (22.14.0 or newer) or 24 and tmux, on macOS or Linux, and one working Claude
Code or Codex account: one is enough, since the kernel Operator adapts the
shipped `starter` team to whichever you have. On Linux, a distribution's Node.js
can be too old (Ubuntu 24.04's is 18). Even with a supported version, `npm install -g`
can fail with `EACCES` when npm's global folder isn't writable by your account. If
the failed path is inside the global prefix shown by `npm prefix -g`, install
Node.js for your own account with [nvm](https://github.com/nvm-sh/nvm)
(`nvm install 22`, then `nvm alias default 22` if nvm already had another default),
open a new terminal and run the installer again. For a cache
path or another location, follow npm's error for that path instead. If you use only
Claude Code, add `--providers claude`
(`curl -fsSL https://openrig.dev/install.sh | sh -s -- --providers claude`). Without
it, setup also installs Codex, and if Codex's sign-in is all that's left,
`INSTALLED, SETUP NOT COMPLETE` still means OpenRig is installed: run
`rig setup --providers claude`. Studio, the
web page OpenRig serves, needs Python 3 (the `python3` command) for signing agents in
from its Sign-ins, and `ttyd` for its Terminal app's Shell tab ([what Studio needs](studio-local-install.md#what-studio-needs)).

For a tarball or manual Node install on Linux, put its bin directory on PATH in
`~/.profile`, for example `export PATH="/path/to/node/bin:$PATH"`, rather than only
in an interactive `~/.bashrc`. Bash reads the first of `~/.bash_profile`,
`~/.bash_login` and `~/.profile`; if one of the first two exists, source `~/.profile`
there. Other shells use their own login file (for example, zsh's `~/.zprofile`).
Check `env PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin bash -lc 'command -v node rig'`: both
paths must appear in the output. It starts from the PATH an app starts with on Linux, so only your login file can add
to it; a login shell started from this terminal would also find what this terminal's PATH already has. Use Codex's tool
shell for this check if it differs from Bash. For `rig`, `rig doctor`'s `rig_login_shell` row below is the same check.
`rig doctor`, and the end of `rig setup`, check `rig` in your own login shell (the `rig_login_shell` row): that's where
an app started outside a terminal, such as Claude Desktop's Code tab, looks it up. When none of `OPENRIG_RIG_BIN`, the
app's PATH, the project's own install and a login shell finds it, the openrig plugin runs the `rig` OpenRig's daemon
recorded in OpenRig's home (the one the app uses) when it last started, so starting the daemon
with the `rig` you installed (`rig daemon start`, after `rig daemon stop` if one is already running) is enough. The app
reads that home from the environment it starts with (`OPENRIG_HOME`, else `~/.openrig`): if your terminal sets
`OPENRIG_HOME` and the app doesn't, set the same `OPENRIG_HOME` in the environment the app starts with, so the app and
the daemon use one home. An install from before this record doesn't write it however often its daemon restarts: update
that same install where it is, then stop and start its daemon, or use `OPENRIG_RIG_BIN`. For an npm global install (its
`rig` in a `bin` folder whose parent holds `lib/node_modules/@openrig/cli`), run
`npm install -g --prefix <that parent folder> @openrig/cli`, so the update replaces that copy instead of adding one
(`npm prefix -g` prints where npm installs now, which needn't be that folder). For an install in a project's
`node_modules`, update that project's dependency with its own package manager; for any other install, use its own way
of updating. A warning there gives the daemon step, the line for your
shell and the `OPENRIG_RIG_BIN` alternative. Then reconnect the plugin's server where the app has `/mcp` (openrig,
Reconnect): Claude Code before 2.1.345 doesn't retry a plugin server that failed to start for about 15 minutes, even after a restart.

On a Mac with Apple silicon, use Node.js 22 (see the [compatibility
history](../releases/v0.5.15.md#known-compatibility-limitation)). On a Mac where
you aren't an administrator, or where Homebrew belongs to another account (its
`brew install` is refused), install Node.js in your own home folder with
[nvm](https://github.com/nvm-sh/nvm): run `touch ~/.zshrc` (a new Mac account
has none, and nvm's installer only adds itself to a profile file that already
exists), then nvm's install command, for nvm v0.40.8
`curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.8/install.sh | bash`
([nvm's page](https://github.com/nvm-sh/nvm#install--update-script) has the
newest), open a new terminal, and run `nvm install 22`. nvm itself needs no
administrator password, and `npm install -g` then installs into your nvm folder.
If nvm's installer says you need Apple's command line tools, run
`xcode-select --install`, then its install command again. Native Windows isn't
supported. On Windows, use WSL2: it's the Windows route
OpenRig supports, though OpenRig's automated tests don't run on it yet. One
user's [working setup](#wsl2-a-reported-working-setup) is below. Node 20 and
odd-numbered releases (23, 25 and so on) are not supported; Node 26 and later
even-numbered releases are untested.

On Linux, if Codex cannot run commands and reports `bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted`,
ask the machine owner to follow [OpenAI's sandbox prerequisites](https://developers.openai.com/codex/concepts/sandboxing#prerequisites),
including its `bwrap` AppArmor profile guidance; changes to AppArmor are the owner's choice.

**New Claude teams start in native Auto.** With no explicit policy, native rules
or saved seat choice, OpenRig records Auto for each new Claude seat, including
starter and factory, and passes `--permission-mode auto`. Auto lets Claude decide
which actions can proceed; it is not bypass and can still prompt. You do not
have to choose a mode before starting. To choose Manual, ask the Operator or use
`rig seat set-permissions <seat> --mode manual --reason "Prefer Manual" --operator <your-name>`
for its next managed launch. `--operator` records who made the choice when you
run the command outside a managed seat. See [team launch defaults](rig-spec.md#team-launch-defaults)
to select Manual before a team's first launch. Existing teams and explicit
Manual/custom choices keep their settings. Auto uses the [managed launch
environment](rig-spec.md#launch-environment), so declare any extra shell variables
in the rig's `env:`. If Auto support or its launch context is unavailable, OpenRig
reports why and launches with the earlier defaults; it keeps the saved choice.

Codex keeps `-s workspace-write` with its native approval configuration. A
Codex seat without a policy, per-seat choice or named profile also gets the
OpenRig workspace root and its pod's state directory as writable directories.
Older Claude teams retain their allowance-based default; declared policies
keep their existing meaning. Kernel defaults are unchanged. Codex's
sandbox normally blocks network access, including the local OpenRig daemon, so
before that plain launch OpenRig asks Codex for its own configuration and adds
network access inside the sandbox only when Codex answers that no configuration
layer sets `sandbox_workspace_write.network_access` and no managed requirement
could restrict it; if Codex can't be asked or doesn't answer in time, the launch
is left unchanged. To keep it off, set `network_access = false` under
`[sandbox_workspace_write]` in your Codex configuration. If Codex does not answer
within a few seconds, the seat starts without it. The workspace-write sandbox limits the seat's direct file edits;
with network access on, it isn't isolation from the trusted OpenRig service or the agents the seat works with.
A command allowance does not
change general sandbox/network settings. The starter's `profile: default` selects OpenRig resources, not a native
permission profile.
Agent-guided setup [recommends keeping the team default](#have-your-agent-configure-permissions)
and offers to remember selected OpenRig commands in your native settings only if
you want that. An existing explicit choice is reused; No or no answer keeps the
team default and leaves settings unchanged. Broader access is separate.

If permission prompts are slowing you down, consider the
[workshop bundle](https://openrig.dev/rigs/workshop). It ships with broad access
and [non-interruptive mode](non-interruptive-mode.md): its agents bypass
permission prompts and supported harness warning dialogs. The listing and
before-install view explain that access before you choose it.

> Everything below reports **what is currently true**, never a guarantee that
> downstream work will succeed. "Daemon up" does not mean every agent is healthy;
> "kernel ready" does not mean every kernel agent is healthy; a workspace root
> being *live* does not mean it is the *right* one for your project.

## WSL2: a reported working setup

WSL2 is the Windows route OpenRig supports. OpenRig's automated tests don't run on
it yet; this is one user's working setup.
Wu Shuwen ran OpenRig 0.6.6 under WSL2
on Ubuntu 24.04, with Node.js 24.14.1, tmux 3.4, Codex CLI 0.161.0 and Pi
(`@earendil-works/pi-coding-agent`) 1.0.4, headless, as the distribution's root
user.

- **What worked**, with one Codex seat and one Pi seat: `rig doctor`, starting
  the daemon (`rig daemon start --no-kernel`), launching both seats, replies to
  `rig send` and `rig capture`, and stopping with `rig down --snapshot`
  followed by a warm restore with `rig up --existing`.
- **What mattered:**
  - the install and the OpenRig instance on the Linux filesystem;
  - Linux-native Node.js and harnesses, not the Windows `npm` or `pi` that WSL
    inherits;
  - Pi credentials the managed seat can reach, because a global Pi login isn't
    shared with managed seats. This user put them in the seat's agent
    directory. For `openrouter`, `zai`, `kimi-coding` or `minimax`, a key in the
    daemon environment also works (`OPENROUTER_API_KEY`, `ZAI_API_KEY`,
    `KIMI_API_KEY` or `MINIMAX_API_KEY`): name it in
    `recovery.provider_auth_env_allowlist`, give the seat a `<provider>/<id>`
    model, then restart the daemon and relaunch the seat. Any other provider
    goes in the seat's agent directory;
  - the current `@earendil-works/pi-coding-agent` package in its own npm prefix,
    not the deprecated `@mariozechner` one.
- **Not tested:** the kernel and the Operator, herdr, reboot, suspend and resume,
  cross-host operation and long-running work.

## Install and sign in

**Agents:** if you're setting OpenRig up for someone, load the `rigs` skill and follow it. It carries the install, the
OpenRig view and the handoff to the Operator as one procedure. From 0.6.7, OpenRig installs it as `rigs` in
`~/.claude/skills` and `~/.agents/skills` when the daemon starts. For a new install, add it with the command for the
agent doing the setup. These use this release's tag:

```sh
# Claude Code
npx skills add "https://github.com/mvschwarz/openrig/tree/v0.8.7/skills/rigs" --skill rigs --agent claude-code

# Codex
npx skills add "https://github.com/mvschwarz/openrig/tree/v0.8.7/skills/rigs" --skill rigs --agent codex
# OMP (Oh My Pi): the pi target installs to .agents/skills, which OMP reads
npx skills add "https://github.com/mvschwarz/openrig/tree/v0.8.7/skills/rigs" --skill rigs --agent pi
```

**OMP:** this pin installs the shared skill only. The `v0.8.7` skill includes OMP attachment guidance (`rig attach --self … --runtime omp`),
but complete setup from OMP has not been verified. OMP isn't a kernel provider; Claude Code or Codex must still be
signed in. To invoke the skill in OMP, type `/skill:rigs`; if OMP was already open when you installed it, type
`/reload-plugins` first.

skills.sh may show a rating or an install count while it installs. Neither is a trust check, good or bad: check that
the source is `github.com/mvschwarz/openrig` at the release tag in the commands above.

If OpenRig is already installed, use the release tag matching your installed `rig --version` instead: replace the tag
after `tree/` with it, including its `v` prefix. `rig --version` prints the version and a commit, for example
`0.6.11 (379f0a0d)`; the tag is `v0.6.11`. The skill is in the repository from v0.6.6; on an older install, use the
v0.6.6 tag or upgrade first.

A Claude Code session that was already running doesn't see a skills folder created after it started: neither the
project's `.claude/skills` that this command adds nor the `~/.claude/skills` the daemon fills on its first start. In
that session, type `/reload-skills` (Claude Code 2.1.152 or later), or start a new one, before `/rigs`.

**Agents: if you ran that command yourself, in the session that's running now,** your skill tool may not list the
skill yet, and `/reload-skills` is the person's to type. Read the `SKILL.md` the command just wrote (it prints the
folder, such as `~/project/.claude/skills/rigs`) with your file-read tool now, and follow it from there. It carries the
install, the OpenRig view and the handoff to the Operator, so adding it isn't the last setup step: it's the first.

The Claude Code and Codex lines are the pinned, per-agent forms used on the [rigs pages](https://openrig.dev/rigs).
You can also read [`skills/rigs/SKILL.md`](../../skills/rigs/SKILL.md) directly.

**One command, for the full setup.** It needs Node.js 22 (22.14.0 or newer) or 24 with npm already installed. The
preview prints what the script will do and changes nothing:

```sh
curl -fsSL https://raw.githubusercontent.com/mvschwarz/openrig/v0.8.7/scripts/install.sh | sh -s -- --dry-run
```

The same command without `--dry-run`,
`curl -fsSL https://raw.githubusercontent.com/mvschwarz/openrig/v0.8.7/scripts/install.sh | sh`, installs the
latest published `@openrig/cli` with `npm install -g`, runs the Node.js and SQLite check if the installed checker is
present (otherwise it reports the check skipped), then runs `rig setup --dry-run` and `rig setup`. On its own,
`rig setup` checks both Claude Code and Codex and may install a missing one, as described below. To set up only the
selected providers, add `--providers claude` (or `codex`, or `claude,codex`) after `sh -s --`, with or without
`--dry-run`; the script passes it to both setup steps, and setup skips the providers not selected. A failed step prints
`FAILED [n/4] <command or check> (exit <code>)` for steps 1–3. If step 4 is not ready, it reports
`INSTALLED, SETUP NOT COMPLETE` and points to the details from `rig setup` above. Follow that output and any Fix, then rerun
`rig setup` with the same `--providers`, if you gave one; the CLI does not need reinstalling. If the only remaining
failures are provider sign-ins, the install steps finished: sign in to each selected provider as below, then continue at
[Start the kernel](#start-the-kernel-and-check-its-state). To run each step yourself instead:

### Choose your providers

Ask: **“Which working account do you want this team to use: Claude Code, Codex,
or both?”** Reuse an explicit choice already made. Recommend the account the
user already has working; a second subscription is not a prerequisite.

Install OpenRig (`npm install -g @openrig/cli`) and check `tmux -V`. With npm 11 or later, `npm warn install-scripts` lines for `@openrig/cli` mean npm skipped its postinstall check, so none of its three checks ran: that the Node.js version is supported (Node.js 22, 22.14.0 or newer, or 24), that the native SQLite module loads, and that it can open a database. Run them with `node "$(npm root -g)/@openrig/cli/scripts/check-abi.mjs"`, which prints nothing when all three pass. Check **only the selected providers**:

- Claude Code: `claude --version` and `claude auth status`. If sign-in is missing,
  ask once: “Please run `claude auth login` in your launch environment.”
- Codex: `codex --version` and `codex login status`. If sign-in is missing,
  ask once: “Please run `codex login` in your launch environment.”

Install a missing selected CLI using its provider's installation instructions.
The other provider's CLI/login is optional. Herdr is installed by default unless
you decline it; cmux remains optional. Do not copy credentials
or start repeated sign-in attempts. Recheck the selected login after the user
completes it. `rig setup --dry-run` previews the broader setup; applying
`rig setup` checks **both** harnesses and installs a missing one with npm, unless
you pass the person's choice: `rig setup --providers claude` (or `codex`) leaves
the other out, so it reads not selected instead of failed. On
macOS it uses an existing Homebrew (it does not install Homebrew) to install a
missing tmux (elsewhere tmux is checked, not installed). Herdr installs on
macOS and Linux; pass `--no-herdr` to decline it. Setup also
writes an OpenRig-managed block (mouse on, a longer history) into `~/.tmux.conf`.
It is optional for this selected-provider path, not a requirement to fix an unused
provider.

Setup also prints the one line OpenRig can add to each seat's `CLAUDE.md` or
`AGENTS.md`, plus OpenRig's markers around it so it can be removed cleanly: the
exact text it writes, which files it goes in, and what a no gives up. Show the person,
ask, and save their answer with `rig setup --router-line yes` or
`rig setup --router-line no`. On its own, that saves only the answer and says so; no
other setup step runs again. No answer isn't a yes: with nothing saved and
nothing set in the environment, the line isn't added. The answer covers only
that line, and so does what setup says a no gives up; setup's "OpenRig may
modify" list names the other writes.

When Tailscale is active on the machine and no daemon address is set, setup also
says that the daemon's default bind adds this machine's Tailscale address, so your
other OpenRig machines can reach it, and how to keep it on this
machine only: `rig config set daemon.host 127.0.0.1`. The default itself doesn't change.

The block keeps `terminal.history_limit` rows of scrollback per pane (default
10000). To keep more, run `rig config set terminal.history_limit 50000`, then
`rig setup` again. A running tmux server keeps its old limit until it restarts
or you run `tmux source-file ~/.tmux.conf`; before tmux 3.7 that changes new
panes only.

New managed agents and handover successors on macOS/Linux start from the daemon's
selected launch environment and declared seat values, rather than stored tmux globals.
Values named by tmux's `update-environment` option, including its default SSH-agent
and display variables, come from the daemon's environment.
Normal shell startup and configured tmux shell commands still run. OpenRig reasserts its
selected `OPENRIG_DB` and configured `TMUX_TMPDIR` when starting the runtime after shell startup.
If your custom setup intentionally supplies values through tmux's global environment,
opt in with
`rig config set terminal.inherit_tmux_environment true`. Setup points out this option
when it detects custom tmux configuration; it never enables it automatically. The setting
applies to future launches and successors, not running agents or your personal tmux server.

Managed Codex seats run tool commands in a non-login shell: OpenRig passes Codex
`-c allow_login_shell=false`. Tool commands inherit the environment their pane's shell set up,
OpenRig's command folder included, so plain `rig` works however OpenRig was installed.
Inherited setup isn't re-run for each command. Setup that lives only in login or rc files, such as
lines in `~/.bashrc` that your login file doesn't source, or a tmux `default-command` that doesn't
start a login shell, may be missing from tool commands, and so may shell functions and aliases.
To defer to Codex's own setting instead, run `rig config set launch.codex_login_shell true`. That
omits OpenRig's override rather than forcing login shells, and a login file that sets `PATH`
outright can then hide `rig`. It applies at each seat's next launch; a restart in place keeps
the running choice.
If the scoped environment cannot be prepared, launch keeps its previous environment and
reports a warning in fresh launch results and the daemon log. For handovers, check
that log for this warning. This is not a promise that shell startup cannot add or override values.
On Linux, a seat also gets the daemon's `XDG_RUNTIME_DIR`, so tools whose sockets live there work in seats,
with `DBUS_SESSION_BUS_ADDRESS=disabled:` so its D-Bus clients don't find your session bus on their own. A seat's
own `env:` value for either name wins. See "The runtime directory, on Linux" in the rig spec reference.


## Start the kernel and check its state

With a working selected login, start the daemon if it is stopped, then read its
state and the kernel seats:

```sh
rig daemon start  # only if the daemon is stopped
rig status
rig ps --nodes --rig kernel
```

Starting the kernel, including the Operator and your Advisor (the agent that helps you think through what you want), is part of installing
OpenRig. Keep it for a normal install: it helps you choose and start your project
team. `rig daemon start --no-kernel` is for automation or an explicit request to
omit the kernel; it leaves you without the Operator.

On a fresh instance, explicit daemon startup chooses the kernel variant from
the providers selected by `rig setup --providers` that pass native auth probes:
Claude alone, Codex alone, or both. If no choice was recorded, it considers every
signed-in provider. `OPENRIG_PROVIDER_SELECTED` in the daemon's environment
overrides the saved choice. It starts the kernel in the background without a
project starter. An absent unused provider is fine. The kernel choice and a
later project's provider choice are separate.

`/api/kernel/status` retains the chosen template (`rig.yaml`,
`rig-claude-only.yaml` or `rig-codex-only.yaml`) across daemon restarts and
recovery, including starts with `--no-kernel`. It reads the rig's latest rig-spec
bootstrap record, including a partial launch, so an older kernel's recorded
selection is also available. This is the original selection; the rig's live spec
describes its current configuration. The saved source must match a template under
the current installation’s built-in specs directory. A custom project path with
the same directory suffix, an old source path that can no longer be verified
(for example, after a Node version change moves the global install), or a kernel
without bootstrap history reports an unknown variant.

**Started is not ready.** Read the `Kernel:` boot state in `rig status` and the
individual seat state in `rig ps --nodes --rig kernel`. The view may open while
agents finish starting; describe that state, without claiming they are ready.
A missing or unknown readiness signal is not proof of readiness. Follow
[Incomplete setup and restart](#incomplete-setup-and-restart) for login, trust,
startup or missing-seat problems.

`rig setup` itself does not start the daemon. Preserve a daemon and kernel that
already exist: daemon startup does not boot a second kernel when one is managed,
and `OPENRIG_NO_KERNEL=1` (`--no-kernel`) skips automatic kernel startup,
including the restore below. If no runtime you selected at setup is signed in,
kernel boot reports `auth_blocked`. Sign in, then run `rig daemon start`: on a
daemon that is already running, it starts the kernel without stopping anything.
When Claude is selected and its sign-in check
can't decide, Claude doesn't count as signed out: the kernel starts Claude, and
`rig daemon start --wait-for-kernel`, `rig start` and `rig status` say the kernel
started but its Claude seats' sign-in isn't confirmed. That's the case for Claude
signed in with `CLAUDE_CODE_OAUTH_TOKEN` when Claude Code runs `rig daemon start`:
Claude Code doesn't pass the token to the commands it runs, so the daemon can't
see it. The kernel's seats start in new terminals that run your shell's startup
files, so a token exported there reaches them (unless a tmux `default-command`
skips those files, as described above for Codex tool commands), and a token set
only in the terminal you started Claude Code from doesn't. Those commands then
list each Claude seat: one that failed a turn on its sign-in needs attention, one
that finished a turn is signed in, and one that hasn't finished a turn yet can't
be told either way, so look at it with `rig capture <seat>`. Once every Claude
seat has finished a turn, the commands stop saying the sign-in is unconfirmed.
`rig status` and `rig daemon start --wait-for-kernel` then show the kernel's own
state: `ready` only when every seat is ready, so a Codex seat that isn't ready
leaves it `partial_ready`. `rig start` says the kernel is ready in both cases, so
check `rig status` for which. An unconfirmed sign-in
doesn't change their exit status. `rig ps --nodes --rig kernel` flags a seat that
isn't signed in only after a turn has failed on it.

A seat whose turn failed on its sign-in (`rig status` lists it as needing
attention with `provider_auth_error`) needs a new terminal for a token exported in
your shell's startup files: `rig seat continue`, `rig seat restart` and a daemon
restart keep its old terminal, which that token doesn't reach. Once the login is
in place, start that seat again with
`rig seat launch <seat> --fresh --stop --reason "Claude sign-in"`, which opens
it in a new terminal that reads the login; `rig status` prints the command for
each such seat. It replaces the seat's conversation, so don't use it for a seat
that's only "not confirmed": that seat may be signed in and still on its first
turn.

Daemon startup restores one existing kernel by itself: a managed kernel whose
seats are all `detached` and still bound to their newest session, which is what
startup reconcile leaves when every kernel terminal is gone, for example after a
reboot. It does not detect a reboot as such. It uses the same restore as
`rig up kernel --existing`, and `rig status` reports it as `Kernel: booting`
until the seats are ready. A kernel stopped with `rig down kernel`, including
one whose seats were already detached, stays down on later starts; start it again
with `rig up kernel --existing`. A seat you stopped or unclaimed also stays down.
Other rigs aren't restored at daemon start; only their seats that declare
`keep_alive` and are gone come back, one seat at a time, once the daemon runs
([Keep a seat running](rig-spec.md#keep-a-seat-running-keep_alive)).
While the kernel's other seats are running, `rig up kernel --existing` leaves each
seat with a live session as it is, names it, and restores the rest. To start just
one stopped seat, use `rig launch kernel <logical id>` (`--plan` first). It restores that seat from the
kernel snapshot that restore ranks first: the newest usable automatic one (taken
before `rig down`, on the periodic schedule, at a runtime switch, at a fresh launch
or at a handover), even when a manual one is newer, and otherwise the newest usable
one. `--plan` names the snapshot it picked and any newer usable one, but not the
conversation the launch will resume. Under the default restore policy, which the
kernel's seats keep, it resumes the seat's saved conversation, or the seat's current
conversation when that snapshot predates it: the result names the one it followed
(`followedCurrentSession`) and warns that the snapshot is older. A seat whose current
conversation has no recorded id, or that it can't resume, is reported as waiting for
a decision, not as started. `--snapshot-id <id>` picks a snapshot yourself, and the
launch then resumes that snapshot's conversation, not a newer current one.
After `/clear` in a Claude Code seat in a pod, if the seat stops before an automatic
snapshot saves its new conversation, a plain launch can resume the older conversation
without warning. A newer manual snapshot made with `rig snapshot` does not override an
older automatic one on a plain launch: to use a manual snapshot that recorded the new
conversation, name it with `--snapshot-id <id>`.
`rig seat launch <seat> --fresh --reason "…"` instead starts a new conversation
with no continuity source: use it only when you want a fresh occupant, since the
seat's earlier conversation isn't carried.
When the tmux server is gone, an explicit `rig down` of any rig can start an
empty server and probe again. It records the stop request on each selected seat
before it stops anything, and confirms the stop and clears eligible bindings
only after confirming the sessions are absent. This can leave an empty tmux
server running; it never launches an agent or provider session. Unreadable or
permission results and changed occupants leave the stop unconfirmed; the
request recorded on the session `rig down` selected stays.

While that automatic restore runs, `rig start` continues to your other rigs and
says the kernel is still restoring (`kernelRestore.state: "restoring"` with
`--json`). Its exit status 0 then does not mean the kernel is ready; check
`rig status`. When the restore has returned without a ready kernel, `rig start`
still goes on to your other rigs but exits 1 (`kernelRestore.state: "failed"`),
so `rig start && next` does not run `next`. A `rig down kernel` made during the
restore waits for it to return and then stops the kernel, which stays down on
later starts. A `rig up kernel --existing` with no fresh seats and no change to
the saved non-interruptive choice, made during the restore, or after it restored
every seat while those seats still run the sessions it started, reports that
restore's outcome instead of starting another. Explicitly repeating the saved
`--non-interruptive` or `--no-non-interruptive` choice also joins that restore.

`rig start --last` restores a rig unless every seat it launched was stopped on
purpose with `rig down` or `rig seat stop`. A rig whose stop was never recorded
counts as last running: one taken down with `rig down` before OpenRig 0.6.12, or
one whose seats exited or were lost without `rig down`. So does a rig with no snapshot
whose saved state can be restored. To keep such a rig down, run `rig down <rig>`
once, by rig id when names are shared; it records the stop, and `--last` then
leaves the rig down. `--last` never selects the kernel. Under `--no-kernel`
(`OPENRIG_NO_KERNEL=1`) the daemon skips the kernel's automatic restore too;
bring it back with `rig up kernel --existing`.

A rig the daemon has nothing to restore from is left out and named with the
daemon's reason and, when it sends them, the blockers that kept its saved state
from standing in. With `--json` these rigs are listed under `leftOut`, each with
its `code`, `message` and `blockers`; `neverLaunched` marks a rig none of whose
seats has ever run. A preview that failed outright stays under `previewErrors`.
Left-out rigs don't change the exit code.

Under the default restore policy (`resume_if_possible`), a seat with neither
saved startup context nor a resume token doesn't hold back the rest of its rig
when OpenRig can still tell which session is that seat's current one. The other
seats resume their own conversations, and that seat isn't started: it reads
`awaiting-decision`, and the run exits 1 as for any seat awaiting a decision.
Without saved startup context it can't be started fresh, so no fresh start is
offered; restore its original session by hand. For a Claude Code, Codex, Pi or
OMP seat whose session is the newest one under its name, the reason also names
the command that records that session's resume token: pipe the token to
`rig seat set-resume-token <session> --token-stdin --reason "<why>"`. A seat
whose current session has no resume token waits the same way even with saved
startup context. A seat set to start fresh still leaves the rig out, as does a rig
where every seat lacks both, or where which session is current is unclear.

Restore requests run one at a time by default. To keep up to two requests
outstanding, for example, use `rig start --last --concurrency 2`. A request that
times out can keep running in the daemon, so more than two restores can still be
running; check `rig ps` before retrying. Each rig reports its own result, and
interactive fresh-start decisions remain serialized.

To deliberately start individual seats with fresh conversations during a multi-rig
restore, name each logical ID and rig: `rig start --last --fresh '<logical-id>@<rig-name>'`.
Every named seat must belong to one selected rig. Use its rig ID when names are
ambiguous. Unknown or ambiguous seats stop the selected-rig restore before it starts.
An externally attached seat is left attached and reported as not fresh. With
`--last`, a seat in a running or deliberately stopped rig is reported as skipped;
other selected rigs still restore. Other seats use their normal restore behavior.

An explicit `rig up kernel --existing --fresh <seat...>` waits for startup's
restore to finish, then replaces only the named seats that still hold the exact
sessions startup launched. Other seats keep running. An operator's conversation
correction also takes effect for that seat on the next explicit `up` or
`restore`, using the corrected target; editing the token alone restarts nothing.
Each replacement takes new seat leases, rechecks the managed occupant and terminal,
and reports its own per-seat outcome. If the occupant changed, it is left alone.
A different `--non-interruptive` or `--no-non-interruptive` choice after startup
launched the seats is refused: the running launch choice stays unchanged. Stop
the rig, then rerun with the desired choice.

Do not restart or recreate an
existing kernel merely to open its view. The startup TUI (`rig`) offers its own
kernel setup and individual-seat recovery; it does not automatically boot agents
when it starts the daemon.

## Open the kernel conversations

This is the **OpenRig view**, in a new terminal window or tab.
Below 120 measured columns, the Operator fills the first page; from 120, the dashboard and the Operator share it equally.
Your Advisor always has a separate tab or tmux window.
**Agents:** the `rigs` skill says when to open it, what to check, what to do when it can't open, and how to hand the
person's goal to the Operator; [Install and sign in](#install-and-sign-in) says how to load it.

`rig setup` installs Herdr by default on macOS and Linux. If the person declines
Herdr, use `rig setup --no-herdr`; the OpenRig view can use plain tmux. Setup
checks both PATH and the installer's default `~/.local/bin/herdr` location. It
leaves existing cmux settings alone and does not open a view during setup.

On a Mac, the installing agent also asks once, "Install Ghostty for the OpenRig
view?" On Yes it reruns setup with `--ghostty`, preserving earlier choices such
as `--no-herdr` and `--providers`. This installs the
[documented Homebrew cask](https://ghostty.org/docs/install/binary) and checks for
the app. On No it uses `--no-ghostty`; Terminal.app remains available. Plain setup
reports this offer without installing Ghostty or waiting for input. The person
types no command.

This command opens it in a new terminal tab or window itself, so nobody copies or types commands. Over SSH or
without a local display it can't, and the [headless handoff](#headless-or-ssh-handoff) applies:

```sh
rig terminal open saved:kernel --window --json
```

Run this on the daemon's desktop, as the same user. On macOS, the command
opens a new tab or window in the hosting Ghostty (1.3 or newer), or a new
window when hosted by Terminal. For Claude Desktop, iTerm or VS Code, it checks
for a local macOS desktop session and opens a new Ghostty window if its scripting
support is confirmed (1.3 or newer), otherwise Terminal.app with an explanation.
That window uses the app's own profile defaults because
there is no hosting window to copy. Before running the command, the agent should say that clicking **Allow**
on macOS's one-time control prompt is fine: it lets OpenRig open the requested
OpenRig view. A denied or uncertain action is reported once, not replayed in
another app. If macOS remembers a denial, enable the calling app in System Settings
→ Privacy & Security → Automation, or use the printed command in a terminal yourself.
Unknown width keeps the Operator-only layout.

When the agent already runs inside Herdr, the command focuses a space with the
same view and plan, or creates one if none matches, preserving its config and existing spaces. The
caller's Herdr endpoint must match the daemon's endpoint; a mismatch is reported
without opening a window or putting the view in another session.

The shared TUI (`rig tui --shared`) runs in the daemon's tmux server, so its own environment never
carries the Herdr or Rex you are looking at; the markers are on the tmux client attached to it. When you
open a terminal view from it on Linux, the TUI passes the markers of the client that was active last
(normally the one that pressed the key) to the command, which then opens the view in that Herdr, or as
a new session on that Rex server. The
chosen client may belong to a different viewer: tmux only counts keys a client types, so a key sent
by an agent (`send-keys`) or by a control-mode client doesn't count as any client's activity, and the
view opens in the Herdr or Rex of the interactive client that typed last, however long ago. With no client
attached, more than one client active in the same second, or a client that is in neither or can't be
read, nothing is passed and the result is what it was before. Other platforms, and every other way of
running `rig terminal open`, keep the previous result too.

On Linux, a local graphical display and a supported hosting terminal are required
(Ghostty, GNOME Terminal, Konsole or xterm). Linux reports a window request; verify
what actually appeared. SSH, headless, CI and unsupported Linux hosts get a
no-window result with the reason, a command for the person to run, and any
follow-up the agent needs to perform.

On native Windows, `--window` without `--provider herdr` asks Windows Terminal (`wt.exe`) for one
new window: a tab per page and a pane per local seat, each running the same psmux attach as
`rig attach` (read-only seats with `-r`). It reports a window request, as on Linux; verify what
appeared. Seats on other hosts are listed as degraded rather than attached. `rig terminal open --all`
without `--provider herdr` requests one such window per non-empty local rig.

OpenRig's Herdr launch and its printed manual command keep your personal Herdr
config when present. If it is absent, OpenRig creates private sidebar defaults;
the new desktop terminal selects them from its measured width. The manual command
uses the collapsed default. If private settings cannot be prepared, OpenRig
reports why and keeps the ordinary launch or manual command with Herdr's usual settings.

The command runs Herdr when installed, using the daemon's configured session and
socket. Otherwise it creates a plain tmux viewing session. Explicitly choose the
latter with `--provider tmux --window`. Neither route types into or replaces the
installing agent's terminal. Existing conversations continue in their original
sessions.

Opening the same Herdr view with the same current plan selects its existing
OpenRig workspace in the new window, preserving its tabs and contents. The receipt
reports reuse and any currently absent or degraded seats; it does not claim to
refresh the layout or create new tiles. Changed membership or attachment targets
create a fresh workspace. A note identifies older workspaces and gives the command
to close them after inspection; nothing is closed automatically. If the workspace
inventory cannot be read, the command creates a fresh workspace and reports the
inventory problem.

Terminal.app copies the person's front-window bounds to the new view without
changing the original. Ghostty keeps the current window size when adding a tab.
OpenRig keeps an existing personal Herdr config unchanged. Only when that config
is absent, its private default starts the sidebar open at 160 columns or more,
and collapsed below that width. Unknown widths use the collapsed default.

### Confirm the view

For Claude-only, Codex-only and mixed kernels, the default `saved:kernel` layout
uses the viewing terminal's measured width. Below 120 columns (or when width is
unknown), **the Operator** fills the first page, followed by dashboard and Advisor
pages. From 120 columns, dashboard and the Operator share the first page equally, with
your Advisor on a separate page. Select a Herdr tab to switch; in plain tmux, press
**Ctrl-b, then w** and choose a `view-*` window; `view-1` is the OpenRig view's first page.
Missing roles are reported rather than filled with another conversation. The queue worker remains
reachable through the dashboard. The composition uses the installed kernel's current
bindings; no YAML edit, seat launch or daemon restart is needed. A custom saved
view named `kernel` still takes precedence.

Inspect `opened`, `absent`, `degraded`, `window` and any notes. Confirm the new
surface visibly shows the Operator, with the dashboard and your Advisor reachable,
and that the original terminal remains intact. The person sees Herdr only in a terminal they can see.
Creating its workspace or switching the shared TUI to `:terminals` does not open
that terminal. A created window or successful CLI response alone is not visual
confirmation. A partial view remains partial. If the shared TUI tile shows a
shell, the installing agent starts `rig tui` in that new tile.

Opening the view can happen while the kernel finishes starting. Report its actual
state; do not start or restore seats just to obtain a view. If the kernel is absent
or blocked, follow [Incomplete setup and restart](#incomplete-setup-and-restart).

### What can interrupt installation and the OpenRig view

For an installing agent, a blocked step needs an explanation, not silence. Name
the command, the reported reason and what remains unfinished. These checks cover
different points in the same journey:

| What you see | Why and what to do next |
| --- | --- |
| Codex offers to switch to a cheaper model near a rate limit | This is Codex's own menu. Ask the person to choose in the seat's terminal; do not silently change the team's configured model. OpenRig disables Codex's startup update check for managed launches, but does not answer this model-choice menu. |
| A missing Node.js, npm or tmux; an install download or command fails | The named prerequisite or install step did not finish. Read its error and the [platform and provider instructions](#install-and-sign-in), resolve that step, then recheck it. `INSTALLED, SETUP NOT COMPLETE` means the CLI is installed but setup needs attention; follow its output and any Fix, then rerun `rig setup`. |
| The installing harness refuses a tool call or asks for permission | Its native rules, sandbox or automatic permission decision apply before OpenRig can run. Claude Code's [auto mode can deny calls](https://code.claude.com/docs/en/auto-mode-config) as well as approve them. Show the specific refusal and ask the person to review it in the harness permission controls or run that named step themselves. Keep their chosen restrictions; a refused call does not prove the OpenRig command failed. |
| Herdr or Ghostty installation is unavailable or declined | Herdr is optional for the view: `--window` uses plain tmux when Herdr is absent, and its install failure is a warning. On macOS, Terminal.app is the fallback when supported Ghostty is absent. An explicitly requested Ghostty install can fail setup; resolve that install or decline it with `--no-ghostty`, preserving earlier choices. Address separate required-tool or login failures. Existing cmux remains supported. |
| macOS asks for Automation access, or the window action is denied | The command asks the desktop terminal app to open a new surface. Let the person answer the system prompt. Read the error and inspect any new window before retrying an uncertain action; do not silently switch apps and open a duplicate. |
| No local display, or the configured daemon is remote | `--window` needs the daemon's desktop. An SSH shell or remote daemon address alone does not give the agent that desktop. Explain the limit and use the [manual](#talk-to-the-operator-in-any-terminal) or [SSH handoff](#headless-or-ssh-handoff) with the actual Operator binding. |
| Herdr shows its introduction or agent-integration panel | These are Herdr's first-run panels. Follow the displayed controls: Return continues the intro and Esc closes the integration panel. Opening this view does not require installing Herdr's agent integrations or changing your Claude/Codex settings. |
| A saved layout is cramped in an 80×24 window | The default kernel view gives each role a full-width page. A custom saved `kernel` view still controls its own layout; adjust that saved view if needed. Changing or restarting the team is unnecessary. |
| The command returned, but visibility is unconfirmed | With authorized desktop tools, inspect the new window and a screenshot of its contents. A window listing alone proves only that a window exists. If the agent has only shell access, report what the command confirmed and ask the person to confirm the visible Operator and that the dashboard and Advisor tabs or windows are available. Do not report visual success without seeing it. |
| In a Claude Code seat's terminal, Shift+Enter submits instead of adding a newline | Whether Shift+Enter reaches Claude Code as its own key depends on the terminal and on tmux's extended-key support and settings ([`extended-keys`](https://man.openbsd.org/tmux.1#extended-keys), [`terminal-features`](https://man.openbsd.org/tmux.1#terminal-features__)). To add a newline anyway, press Ctrl+J, or type `\` and then press Enter. Claude Code's [tmux configuration guide](https://code.claude.com/docs/en/terminal-config#configure-tmux) covers the setup. |

After a failure, inspect any newly opened surface before retrying. A tmux failure
may name a newly created viewing session for inspection. Do not replace a failed
local desktop action with commands for the person to copy; finish or explain the
failed action. Close only the viewing window, or use **Ctrl-b, then d** in plain
tmux, to leave the underlying conversations running.

### Existing provider workspaces

The existing provider-only commands remain available when a terminal is already
open. They create a workspace inside that provider, without opening an OS window:

```sh
rig terminal views --json
rig terminal open saved:kernel --provider herdr --json
rig terminal open saved:kernel --provider cmux --json
```

Use `rig terminal status --json` to inspect provider availability, liveness and the
daemon's effective tmux server. To keep managed seats out of your personal tmux
session list, opt into [an isolated server](tmux-servers.md) with
`rig config set terminal.tmux_server isolated`; existing live seats defer the
switch until they are stopped and the daemon restarts.

To keep rigs in separate Herdr sessions, select one explicitly:
`rig terminal open future-prod-rig --provider herdr --session future-prod`.
`--session default` selects Herdr's default session; omitting the option keeps
the daemon's configured endpoint. See [named terminal sessions](terminal-sessions.md)
for desktop windows, previews and session-specific status.
For the first desktop handoff, use `--window`. Only if the window cannot open,
`rig tui --shared` is the dashboard-only fallback, not the Operator's conversation.

### Talk to the Operator in any terminal

For an explicitly requested manual attachment, inspect the current bindings:

```sh
rig ps --nodes --rig kernel --json --fields logicalId,canonicalSessionName,tmuxAttachCommand
```

Find `logicalId: operator.agent` and run its `tmuxAttachCommand`, after `env -u TMUX`, in a new
terminal on the same host and account:

```sh
env -u TMUX <tmuxAttachCommand>
```

When the daemon was started inside tmux on a non-default socket, its sessions live on that
server, and `tmuxAttachCommand` names it (`tmux -L <name> …` or `tmux -S <path> …`). The installing
agent fills in the actual command. This optional manual route
is separate from the first-install desktop action above.

### Plain terminal: a new viewing session

`rig terminal open saved:kernel --provider tmux --window --json` creates and opens
the same width-based OpenRig view layout, with your Advisor in a separate window. It reuses
the daemon's composition and preserves existing sessions. The result names the viewing session. No pane names or shell
commands need to be assembled by the person.

### Headless or SSH handoff

A provider running on the server opens no window on the person's desktop. From a new terminal window or tab on their
own machine, connect over SSH with the known host and account, then attach:
- **the Operator's conversation**, with the command in
  [Talk to the Operator in any terminal](#talk-to-the-operator-in-any-terminal);
- **the Herdr view**, with the command that `rig terminal open saved:kernel --window` prints when it can't open a
  window. It names the installed Herdr, wherever setup put it, and the daemon's socket. Then
  `rig terminal open saved:kernel --provider herdr --json` selects the view in it.

No new account or credential provisioning is part of this. **Agents:** the `rigs` skill gives the person this as one
filled-in command.

### Herdr with a remote machine

Herdr can show a machine you reach over SSH beside your local one; see Herdr's machine-connection guide at
[herdr.dev](https://herdr.dev). These steps were checked on December 14, 2026 with Herdr 0.9.5 on a Mac, OpenRig 0.7.32
locally and one Linux machine over SSH with no Herdr server running. They haven't been rerun on a later version, so
each step is as of that check. They assume Herdr and OpenRig are already installed locally. If `rig setup` reported
Herdr at a path such as `~/.local/bin/herdr` rather than as `herdr`, add that directory to your local `PATH`, or use
that path for `herdr` in steps 2 and 3.

1. Check that `ssh workbox` works with a key, where `workbox` is the remote's name in your SSH config.
2. On your local machine, in an interactive terminal, run `herdr machine add workbox`. In that check it offered to
   install the matching Herdr version to `~/.local/bin/herdr` on the remote (answered `y`), warned that the remote
   shell didn't resolve `herdr` to that path, and finished with "Remote server is ready." Add `~/.local/bin` to the
   remote's `PATH` only if you also want to run that binary there by hand. A prompt to replace an already-running
   server is different: it stops that server's panes, and it wasn't part of the check.
3. Run `herdr` locally and dismiss the first-run card if it's shown. The sidebar showed Local and `workbox`, each with
   a `~` workspace.
4. Select the Local workspace and run `rig tui`: OpenRig's dashboard opened inside the Herdr pane, beside the machines
   sidebar.
5. Select `workbox`'s workspace. That pane is a shell on the remote machine.

Not checked: `rig tui` inside the remote workspace, replacing a running Herdr server, password or MFA SSH, and the
Herdr Mac app's own machine support.

### Installing-agent handoff

The kernel's Operator takes the person's goal and project folder, helps them choose and start a team, and hands the
goal to the team's lead. The person can type the goal in the Operator's pane (attach with the command
[above](#talk-to-the-operator-in-any-terminal)), or the agent that installed OpenRig sends it. The `rig tui --shared`
fallback shows the dashboard, not this conversation. If the Operator needs attention, use the
[recovery routes](#incomplete-setup-and-restart).

**Agents:** the `rigs` skill's step 2 has the exact `rig send` to the Operator and says when installation is finished.

Stopping OpenRig keeps a team's work, and the branch a team makes is your
change: an agent tidying up says what's on it before offering to remove it. The
Operator starts a team when you ask for one in its conversation, so an agent
reporting back checks `rig ps` or the team's tasks before saying a team started
on its own.

## Choose your first team

Tell the kernel Operator what you want to do. It asks about your goal, presents
three teams with one recommendation, and fits the team to the providers you have.
Review that choice before launching it.

`rig specs preview starter --kind rig` and the factory preview include the three
choices and their uses, in text and JSON. The reminder respects a team you already
picked; previewing a spec does not launch it.

| Team | Talk to | Agents and purpose |
| --- | --- | --- |
| `starter` | `dev-build@starter` | `dev-build` (Claude Code) and `dev-review` (Codex, pinned `gpt-6-astra`) for one bounded change |
| `workshop` | `orch-lead@workshop` | A lead, builder, QA and reviewer for ongoing work in one repository. It's a rig bundle, not built in: the Operator installs it from its pinned listing |
| `factory` | `orch-lead@factory` | Seven: a lead, advisor, build, QA, design and two independent reviewers for sustained product work. It uses the most concurrent capacity |

As shipped, `starter` needs both Claude Code and Codex. With only one of them, the
Operator writes an adapted copy of the team for your providers and keeps its name;
there are no per-provider variants. `first-project` is starter's old name and
still starts it, so an old `rig up first-project` now starts a Claude builder and a
Codex reviewer. If you already have a rig named `first-project` (or `starter`),
`rig up first-project` refuses instead and names the `rig up <name> --existing`
command that brings that rig back.

Claude seats use the native default model, as the Claude kernel does: OpenRig
does not pass a model override. Read the selected harness's configured model and
show it alongside the team and launch command before proceeding. Confirm account access to any pin; if unavailable,
ask for a supported model choice rather than silently substituting a model or
provider. After launch, confirm the actual native model before assigning work.

### Launch the starter team

```sh
cd <your-repository>
rig specs preview starter --kind rig
rig up starter --plan
rig up starter
rig status
rig ps --nodes --rig starter
```

Preview the selected seats, models and resources. The team starts in the folder you run `rig up` from (add
`--cwd <folder>` to pick another), and plan checks resolution and preflight for that folder. The kernel is already your entry point; this step starts the chosen project
team. Read readiness for the project seats, not only daemon health. Have the person answer a named authentication, trust, hook-review or
permission prompt before giving that seat work; a launch default, or their answer for another seat, isn't their answer to this one. When the person works through their own agent, the `rigs` skill tells that agent to bring each trust, hook-review or permission prompt to them as a question and to send their choice itself, rather than have them open that seat's terminal or type into it; a sign-in still needs the person. When a seat stops at such a prompt, `rig up` reports
`Status: partial`, prints `Startup attention (<seat>): <reason>` and exits 1;
`rig ps --nodes` repeats it as "Startup details". The reason ends with the command
to run once the prompt is answered: `rig seat continue <seat>`, which delivers the
seat's startup context in the same conversation. No new team is needed when
returning to an existing project.

Once the person's first team is ready, tell them once that Studio, OpenRig's web
page, is open on their computer. Give them its address: `studio.url` in
`curl -s http://127.0.0.1:<daemon port>/healthz`. The daemon's own address,
`http://127.0.0.1:<daemon port>` (7433 by default), also forwards a browser on
this machine to it, and `rig ui open` opens it there. Say that Needs you is where their team asks them things, and
the Press is where its posts and front page appear. Studio sets them up by itself once their first team
starts: each team's post comes at 05:00 and the front page at 07:00, in their time zone. If `/healthz` has no `studio` field, Studio is off or not installed; don't
mention it. Over SSH, the address works only through a forwarded port, so say so
rather than give an address their browser can't reach.

When a seat pauses, open its existing terminal with **o** in the startup view.
Read the proposed command, working directory and target instance. For an intended
local `rig` call, choose the native prompt's one-time approval if that is the scope
you want; a saved command-prefix allowance also affects future matching calls.
Decline an unexpected operation and tell the same agent what to do instead.
Approval controls whether an action may run; the sandbox controls its filesystem
and network access. Turning approvals off does not grant network access.

After answering, watch for the command's result and the agent continuing. Read
the corresponding task and its history from your ordinary terminal. If an
operation timed out, read its result before asking for another attempt: it may
already have taken effect. A delivered message or disappearing prompt alone is
not progress. If startup is still waiting for context delivery, use **c** (or
`rig seat continue <seat>`) for the same occupant, then **r** to refresh. If the
command times out, check `rig seat status <seat>` before trying again. Do not
start another seat to clear a prompt.

Starter is a deliberately small starting point. For a bigger team, `factory` is
built in (seven agents, using more concurrent capacity), and so are the specialist
teams `code-review`, `research` and `pm`. Inspect `rig specs ls --kind rig` and
`rig specs preview <name> --kind rig` before selecting one (`pm` is also an agent
spec's name, so a preview without `--kind rig` reports it as ambiguous). A team published on GitHub, such
as workshop, installs from its folder link with `rig up <link>` (see
[publishing a rig bundle](publishing-a-rig-bundle.md)).

## Give the builder an outcome

For example, in a project that imports CSV files:

```sh
rig send dev-build@starter 'Improve the CSV import error when a required column is missing: name the column and leave the existing data unchanged. Add a regression check, ask dev-review for an independent check of the exact candidate, and record the result and how I can try it. Keep the change local; do not publish.'
```

Replace the example with a real problem in your repository. Include what the
user should observe, a boundary and how success can be checked. The builder
creates and claims a durable task, implements it, and routes the selected
independent check. You should not have to relay the review between terminals.
`rig send` is the initial conversation; the queue and repository artifacts
retain the work. An unbound shell does not need to impersonate a queue owner.

Seat addresses carry the rig name (for example, `dev-build@starter`). From an
actual project seat, follow the work with
`rig queue list --limit 1000`: its default scope is the caller's current rig.
`queue list` has no `--rig` option. From an observer shell or another rig, use
`rig queue list --destination dev-build@starter --limit 1000` and the same
command for `dev-review@starter`, after verifying those live addresses.
These show each destination's obligations, not a whole-rig view. An unbound shell
must not pretend to be a seat to change scope; use `--all-rigs` only when that
broader view is intended. Then read `rig queue show <id> --full` and
`rig queue transitions <id>`. A delivered message is not a reviewed result.
Read the artifact, exercise its behavior, and check the candidate reviewed.

## Share the dashboard and return to it

After install, and whenever the person wants their agents again, the installing agent runs
`rig terminal open saved:kernel --window` and checks the result. It does not
finish by suggesting a dashboard command for the person to type.

**Only if that window cannot open**, `rig tui --shared` is the dashboard-only
fallback. Explain the window failure and help with this fallback if chosen;
it does not show the Advisor or Operator conversation.

A fresh kernel runs the ordinary TUI in its existing `operator-human` terminal.
This command attaches another client to that terminal. **Ctrl-b, then d**
detaches without quitting the TUI; return with the same command and the view
stays where it was. Another authorized agent can capture or operate that same
pane. It should tell you before changing your view. The terminal is not a
human inbox and does not prove anyone is watching it.

Plain `rig tui` remains an independent local view. If an older kernel or a TUI
you quit shows a shell, run `rig tui` in that shell once. `--shared` does not
start or replace a terminal, so a missing binding is reported with recovery
guidance rather than creating a second kernel.

Herdr users follow the same launch and task path. To place the managed team in
Herdr, use `rig terminal open starter --provider herdr`; for the shared
dashboard together with the kernel conversations, use the
[saved first view](#open-the-kernel-conversations). The equivalent
cmux provider is also available. Read the opened/absent/degraded result: a
partial terminal view is not a healthy team. A `--provider herdr` open focuses a
workspace that still shows this view live instead of adding a copy; otherwise it
adds a new workspace, numbered when the name is taken. From inside Herdr, `rig terminal open <view> --window`
focuses a matching space instead of adding one. Herdr's own status for a seat can
read idle or unknown while OpenRig shows it waiting (`needs-input`), for example in
a narrow tile that wraps Claude's footer, or in a tile that shows the inner tmux
status line (with `terminal.status_bar` on, or for a seat session OpenRig
adopted rather than created). Use OpenRig's view or the Feed to find waiting
seats. This is terminal integration, not native plugin enrollment.

For team views with interactive panes, the open result distinguishes the dashboard
overview from the team's lead conversation and asks whether you can see the team.
This reminder is omitted from the default kernel view and entirely read-only watch
views. If the provider cannot open, each labelled fallback command joins a different
seat. Keep all returned commands
complete when sharing them; a created workspace alone does not confirm visibility.

### Built by the community

Tools built around OpenRig are maintained by their authors. We have not tested them;
this list does not promise support or compatibility with your OpenRig version.

- **[Rig HQ](https://github.com/dmelo/rig-hq)**, by [dmelo](https://github.com/dmelo):
  a read-only pixel-office viewer for rigs, seats, attention and queue handoffs, as
  described in the [author's introduction](https://github.com/mvschwarz/openrig/discussions/879).
  The author reports testing it with OpenRig 0.6.5. See its repository for setup and support.

## Continue real project work

Return to the same owner with the next outcome, citing the earlier result.
The seat address and durable queue survive closing your viewing terminal.
Keep intent, acceptance and evidence in the repository's existing project,
mission and slice artifacts; the starter reads those before inventing a path.
`rig context work-install` lists what the project declares (intent, context files,
skills). Without `--project` it picks the project by the seat's rig, then by the
working directory, and stops with `project_required` and the exact `--project`
commands only if several still match.

If the project has no work tree, start with `rig workspace doctor` and
`rig scope mission create --help`, then `rig scope slice create --help`. Set
the actual intended outcome before creating work. `rig scope` retains what is
being built. When repeated coordination warrants a workflow, discover with
`rig workflow specs`, inspect its owners and inputs, and instantiate the
selected name with `rig workflow instantiate --help`. To write your own, see
[Workflow specs](workflow-specs.md). A workflow is not needed merely to make the
first local change.

For a continuing team, [OpenRig Software Factory](../../packages/daemon/specs/agents/shared/skills/core/openrig-software-factory/SKILL.md)
offers manual/team work, queue-supported orchestration without Workflow, and an
optional explicit Workflow path, with wake defaults, token costs and permission
choices visible. Give its short request to your existing agent. After
installation, discover the compatible bundled recipe with `rig context show
skills/core/openrig-software-factory --json`; retain a missing/version-mismatch
result rather than silently using newer instructions. Its growth section keeps
three choices clear: stay with the pair, add one or two seats to the running rig
with `rig grow` and no YAML, or optionally author a custom rig. It covers
new-seat context/work ownership, concurrency costs and saving the expanded spec.
This guide remains the short first-use path.

## Move a seat to the other runtime

When a provider reaches its usage limit, or a seat would do better on the other
runtime, move that one seat instead of rebuilding the team. Ask the Operator
agent, or run it yourself:

```bash
rig seat set-runtime dev-review@starter --runtime claude-code --reason "Codex limit" --dry-run
rig seat set-runtime dev-review@starter --runtime claude-code --reason "Codex limit"
```

The dry run shows the target's settings and where each comes from (an explicit
option, the seat's agent spec for the target runtime, or the runtime's own
default), what is cleared, and the costs below. For a switch to Claude Code it also
checks, by reading `claude --help`, that the installed Claude Code offers the selected
permission mode, and names a blocker when it doesn't or can't tell; the real switch
checks again before it launches. Nothing changes until you run it without `--dry-run`.

Retiring the old occupant can stop work it started, such as a long-running build.
For a Codex or Claude Code seat, the dry run lists the names and PIDs of child
processes it can verify. If it can't verify the list, check the terminal before
switching. An empty list only describes what was running at the time of the check.

Use `--runtime pi` to move a Claude Code or Codex seat to Pi; use `--runtime
claude-code` or `--runtime codex` to move back. Pi uses a fresh managed state
directory. Select a prepared Pi account with `--account-home /absolute/path`
(the directory must contain readable `auth.json`), or use the target's configured
login. A source account override or Claude token is cleared only at commit;
credentials are never converted between runtimes. Pi-to-Pi account changes keep
Pi settings, but cross-runtime switches resolve settings afresh for the target.

Use `--runtime omp` for the OMP RPC runner or `--runtime omp-tui` for the
native OMP terminal. Both accept a target `--model` and `--effort`.

A runtime listed by `rig community-harness list` can be the target too: pass its
name, for example `--runtime cursor`. The switch needs that harness's preset
installed on the daemon, and refuses with `runtime_target_unavailable` when it
isn't. A community harness places no guidance, skills or startup files, so a
switch to one doesn't project the seat's skill loadout and says so in its notes.
Moving the other way works the same: a seat on a community harness can switch to
a built-in runtime while its own preset is still installed.

A configured `launch_wrapper` carries across runtime switches among Pi, Codex
and Claude Code. It must support each successor executable and preserve that
runtime's credential environment. A wrapped Pi seat cannot switch to Claude
Code; set `launch_wrapper: []` in the authored spec and re-apply it first.

The new runtime takes over before the old one stops. Its successor starts beside
the current occupant, reads a handover (the seat's recap, its open rows and the
predecessor's screen), and confirms it with `rig seat set-runtime <seat>
--confirm <switch-id> --note "<what it will do first>"`. Only then does the seat
move: same address, connections and queue rows, with in-progress claims moved
to the successor. If the successor doesn't confirm within 180 seconds
(`--confirm-timeout`), nothing changes and the current occupant keeps the seat.
A seat can switch itself. `rig seat status <seat>` shows an open or interrupted
switch, and `rig seat set-runtime <seat> --recover` finishes one from its record.

What it costs:

- **A new conversation.** Native history isn't converted; only the handover
  carries over.
- **The same address, a different terminal.** The seat's pane and scrollback
  change.
- **The team file isn't rewritten.** The database and `rig export` show the new
  runtime; the YAML you imported keeps the old one, so a later converge against
  it reports a deferred `change_runtime`. Export the rig, or edit the member's
  `runtime:`, to keep them in step.
- **On a change of runtime, source settings are cleared, not mapped.** The model,
  effort, Codex profile and an explicit native permission choice don't carry over,
  and neither does a model or effort the agent spec declares for the source
  runtime. Member and rig permission policy are kept.
- **An account move within one runtime keeps the seat's own settings.** With
  `--account-home`, or back to the configured account, the seat keeps its model,
  effort, advisor, Codex profile and permission choice unless you give one, so a
  seat set to Manual stays in Manual and one set to another model stays on it.
- **Two processes until cutover.** The successor runs on the target's account
  while the switch is open.
- **OpenRig adds allow rules for the switch's own steps.** A Claude successor reads
  its identity, confirms the handover and reads its queue under those rules, so in
  any permission mode those steps don't normally ask. Two exceptions: Claude checks
  a seat's own deny and ask rules before any allow rule, so a deny rule of the seat's
  that matches a step still blocks it and a matching ask rule still prompts (in
  Claude's `dontAsk` mode it denies the step instead, with no prompt to answer); and
  the confirmation gets no rule when the seat's name can't be written literally in
  one (it has characters other than letters, digits, `_`, `.`, `:`, `@` and `-`), so
  it follows the seat's permission mode: it can ask, or under `dontAsk` be denied. The read-only ones (`rig whoami`, `rig queue whoami`,
  `rig queue list`, `rig queue show`) stay allowed in that Claude conversation
  until a fresh launch, including a relaunch that continues it unless the seat
  records Claude rules of its own. Everything else follows the mode. Another
  permission prompt from a Claude successor goes where the seat's own prompts go
  (its person's Needs you, or its return route), and the switch waits up to an
  hour from its start for the person, then gives the successor its usual time to
  confirm, holding the seat's messages and queue wakes meanwhile.
  `rig seat set-runtime` returns at once and names the question, and
  `rig seat status` shows the switch and how it ended. If the question is still
  open at the hour, the switch ends without moving the seat and withdraws it. If
  no one can be asked, the switch ends at its usual deadline without moving the
  seat. Either way it says which prompt it was waiting at.
- **Messages are held during the switch.** A `rig send` to the seat while it
  switches isn't typed; it says the seat is switching and until when. Send it
  again afterwards to reach whoever holds the seat.
- **Leftover files after a failed switch.** The target runtime's prepared seat
  storage and projections can remain.
- **Single-pane seats running Codex, Claude Code, Pi or either OMP mode.** Startup slash commands aren't
  run by a switch; the dry run lists them.

## Stop your teams

`rig down <rig-name>` ends that rig's agent sessions and work in progress.
A terminal OpenRig didn't start, such as a seat `rig attach --self` recorded as a tmux pane, is left running as its
owner's: `rig down` releases its seat, as `rig unclaim` does, and names it ("Released, not stopped"). A seat recorded
as an external CLI (joined outside tmux, or from a pane whose tmux details OpenRig couldn't read) is left running and
keeps its claim ("Not stopped"); `rig unclaim` releases it.
Read `rig ps --nodes --rig <rig-name>` first so you can see who will stop;
`rig down` also prints the rig's recorded agent sessions and their activity
before stopping them, then what still depends on those seats: open rows routed or
addressed to them, the receiving agent, and escalations that go to them, each with
a possible action. That part only reports; the stop goes ahead either way, and
`rig doctor` shows the same for seats already stopped ([edge types](edge-types.md)).
For example, to stop starter:

```sh
rig down starter
```

For "stop everything", list the rigs with `rig ps --json` and run `rig down`
for each one you want stopped. Include `kernel` last if you want the Operator,
your Advisor and the queue worker stopped too; the Operator cannot continue helping
after its own session ends. Check each result before calling the shutdown done.

`rig daemon stop` stops only the background service and preserves agent tmux
sessions. If you also want that service stopped, run it after stopping the rigs.
A daemon stop isn't a stop of the seats: it changes no seat's desired state, so a
seat that declares `keep_alive` and is gone when the daemon starts again is
relaunched. To keep a seat or rig down, stop it with `rig seat stop` or
`rig down`; each records the stop before it stops anything, so the seat stays
down even if the daemon dies midway
([Keep a seat running](rig-spec.md#keep-a-seat-running-keep_alive)).
If the Operator is handling this full shutdown and kernel is included, it gives you this
last step before running `rig down kernel`: once kernel is down, run
`rig daemon stop` in your own shell and check the result. The Operator's session
ends with kernel, so it cannot run that final command for you afterwards.
If the daemon is already stopped, use `rig daemon start --no-kernel` to restore
the lifecycle API without booting a new kernel, then stop the remaining rigs.

## Incomplete setup and restart

| Observation | Next action |
| --- | --- |
| Tool missing or login fails | Use the specific setup/auth hint; recheck that executable in the launch shell. Do not send work to an unready seat. |
| "Startup attention" or "Startup details" names a prompt | Answer the login, trust or bypass prompt in that seat's terminal, then run the `rig seat continue <seat>` it shows. |
| A restored seat still counts as needing attention after its prompt was answered | After a full restore of a Claude or Codex seat, the daemon clears this by itself once the seat reads running or idle and passes its check. If it still counts, check its `restoreOutcome` in `rig ps --nodes --json` (the RESTORE column): when it is `attention_required`, run `rig seat clear-attention <seat>`, which says which check failed; answering the prompt again or running `rig seat continue` doesn't change it. For a partial restore, submit any startup text left in the input box without sending it again, and wait for the agent to respond before clearing attention. See [After a restored seat's prompt](agent-startup-guide.md#after-a-restored-seats-prompt). |
| "Readiness timeout after 30s — harness did not become interactive" | The harness took longer than the readiness window. Raise it for the next launch with `rig config set runtime.readiness_timeout_seconds <1-600>`, then relaunch that seat. |
| "Claude resume did not finish within Ns; Claude may still be starting, so the launch was kept" | A restored Claude seat was not interactive when the wait ended. Its pane and resume token are kept. Look at the pane; once Claude is up, run `rig seat clear-attention <seat>`. The wait is about `runtime.readiness_timeout_seconds` in total for each seat (default 30 s), counting the first 3.2 s, and the time adds up seat by seat in a restore. Raising the setting for slow fresh launches lengthens it. For a long restore, choose a caller budget for the whole operation, for example `rig up <rig> --existing --timeout 900` (positive whole seconds; default 120). This also works with `--host` and `--plan`, and changes neither per-seat readiness nor retry behavior. If the caller's wait expires, that is not a rollback: check `rig ps` before running it again. `rig launch` still uses a 120 s caller wait. |
| The daemon exits with code 69 after one `OPENRIG_LISTEN_FAILED <errno> <host:port> <guidance>` line | Its listener couldn't bind that address, so the daemon didn't start; it writes no shutdown receipt and records no stop. For `EADDRINUSE`, inspect what holds the port before stopping it, or run `rig daemon start --port <unused-port>`. A supervisor should treat exit 69 as needing a look before another start, not as a crash to restart. |
| Daemon is healthy, kernel is still starting | Read `rig status` and `rig ps --nodes --rig kernel`; kernel readiness is separate. |
| `rig status`, `rig terminal open` or `rig daemon start --wait-for-kernel` says a seat "needs attention" or "is waiting on a person" | The daemon flags that seat, and the line gives its recorded reason: a startup that failed or stopped at a sign-in, trust or other gate, a held message, a missing required file, or a question. "Is waiting on a person" means the daemon sees a live question you can answer in that seat's terminal. Look at it with `rig capture <seat>` or in its tile, then follow the row above that matches its message. "Couldn't check" means the check itself failed; it says nothing either way. |
| A Codex seat, including the kernel's Operator, answers every turn with a model error such as "… not supported when using Codex with a ChatGPT account" | Its Codex sign-in works, but that account can't run the model; the kernel picks its runtimes from the providers chosen at setup and their sign-ins, not from which models an account can run. If Claude Code is signed in, move just that seat: `rig seat set-runtime <seat> --runtime claude-code --reason "<model> isn't available to this Codex account"` (`--dry-run` first). Otherwise give it a model the account can run with `rig seat set-model <seat> --model <id> --reason "…"`, then start it again with `rig seat launch <seat> --fresh --stop --reason "…"` and check the model it reports. |
| Kernel seats fail within a second of the first start, and tmux reports "server exited unexpectedly" | Check that your tmux can capture a pane, then start the failed seats again; see the tmux check below this table. |
| Shared terminal is absent | Check the kernel's `operator.human` terminal separately from its agents; recover only that seat as described below. Standalone `rig tui` remains available while resolving it. |
| Viewing terminal was closed | Open the conversations again with `rig terminal open saved:kernel --window`; `rig tui --shared` is only the dashboard fallback if that window cannot open. Do not relaunch the team. |
| Daemon restarted but tmux survived | Re-read `rig status` and the existing queue; a daemon restart is not a fresh project. |
| Host reboot lost tmux sessions | Starting the daemon restores the kernel when that start finds all of its seats lost. It can also continue its own interrupted restore when the same occupants are recorded and tmux confirms their sessions are absent. A deliberately stopped kernel stays down. Check `rig status`. If the kernel is wholly down, restore it with `rig up kernel --existing`. If another kernel seat is running, preview recovery of one stopped seat with `rig launch kernel <logical id> --plan`, then run `rig launch kernel <logical id>`. For other rigs, open `rig`, start the daemon if needed (press **S** if it opens on the work views), and select the existing rig and seats. Resume is the default. A fresh conversation needs a separate decision. Seats that declare `keep_alive` and weren't stopped on purpose come back by themselves once the daemon runs. When a seat runs out of attempts, `rig ps --nodes -A` shows `attention_required` as `att` in the LIFECYCLE column. List those seats with `rig ps --nodes -A --filter lifecycleState=attention_required`. See [Keep a seat running](rig-spec.md#keep-a-seat-running-keep_alive). |
| OpenRig's home moved (a new `HOME`, account or machine), and restoring an existing rig reports that no rig was found | A shell that exports `OPENRIG_HOME` (legacy `RIGGED_HOME`) or `OPENRIG_DB` still points `rig` and any daemon it starts at the old home, and a daemon started there makes an empty home at that path. Run `rig daemon stop` from that shell first. Then point `OPENRIG_HOME` at the new home folder and `OPENRIG_DB` at the database file in it, or unset them (an unset `OPENRIG_HOME` follows `HOME`), and start the daemon again. A seat whose saved folder isn't on this machine starts in another folder, which the restore names when it can read the seat's terminal; to choose the folder, run `rig up <rig> --existing --cwd <dir>`. |
| Launch reports no usable snapshot | Inspect the existing rig and retained project files, then follow the same-seat recovery below. |
| Work is waiting on a prompt or decision | Read the row, transition and named prompt; preserve the obligation until the missing decision arrives. |

**After a hard kill** (the machine lost power, or every process was killed): bring the seats back on the safe path first.

1. `rig up <rig> --existing`. It restores the rig as a whole from its latest usable snapshot, resuming each seat's
   conversation where its restore policy allows: `resume_if_possible`, an agent seat's default. A seat set to
   `relaunch_fresh` or `checkpoint_only` starts fresh without trying.
2. For any seat it can't bring back, `rig launch <rig> <seat>`, one seat per command. It resumes that seat's current
   recorded conversation under the same policy; after a hard kill, the same conversations came back. It needs a
   usable snapshot too: if the rig has none, take one with `rig snapshot <rig>` first (launch's refusal says the same).
3. Only for a seat with no conversation to resume: `rig seat launch <seat> --fresh --recap --reason "<why>"`, which starts a new
   conversation. It needs the seat's saved startup context and refuses without it; then the original session has to be
   restored by hand. `--recap` adds a recap of the seat's earlier session when its record can be read (Claude Code and Codex);
   when it can't, the seat still starts fresh, with a warning that no recap was sent.

None of these starts a second copy of a seat that's still running. `rig up --existing` leaves a seat with a live session
as it is and names it, `rig launch` leaves a running seat as it is, and `rig seat launch --fresh` refuses a live seat
unless you add `--stop`.

A fresh Claude seat on the same home and folder can still recall things on its own: Claude Code keeps an automatic
memory per project folder (under `~/.claude/projects/<folder>/memory/`, as Claude Code 2.1.330 does), apart from the
recap OpenRig gives it. What it recalls from there may be older than the recap.

**When the shared kernel dashboard is missing.** The dashboard runs in the
kernel's `operator.human` terminal seat. Restoring the Operator, your Advisor and
the queue worker does not also restore an unselected terminal. Read
`rig ps --nodes --rig kernel --json` and use the terminal's registered
`canonicalSessionName` for the `operator.human` row. Replace `<dashboard-session>`
in the commands below with that name. Check the actual pane with
`rig capture "<dashboard-session>"`: a persisted running row alone does not prove
that its tmux session is alive.
A daemon or transport error is not proof that the terminal is absent.

- If only the viewing window closed and the TUI is still running, reopen it
  with `rig terminal open saved:kernel --window`.
- If the TUI exited but its terminal shell remains, run `rig tui` once in that
  existing pane. A fresh seat is unnecessary.
- If the terminal session itself is absent, start only that existing seat:

  ```sh
  rig seat launch "<dashboard-session>" --fresh --reason "recover missing shared kernel dashboard"
  ```

  The terminal has no agent conversation to resume. Its fresh-start action
  runs `rig tui` after the shell is ready; sibling agent sessions stay
  unchanged. This command intentionally omits `--stop`, so it refuses to
  replace a live occupant. Check the result before repeating it, then run
  `rig capture "<dashboard-session>"` to confirm the TUI and
  `rig ps --nodes --rig kernel --full` to check the seats. Once the dashboard
  is running, open its view with `rig terminal open saved:kernel --window`.

Opening `saved:kernel` places a view of existing sessions; it cannot create a
missing terminal. Whole-kernel recovery is for the all-seats-lost case in the
table; `rig up kernel --existing` leaves a seat with a live session as it is and names it.
A retained `excluded_from_subset` reason may come from an earlier subset
restore; inspect its event before attributing it to the latest reboot.

**When the kernel's seats all fail at the first start.** A report on Oracle Linux 10
([#980](https://github.com/mvschwarz/openrig/issues/980)) traced this to the distribution's packaged tmux, whose
`tmux -V` prints `next-3.4`: its server exited on every `capture-pane -p`, also outside OpenRig. `rig setup` (its tmux
step) and `rig doctor` (`tmux_capture` in `rig doctor --json`) run this check for you on a throwaway server and name the
fix when capture fails; they test what tmux does, not its version. To run it by hand, without touching your own
sessions:

```sh
tmux -L "openrig-check-$$" -f /dev/null new-session -d -s check
tmux -L "openrig-check-$$" capture-pane -p -t check >/dev/null && echo "capture-pane works"
tmux -L "openrig-check-$$" kill-server
```

If the second command fails because the server exited, put a tmux that passes this check first on your `PATH`; the
reporter built tmux 3.5a into `/usr/local/bin`. Then, from a shell where `tmux -V` shows that tmux, restart the daemon
and start the failed seats again, as the reporter did:

```sh
rig daemon stop
rig start --last
rig ps --nodes --rig kernel --full   # the failed seats show "failed" under STARTUP
rig up kernel --existing --fresh <failed seats> --yes
```

This recovery is for the case the reporter hit: the kernel's seats failed and none of them is still running.
`rig up kernel --existing` leaves a seat that still has a live session as it is, and names it. Name the failed seats by their logical
IDs, for example `advisor.lead operator.agent operator.human queue.worker` when all four failed. `--fresh` starts a
new conversation for each seat you name. Seats you don't name follow their normal recovery policy and may remain
awaiting a decision if their old conversation can't be resumed. A later `rig daemon start` doesn't retry the failed
seats by itself: once a kernel exists, startup skips the built-in kernel boot and restores only a kernel whose seats
were all lost, not seats that failed. `rig status` then reads `Kernel: skipped` unless some of its seats are running
and ready, so check `rig ps --nodes --rig kernel --full`.

**When every agent stops at once on Ubuntu 22.04.** Ubuntu 22.04's packaged tmux, 3.2a, can exit its whole server
when it's asked about a pane or session that has just closed. OpenRig checks each seat about once a second, so when a
seat's session closes, the next check can stop every agent on that tmux server, and tmux reports "server exited
unexpectedly". This was reproduced with Ubuntu 22.04's `tmux 3.2a-4ubuntu0.3` for a closed pane, a closed session,
and a closed pane in a window that stayed open. If `tmux -V` prints `tmux 3.2a`, put tmux 3.4 or later first on
your `PATH`. Newer versions weren't tested against this crash; #980's reporter runs 3.5a, and none of OpenRig's own
machines runs 3.2a. One way to get one is to build a current release from the tmux project, as that reporter did:

```sh
sudo apt install build-essential pkg-config bison libevent-dev libncurses-dev
# in the unpacked release tarball:
./configure && make && sudo make install   # installs into /usr/local/bin
```

Then restart the daemon from a shell where `tmux -V` shows the new tmux. A tmux server that's already running keeps
its version until it exits, so the change applies to servers started afterwards. If a crash already stopped your
agents, recover as for lost tmux sessions in the table above.

If a snapshot is unavailable, the startup view checks the selected seat's
retained startup source and authoritative occupant relation. It reports a
missing or ambiguous source instead of selecting an arbitrary historical row.
Repair the named source, retry, or leave the seat stopped. Check the retained
queue, project notes and observed result before continuing work.

`rig setup` prints the short form of this path after ready, incomplete and dry-run
results; JSON output includes it as `nextSteps`. This guidance does not mean the
kernel is ready: retain any named failures, check the actual seat state, then
offer `rig terminal open saved:kernel --window`. If the person chooses a manual
attachment after a failure, derive the exact command from the current Operator
binding [above](#talk-to-the-operator-in-any-terminal); not every failure prints
one. Hand the goal and project folder to the ready
Operator rather than implementing the project during installation. `rig status`
points back here while no rigs are registered.

### Use the startup and work TUI

Type `rig` in an ordinary terminal to open the startup and work TUI. It shows
the daemon address; **d** expands the selected instance path and diagnostics.
If the daemon is stopped, press Enter
to start that daemon, then choose the rigs and seats you want. Kernel is
recommended first; selecting the Operator does not start every kernel seat.
The same view is available with **S** from ordinary TUI work.
**?** opens Help even while connection checks are pending. **w** skips startup;
**Esc** goes back, or leaves startup from its first page. These choices do not
start a daemon or a seat. **L** opens local reading before or after connecting:
choose configured Specs, project intent, projects, or missions and slices, then
select a directory or file. **r** reads the selected source again; **Esc** returns.
Local reading uses this machine's configured workspace paths and file allowlist,
including when the selected daemon address is remote. It shows disk provenance,
missing or denied sources, binary files and the 1 MiB text truncation boundary.
These disk snapshots may change after reading and do not supply live queue,
execution or topology state. Once connected, the TUI opens the ordinary work
views by itself unless you have already pressed a key; **S** returns to startup.
A stalled live read does not prevent Help or local reading.
When terminal transport is unavailable, **t** starts the empty terminal service
so recovery choices can be inspected. It launches no seats.

For a previously occupied seat, Enter attempts its previous conversation.
If history is unavailable, read the reason. **f** opens a separate fresh-start
decision for that named seat; **Esc** declines without launching it. A confirmed
fresh conversation receives the configured context and retains the old history,
but does not resume that history. Authentication or runtime failures require
repair of that prerequisite. **o** opens the existing native terminal here; detach
to return (tmux defaults to Ctrl-b, then d). Decide native trust/auth prompts
there. If a fresh start paused before context delivery, **c** finishes that
delivery to the same occupant (from a shell, `rig seat continue <seat>` does the
same). **r** reads actual state again; **d** expands details.

## Run the daemon under a supervisor

`rig daemon startup on` makes the OS manager the one owner of this home's daemon:
a systemd user unit on Linux, a launchd agent on macOS. The manager starts the
daemon at login (on Linux, at boot too, with linger) and starts it again after a
crash. `rig daemon startup off` hands it back to `rig daemon start`.
`rig daemon status` says whether it's on.

### Turn it on

```bash
rig daemon startup on
```

- **The daemon that runs now is stopped first,** through whatever started it. One
  you started by hand is stopped as `rig daemon stop` stops it, with its shutdown
  receipt. The tmux server and its seats keep running.
- **It writes the unit or agent** that `rig daemon startup --print` prints
  (`~/.config/systemd/user/openrig-daemon-<id>.service`, or
  `~/Library/LaunchAgents/dev.openrig.daemon.<id>.plist`), and a private file,
  `$OPENRIG_HOME/daemon-startup.env` (mode 0600), with the rest of this shell's
  environment (below). Then it enables and loads it, and waits for the daemon to
  answer, as `rig daemon start` waits. If that file is missing later, the manager
  still starts the daemon, without the variables it held (bearer tokens among
  them): `rig daemon status` says the file is missing, and under launchd the
  daemon's log does too. Run `on` again to record it.
- **Run `on` and `off` one at a time for a home.** Two at once aren't kept apart,
  so the unit or agent from one can end up beside the other's private file. Run
  `on` again if two overlapped.
- **On Linux it says whether linger is on,** with `loginctl enable-linger <user>`
  when it's off. Without linger, the unit starts when you log in and stops when you
  log out.
- **Run it again** and it says so when nothing changed. When the install changed
  (a new `node` path, a changed `daemon.port`) or this shell's environment did, it
  writes the files again and restarts the daemon through the manager.
- **It turns off a registration under the fixed names earlier versions of this page
  used** (`openrig-daemon.service`, `local.openrig.daemon`) when it runs this home's
  daemon, so two don't both start it at login. Its file stays, for you to delete.
  One whose home can't be read may run another home's daemon, so it's left as it
  is, and `on` names it with the command that shows which home it runs.
- **When the manager can't be reached from this shell** (no systemd user manager, or
  no desktop session on a Mac reached over SSH), it says so and changes nothing.
  When it can't write or load the files, it puts back what was there, reads it back,
  and says what it couldn't put back. Then it starts the daemon by hand again, so you
  still have one, and names a registration still there beside it.
- **`--print` with `on` or `off`** prints the file and changes nothing.

### The daemon's environment

`rig daemon start` gives the daemon this shell's environment, and seats start from
the daemon's: the agents' API keys, `GH_TOKEN`, a custom `PATH`, the bearer tokens.
A daemon the manager starts has the environment `rig daemon startup on` recorded,
not the environment of the shell you run a later command in.

- **What it records:** what `rig daemon start` from this shell would give the daemon.
  The unit or agent sets the daemon's own settings: `OPENRIG_HOME`, the port,
  database, bind host and transcript settings from this home's config, `PATH`,
  `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `TMUX_TMPDIR` and the locale. A relative
  `db.path` is written as the file it names from the folder you run it in, since the
  manager starts the daemon in your home folder. Everything else,
  secrets included, goes in the private file and is never printed. systemd reads it
  with `EnvironmentFile=`. The launchd agent runs `/bin/sh`, which reads the file and
  then runs `node` in its own place, so launchd's job is the daemon itself.
- **What it leaves out, by name:** what belongs to the terminal, login or shell it
  runs in. That's `TERM`, `TMUX_PANE` and a terminal's own variables; `SSH_AUTH_SOCK`,
  `SSH_CONNECTION`, `DISPLAY`, `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS`;
  `PWD` and `SHLVL`; what a service manager sets for its own processes; and the seat
  or agent session the command runs in. `OPENRIG_NO_KERNEL` and
  `OPENRIG_ALLOW_DB_CONFLICT` are left out too: they're one start's choices
  (`--no-kernel`, `--allow-db-conflict`), and a daemon the manager starts at login
  boots its kernel and checks its database as a plain `rig daemon start` does. The
  manager gives the daemon its own runtime
  folder and session bus, and `SSH_AUTH_SOCK` where the desktop or the user manager
  has one. `TMUX` is kept as its server's socket only: with `terminal.tmux_server` at
  its default, `inherit`, it says which tmux server holds the seats.
- **To change it,** run `rig daemon startup on` again from the shell the daemon should
  have. `rig daemon status` says when this shell's environment differs from the one
  recorded, naming the variables, never their values. A restart through the manager
  keeps the recorded environment. `rig config set` says the same for the settings
  the unit or agent records (`daemon.port`, `daemon.host`, `db.path` and
  `transcripts.*`).

### Once it's on

- **Every start goes through the manager:** `rig daemon start`, and the starts
  `rig up`, `rig start`, `rig context` and the TUI make (`systemctl --user start`;
  `launchctl kickstart`, or `bootstrap` when the agent isn't loaded). A `--port`,
  `--host` or `--db` other than this home's config, `--allow-db-conflict`, or
  `--no-kernel` asks for another daemon than the manager's (whose daemon boots its
  kernel, as it does at login and after a crash), so it runs the daemon by hand for
  that start, and says so.
- **`rig daemon stop` goes through it,** so the manager doesn't start the daemon again
  behind your back: `systemctl --user stop`, or `launchctl bootout`, after which the
  agent stays in LaunchAgents and loads again at the next login. The stop checks the
  daemon's shutdown receipt as before.
- **`rig daemon restart`** is `systemctl --user restart`, or under launchd
  `launchctl kill SIGTERM` and then `launchctl kickstart` once that daemon has shut
  down (`kickstart -k` only if it's still there after its shutdown budget), and waits
  for the new daemon. With no manager running the
  daemon, it's `rig daemon stop` then `rig daemon start`. The seats keep running.
- **A daemon started by hand beside the registration** is stopped and restarted
  directly, as before. `rig daemon status` names it, and `rig daemon restart` hands it
  to the manager.
- **A registration that doesn't match this install, or can't be read:** a start runs
  the daemon by hand, as before, and says why. `rig daemon startup on` updates it.

### Turn it off

```bash
rig daemon startup off
```

It unloads and removes the unit or agent and the private file. A daemon the manager
ran is stopped through it and started again as `rig daemon start` starts it, with
this shell's environment, so it keeps running; it no longer comes back after a crash
or at login. A daemon started by hand keeps running as it is. Seats keep running
throughout.

- **When this shell can't confirm the manager's daemon answers** (a sandbox that
  blocks the check), it's still stopped through the manager, judged by its PID, and
  started again by hand. When that stop can't be confirmed, nothing is removed, and
  it says so.
- **When whether the manager runs a daemon now can't be read** (`systemctl --user show`
  or `launchctl print` fails), nothing is stopped or removed, and it says so.
- **When a step fails,** it says which registration is still there, beside the
  daemon it starts by hand.
- **`rig destroy`** does the same removal, starting no daemon, before it removes this
  home's state, so no daemon starts for the destroyed home at the next login. Under
  systemd it also stops the unit (`systemctl --user disable --now`), so a daemon
  systemd is starting again after destroy's own stop doesn't outlive the state;
  launchd's `bootout` already stops its job. It does this even when this home's
  config can't be read. When the manager can't be
  reached, it removes the files and prints the commands left. Whatever it couldn't
  remove, it says so and still goes on: until you run those commands, a
  registration left behind starts a daemon for the new, empty home at the next
  login. With `--backup`, a private file it couldn't remove is in the backup, and
  the command names it there.
  A registration under the earlier fixed names whose home can't be read is named,
  with the command that shows which home it runs, and left as it is.

### What the manager relies on

- **The daemon records itself.** Run as the entry with no `rig daemon start`
  around it, the daemon checks the port of every listener it opens (the Tailscale
  and guest activity listeners too) before it opens its database. Once every
  listener is up, it writes `daemon.json`, as `rig daemon start` does for the
  daemon it starts. So `rig status`, `rig daemon stop` and `rig crash-cart` read a
  supervised daemon as they read any other. After a clean stop, it removes that
  record if it still matches its own publication. A stop whose terminal-view
  cleanup fails reports `failed`, not a clean stop, and writes no clean mark. After
  a failed shutdown the record stays, as `rig daemon stop` keeps it, so `rig status`
  still reads it.
- **Seats keep running across a daemon restart.** The daemon's own stop leaves the
  tmux server and its seats running. Under systemd, the daemon starts that tmux
  server in a transient user scope of its own (`systemd-run --user --scope`),
  outside the unit, so the unit's stop, its restart or a crash doesn't end the
  seats. A tmux server a daemon you started by hand already runs stays where it is,
  and the manager's daemon uses it. The unit sets `KillMode=mixed`: a stop sends
  SIGTERM to the daemon alone, as `rig daemon stop` does, and then ends whatever else
  is left in the unit. When the scope can't be made, the daemon log says
  `Seat terminal server not in a systemd user scope` with the reason, the server
  runs inside the unit, and the unit's stop ends the seats; `KillMode=process` would
  keep them, with what systemd calls "not recommended". launchd has no such scope:
  when the job exits it ends the job's process group, which the tmux server shares,
  so the agent sets `AbandonProcessGroup`. End seats with `rig down` when you mean to
  end them.
- **It restarts on a failure, not on exit 69 or a clean stop.** A daemon whose port
  another process holds, on any of its listeners, writes one
  `OPENRIG_LISTEN_FAILED <errno> <host:port> <guidance>` line and exits 69, before it
  opens its database. One whose listener can't bind for another reason writes the
  same line and exits 69 too. That needs a look before another start, so the unit
  sets `Restart=on-failure` with `RestartPreventExitStatus=69`. A clean stop exits 0,
  which `Restart=on-failure` doesn't restart. launchd has no exit-status exception:
  with `KeepAlive` → `SuccessfulExit` false, it starts again a job that exited with
  anything but 0, every `ThrottleInterval` (10 seconds by default). So the agent
  names launchd in its environment (`OPENRIG_DAEMON_SUPERVISOR=launchd`), and under
  it the daemon ends a failed bind with exit 0 instead, after the same line and one
  that gives the `launchctl kickstart` that starts it again. A crash, or any other
  failure, still ends with another status, and launchd starts it again. A stop that
  runs past its 10-second budget exits 1, which both managers would restart; a stop
  through the manager isn't, since the manager doesn't restart what it stopped.
- **The tailnet listener comes when Tailscale does.** With the default bind (loopback
  and the tailnet), a daemon that started before its Tailscale address was there (a
  unit at boot, before Tailscale) listens on loopback and adds the tailnet listener
  once the address appears, checked every 30 seconds. A systemd user unit can't wait
  for the system's network (`network-online.target` is a system unit). A
  `daemon.host` or `OPENRIG_BIND_HOST` set to an address that isn't there yet still
  fails to bind, with exit 69.

### Print the unit or agent for this install

`rig daemon startup --print` prints the systemd user unit (Linux) or launchd agent
(macOS) that `on` writes, without the private file, for a person or an agent who
sets it up by hand. It writes and loads nothing: the file goes to stdout, and where
to save it and how to load it go to stderr, with paths quoted for the shell. The
name is per home (`openrig-daemon-<id>.service`, `dev.openrig.daemon.<id>`, from a
hash of `OPENRIG_HOME`), so two homes get two registrations. It carries only the
daemon's own settings listed above, so no secret. On stderr it names, never by
value, the variables a `rig daemon start` from this shell would also give the daemon
that the file leaves out (what `rig daemon start` passes, after it drops the
terminal and session variables it never passes): proxy, CA and provider settings
first (`*_PROXY`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `ANTHROPIC_*`,
`OPENAI_*`, `CLAUDE_CODE_*`, `AWS_*` and the like), then names that look like
secrets (`…TOKEN`, `…KEY`, `…SECRET`, `…PASSWORD`, `…CREDENTIALS`), then the rest.
Only a fixed set of the terminal's and login's own (`HOME`, `SHELL`, `TERM`, `PWD`,
`SSH_*` and the like) is counted apart, so a name nobody thought of still shows.
Give such a variable to the manager yourself, or use `rig daemon startup on`.

On Linux:

```bash
rig daemon stop    # a daemon you started yourself holds the port
mkdir -p ~/.config/systemd/user
rig daemon startup --print > ~/.config/systemd/user/openrig-daemon-<id>.service
systemctl --user daemon-reload
systemctl --user enable --now openrig-daemon-<id>.service
loginctl enable-linger "$USER"    # start it at boot, and keep it running after you log out
```

The unit is `Type=exec`, and it appends the daemon's output to
`$OPENRIG_HOME/daemon.log`, which `rig daemon logs` reads. That folder must exist:
systemd can't open a file in a missing folder, so the start fails with status 209;
the printed steps make it first when it doesn't exist yet. `Type=exec` reports the
unit started once the daemon process runs, not once it answers; `rig daemon start`
and `on` wait until it answers.

On macOS:

```bash
rig daemon stop
mkdir -p ~/Library/LaunchAgents
rig daemon startup --print > ~/Library/LaunchAgents/dev.openrig.daemon.<id>.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.openrig.daemon.<id>.plist
```

The agent starts when it's loaded and at each login to the Mac's desktop, not at
boot. It sets `RunAtLoad`, `KeepAlive` (`SuccessfulExit` false, `Crashed` true),
`AbandonProcessGroup`, `WorkingDirectory` (your home folder, as a systemd user unit
has) and the log paths. It sets `ProcessType` to `Interactive`: with no
`ProcessType`, launchd throttles the job's CPU and I/O, and the seats are its
children. A unit or agent set up from `--print` is this home's registration as much
as one `on` wrote: starts, stops and restarts go through it once it matches.

### What status says

`rig daemon status` says `Starts at login: yes`, names the unit or agent and its
file, and says whether it matches this install. "Matches" means it runs this
install's daemon: the same `node` and daemon entry (by real path), home, port,
database and bind host. It doesn't check that every other setting is the same.
After a Node upgrade or a move that changes either path, or a change to
`daemon.port`, `daemon.host` or `db.path`, it says `no` and what differs; run
`rig daemon startup on` to update it. It says whether the manager runs the daemon
now, names a daemon started by hand beside it, and says whether this shell's
environment differs from the one `on` recorded. On Linux it says whether linger is
on. A unit enabled only until the machine restarts
(`systemctl --user enable --runtime`) reads no at boot, linger or not. On macOS, an
agent whose own file sets `Disabled` reads no unless `launchctl enable` overrides
it. An `EnvironmentFile=` other than the one `on` writes can't be read, and systemd
gives it precedence, so with one the home, port and database read unknown. A probe
that fails, or whose answer can't be read, reads `unknown`, not `no`. On Linux, when
`systemctl --user` gives no answer at all (no user manager from this shell, as in a
container or a `sudo -u` shell), a unit whose file isn't in your unit folder
(`~/.config/systemd/user`, or `$XDG_CONFIG_HOME/systemd/user`) reads `no`, with the
reason; one whose file is there still reads `unknown`. On macOS, when `launchctl
print` gives no answer and neither LaunchAgents folder holds the agent's file, it
reads `no`, with the reason, since launchd loads an agent at login only from one of
those folders. It also reads
the fixed names earlier versions of this page used, `openrig-daemon.service` and
`local.openrig.daemon`, as this home's when they run this home's daemon, and as
unknown when the home they run can't be read.

For anything that watches the daemon, and for a script that starts it with
`rig daemon start`:

- **Give `rig daemon start` time.** It waits up to
  `daemon.start_readiness_wait_seconds` (default 180) for its child. Allow the
  supervisor's own timeout for that command at least that wait plus 19 seconds.
  When the wait runs out and the child is still alive, the start ends pending: the
  child keeps running and the reservation is kept. Don't start again; check the
  state first.
- **Check liveness with `rig status --json`.** Its exit code doesn't say whether the
  daemon is up (it is 1 only when the rig summary can't be read), so read its
  `daemon` object. `state: "running"` is up, also with `healthy: false`, which means
  busy. `reachable: null` isn't proof that it is down. `stopped` and `stale` mean
  no daemon answers for `daemon.json`, but a start that is still pending can read
  `stale` too, since it doesn't write `daemon.json` until it's ready: a new
  `rig daemon start` then refuses with `Daemon startup is already reserved`, which
  is that start, not a failure to retry. Don't use a short `/healthz` timeout of
  your own as a death check: a busy daemon can take longer to answer.
- **A `--json` command that got no usable answer says which failure it was.** It
  exits 1 and prints `{"ok":false,"error":{"code":…,"outcome":…,"message":…}}` in
  place of its result. When it sent its request and no usable answer came back:
  - `daemon_timeout`: no answer in time, outcome `unknown`;
  - `daemon_unreachable`: the connection was refused, outcome `not_delivered`;
  - `daemon_connection_lost` or `daemon_bad_response`: outcome `unknown`;
  - `daemon_connection_blocked`: this machine blocked the connection, outcome
    `unknown`.

  When the daemon is already known not to answer, the command stops before it
  sends anything. A command run with `--json` (or `-o json`, `--output json`,
  `--format json`) prints the same shape on stdout, with outcome `not_delivered`:
  - `daemon_not_running`: stopped, or its record is stale;
  - `daemon_starting`: a start is in progress and nothing listens yet;
  - `daemon_connection_blocked`: this machine blocked the health check;
  - `daemon_unreachable`: no connection.

  Without `--json`, the command prints that check's message on stderr and exits 1,
  with nothing on stdout. Four commands check the daemon their own way and print
  `Daemon is not running. Start it with: rig daemon start` on stderr, with nothing
  on stdout: `rig compact`, `rig compact-plan` and `rig compaction-packets` (the
  first three even with `--json`) and `rig context compose` (which has no `--json`).
  They also exit 1. A hint that `OPENRIG_HOME` may point at the wrong home
  goes to stderr either way. Branch on `code`, and on the exit status: a missing result is not an empty
  fleet, and a timeout isn't proof the daemon is down.
- **A request that never reached the daemon is sent again.** By default the CLI
  sends a request again when it never reached the daemon (for example, the
  connection was refused while the daemon restarted), and repeats a read whose
  network route to the daemon was unreachable (`EHOSTUNREACH`, `ENETUNREACH`). It
  makes up to 6 attempts, the first included, each after a random wait between
  zero and a limit that starts at 1 second and doubles up to 30 seconds
  (`transport.retry_attempts`, `transport.retry_base_ms` and
  `transport.retry_cap_ms` change those numbers). All of it stays inside the
  call's own time limit: 5 seconds unless the command sets another. A write that
  may have reached the daemon is never sent again. Attempts and waits share that
  one time limit: once it runs out, the call stops instead of starting a new
  retry window. A command that finds no daemon when it starts still stops with
  the check above. A refused connection can therefore take up to the call's
  time limit to end as `daemon_unreachable`. Each retry prints a line on
  stderr such as `[openrig] Daemon request retry: attempt 2/6, waiting 734ms.`,
  and when the attempts or the time run out, a line such as
  `[openrig] Gave up after 3 attempts over 5s; the last error follows.` comes
  before the error. Turn it off with `rig config set transport.retry_enabled false`,
  or with `OPENRIG_TRANSPORT_RETRY_ENABLED=false` in the command's environment.
- **Restart after the process has exited.** After `rig daemon stop` or a SIGTERM,
  wait until the PID is gone and the port refuses connections, not for a fixed
  delay. The shutdown budget is 10 seconds, and `rig daemon stop` waits 12.
- **Don't relaunch on a held port.** A start that finds the port in use stops with
  the `EADDRINUSE` guidance before it spawns a child. A daemon whose listener can't
  bind writes one `OPENRIG_LISTEN_FAILED <errno> <host:port> <guidance>` line and
  exits with status 69, and `rig daemon start` puts that line in its error. Either
  way `rig daemon start` exits non-zero with the port named: have the wrapper stop
  relaunching on that error and find what holds the port first, rather than retrying
  in a loop. `rig daemon start` exits 1 on every failure, so its exit code doesn't
  tell failures apart; only the daemon's own bind failure has a status of its own,
  69, and only a supervisor that runs the daemon process itself sees it (for
  example, `RestartPreventExitStatus=69` in a systemd unit).
- **Don't let the supervisor clear `daemon-start.lock`.** A reservation from an
  earlier boot is archived by the next start, and so is one whose recorded launcher
  and child are both gone in the same pid namespace, unless `rig daemon stop`
  retained it. A start whose child became ready after its wait is finished by the
  next `rig daemon start`, which retires that reservation itself. Any other
  reservation stays; a person reads the start error, which says what to inspect and
  when the reservation can be archived.

## Kernel framing (what `rig setup` does and does not do)

Explicit CLI daemon startup retains its automatic kernel behavior. The TUI
starts the daemon with kernel auto-boot disabled so the user can select seats:

- `rig setup` installs/verifies the runtime; it does not start the daemon or the
  kernel.
- Starting the daemon (`rig daemon start`, or implicitly via `rig up` or `rig context add`) is what
  boots the kernel rig in the background.
- Starting it from bare `rig` prepares no agents automatically. The TUI offers
  kernel setup and individual seat selection after connecting.
- **Kernel readiness is a distinct signal from daemon health.** The daemon's HTTP
  health binds early; the kernel can still be booting or a kernel agent can be
  unhealthy while the daemon is up. `rig status` surfaces kernel readiness
  separately (via `/api/kernel/status`); `rig daemon start --wait-for-kernel`
  polls it.

## The scope <-> workflow bridge

Two related primitives, often confused by new operators:

- **`rig scope`** manages **durable, on-disk artifacts** - missions and slices
  (markdown/YAML files in your workspace). These are the persistent record of
  *what work exists*.
- **`rig workflow`** manages a **runtime instance** - when you
  `rig workflow instantiate <name>`, the daemon creates a workflow instance plus
  an **entry qitem** that routes the first step to an owner. This is the live
  coordination of *who does the next step*.

Scope files retain what the work is; workflow instances and their queue packets
retain who acts next. Creating or editing a mission does not start work. You can
instantiate a named workflow with `rig workflow instantiate <name> --root-objective <text> --created-by <session>` (both options are needed), or explicitly
inspect an authored lifecycle with `rig workflow compile` and create its runtime
with `rig workflow instantiate-lifecycle`. Compilation alone does not start work.
[Workflow specs](workflow-specs.md) describes the spec format and how a run moves.
[OpenRig Software Factory](../../packages/daemon/specs/agents/shared/skills/core/openrig-software-factory/SKILL.md)
shows a small reviewed example and how to retain custody through a genuine wait.

### Check a workflow start after a lost response

If the connection drops after you request a workflow start, the daemon may have
already created the instance and its entry packet. Repeating an ordinary
`rig workflow instantiate` can create another run.

For an ordinary start, choose and save a unique key for each intended run and pass it
with `--operation-key <key>`. If the response is lost, run
`rig workflow operation <key>` on the same daemon: it shows the committed
instance and its entry packet, or says nothing was committed for that key. If you
retry the original command, reuse the same key: the same request returns the run
it already created instead of starting another, and a different request with
that key is refused.

For a start without a key, choose and save a unique tag for each intended run
before calling `instantiate`. For example, add `--tags request:review-20261123-01`
and look for that tag on the same daemon before deciding whether to retry.

```bash
rig workflow list --name review-flow --tag request:review-20261123-01 --json
rig queue list --all --all-rigs --tag instance:INSTANCE_ID --json
```

Use the `instanceId` from the matching run in the second command to list its
queue packets. The first packet is tagged `entry`, or `gate` if the run starts
with a gate. Its queue and pickup state tell you what happened after creation.
A tag helps you find the request's effects. It can match multiple runs if reused, and an
empty result can still mean a request is in flight, so recheck before retrying.

For `rig workflow instantiate-lifecycle`, keep the original `--operation-key`.
Run `rig workflow operation <key>` on the same daemon to look up the committed
instance and entry packet. If you retry the original command, reuse that key.

## Have your agent configure permissions

For a new team with no explicit permission choice, your agent keeps the
[team default](rig-spec.md#team-launch-defaults), unless you already made an
explicit choice for these harnesses and this scope. New Claude teams use native Auto
without a choose-first question; ask for Manual if you prefer it. It offers additional
remembered allowances only if you want them:

> Remember these selected OpenRig commands in your native settings for this
> project? This is separate from the team launch default; stricter rules and
> any existing lifecycle asks remain. **Yes / No — keep the team default**

A remembered allowance can cover the whole `rig` family, but on older Claude teams
retaining the allowance-based default, lifecycle commands such as `rig up` and `rig down` still ask. It is not
global YOLO or permission to invent work. The scope is your personal settings
for this project unless you explicitly choose user-wide sessions, which can
affect your other projects.

On an actual **Yes**, the agent backs up the relevant files, adds the existing
native rules without duplicates, and preserves stricter rules and unrelated
settings. It checks bare and actual absolute-path invocations, rule loading and
repeated harmless reads in the target conversation. No or no answer leaves
settings alone and keeps the team default. Unsupported scope or a
managed restriction is reported; it is not permission to grant broader access.

The agent remembers an explicit choice, scope and exact additions in existing
onboarding context, so setup does not ask again. You do not need to approve each
routine edit separately. To undo, say **“Undo the OpenRig command allowances
added by this setup; keep my other rules.”** The agent removes only its recorded
additions, preserves earlier rules and later edits, and verifies reloading.
Other pre-existing allowances may still permit commands after this undo.

Use the maintained **Applying a permission policy** procedure:

```sh
rig context get skills/applying-a-permission-policy/SKILL.md
```

In a source checkout, read [its source](../../packages/daemon/assets/plugins/openrig-core/skills/applying-a-permission-policy/SKILL.md).
In an npm installation, the same file is under
`@openrig/cli/daemon/assets/plugins/openrig-core/skills/applying-a-permission-policy/SKILL.md`
below the matching `npm root -g` or local `npm root`. Use the version supplying
your `rig` executable. It covers Codex/Claude command rules, actual config roots,
preserving restrictions and verifying the target conversation. A missing guide or
unsupported native version is a reported gap, not permission to silently bypass.

The broader launch-mode recipes below are optional. Command-family rules do not
require changing the starter's sandbox or everyone else's defaults.

## Opt-in permissive operation

Permissive operation lets agents act with your account's filesystem and network
access with fewer permission stops. They can damage files or send data without
another confirmation. Use it only for work and an environment you deliberately
trust; it does not supply missing credentials or override organization policy.

Make changes in a **user-owned spec before its first launch**. To customize the
starter, run `rig specs show starter --kind rig` and find its `Path`, ending
in `specs/rigs/launch/starter/rig.yaml`. Copy that whole `specs` directory to
`./openrig-specs` in your repository, keeping its layout: copying only `rig.yaml`
breaks its relative agent and culture references. Leave the installed copy alone.
The examples below use `./openrig-specs/rigs/launch/starter/rig.yaml`. If you
already have a running `starter`, follow the existing-session advice below
before changing it; this is not a live permission switch.

### Codex: select sandbox and approvals together

For Codex versions supporting named `.config.toml` profiles, create
`~/.codex/starter-permissive.config.toml` (under `CODEX_HOME` instead if you
set it for the daemon's launch environment):

```toml
sandbox_mode = "danger-full-access"
approval_policy = "never"
```

In the copied rig, add this field to **each Codex member** that should use it (in
starter, that's `dev.review`); keep the member's existing `profile: default`:

```yaml
codex_config_profile: starter-permissive
```

Leave `permission_policy` absent or set it to `none`, with no member-level YOLO
override. OpenRig then passes `-p starter-permissive` instead of its default
`-s workspace-write`, so the native profile supplies both settings. Higher-priority
native project configuration or managed requirements can still change/refuse the
result. Inspect native `/status` before assigning work.

```sh
rig policy current --spec ./openrig-specs/rigs/launch/starter/rig.yaml
rig up ./openrig-specs/rigs/launch/starter/rig.yaml --cwd . --plan
rig up ./openrig-specs/rigs/launch/starter/rig.yaml --cwd .
```

OpenRig's `permission_policy: builtin:yolo` setting selects
`-s danger-full-access -a never` on fresh, resume and fork launches, replacing
the named-profile argument. That drops the whole profile, not only its sandbox
and approval settings. To keep a named profile with full access, put full access
in the profile itself and leave `permission_policy` absent, as in the recipe
above. To keep it with a workspace-write or read-only posture that OpenRig
records, use the member's `codex_permissions` (see
[per-member Codex permissions](rig-spec.md#per-member-codex-permissions)):
OpenRig passes `-p` and adds that envelope's flags, and for that seat the
envelope replaces a policy posture such as `builtin:yolo`. Full access isn't an
envelope. The legacy
environment-only `OPENRIG_YOLO=1` path remains sandbox-only when no resolved
policy is present. A standalone `codex --yolo` command is not an OpenRig setting.
At full access, Codex can show its full-access and GPT-5.1 migration notices at
first launch. When OpenRig itself selects full bypass for the seat (`builtin:yolo`,
a `full_bypass` flag policy, or an explicit seat `full_bypass`), `rig up <spec> --non-interruptive` hides them
with per-launch `-c` overrides (see [non-interruptive mode](non-interruptive-mode.md)).
Full access chosen inside a native Codex profile, with `permission_policy` absent or
`none`, doesn't qualify.

To return to a restricted next launch, change the selected profile to:

```toml
sandbox_mode = "workspace-write"
approval_policy = "on-request"

[sandbox_workspace_write]
network_access = false
```

### Per-seat permission mode

Permission mode is the native execution choice; work posture is project guidance.
For an existing managed seat, select future-launch permissions explicitly:

```sh
rig seat set-permissions dev-build@starter --mode full_bypass --reason "Operator selected broader access"
rig seat status dev-build@starter --json
```

This records the actor, reason and old/new choice on that seat. It does not
relaunch it, alter native history, change sibling seats, or edit permission
rules/hooks. A later lifecycle action remains a separate decision. The explicit
seat choice overrides the inherited member/rig policy; `--mode inherit` clears
it without changing that inherited policy. `floor` selects the existing normal
launch path (including a Codex named profile when configured); it does not
rewrite a native profile or force its approval settings. An explicit `floor`
also replaces any team or kernel launch default with the plain floor flags;
`inherit` clears the saved choice and returns to the current member/rig policy,
or the earlier allowance-based team default when no policy is set. It does not
re-create the native Auto choice recorded when a new Claude team was created;
use `--mode auto` to choose Auto explicitly.

Codex and Claude accept `floor` and `full_bypass`. Additional Claude native modes,
including `auto`, require support advertised by the managed executable's help.
OpenRig resolves the first executable on its managed launch PATH at the seat's
absolute working directory, then uses that exact path for discovery and launch.
It does not use interactive shell aliases or a shell's modified PATH. Relative
PATH entries and a relative `CLAUDE_CONFIG_DIR` resolve from the seat directory.

That lookup decides a Claude seat's first launch: with a mode selected, OpenRig's
managed launch PATH; otherwise the `claude` the pane's shell finds, a wrapper or
shim first on that shell's PATH included. Each launch records the `claude` it
started through, as found (`~/.local/bin/claude`, for example, never the versioned
file it points to), and every later launch that names no executable reuses it: a
move back, a mode change, `rig seat launch --fresh`, `rig up --existing` and a
restart in place. So a seat keeps its Claude installation and wrapper, and picks up
that installation's updates. To change which Claude a seat runs, change what that
launcher runs; when the recorded launcher is gone, the next launch looks `claude`
up again and records what it finds. A `claude` that is a shell alias or function
runs only in that shell: a later launch without a mode looks it up there again,
while a launch with a mode, or a restart in place, runs the file instead and says
so.

In `plan` mode Claude Code answers with Sonnet when the seat's model is the alias
`haiku` (a full Haiku model id, set with `rig seat set-model`, keeps Haiku), and the
launch result and `rig seat status` say so for that pairing.

For these explicit native modes, fresh, resume, fork and legacy restore use the
same managed environment: PATH, HOME, `CLAUDE_CONFIG_DIR` (default HOME/.claude)
and the configured classic-renderer setting. Other shell customizations are
excluded. The existing managed identity and allowlisted provider-auth channel
is retained by variable name; credentials are not copied into launch commands
or capability evidence. Help runs without that credential channel. Existing
login files remain under the managed home. Configure the daemon's managed
launch environment deliberately before selecting a mode; this is not a probe
of an arbitrary interactive shell.

Each selection and each later launch checks support again, without a cache.
A changed node/occupant, binding, cwd, executable or capability environment
refuses at the next check: after help, before selection/audit mutation, and
immediately before paste and Enter. A failure after a valid paste is partial
input, not a successful launch or a claim that earlier input was rolled back.
An existing explicit selection is retained on refusal; no fallback is chosen.
Ordinary and inherited launch paths are unchanged. The status response
distinguishes desired settings, generation-bound
launch arguments and an unverified native effect. Inspect the native session
after an authorized launch before claiming its actual permission behavior.

The rig-level verbs are `rig policy permissions list`, `show`, `current` and
`apply`. Existing `rig policy list/show/current/apply` remain compatibility
aliases with the same JSON and exit behavior. Pi resource trust and the per-seat
typing guard are separate controls. To retain automatic messages while you have
an unfinished terminal input, opt that seat into [draft-aware delivery](seat-delivery.md).
The same typing guard offers `hold` for a manual terminal (`--enabled true`)
and `off` for ordinary automatic sends (`--enabled false`).

### Claude Code: a different launch flag

In a newly created `starter`, `dev-build` runs Claude Code in native Auto
(`--permission-mode auto`) unless you select a policy, native rules or another
seat mode. Auto can still prompt; user, project and managed settings apply.

Existing Claude seats with no permission policy (or with `standard` or `open`)
and no per-seat choice keep `--permission-mode acceptEdits`: edits can proceed,
while other actions follow native rules and prompts. They also keep the
per-launch team default (`--settings` allowing ordinary
`rig` commands, project reads and common tests, with a session hook asking for
lifecycle commands while allowing literal help forms such as `rig down --help`);
personal and project rules still apply. Nothing is written to your settings files. To explicitly select the bypass launch flag for that rig:

```sh
rig policy apply yolo --spec ./my-claude-rig/rig.yaml
rig policy current --spec ./my-claude-rig/rig.yaml
```

This records `permission_policy: builtin:yolo`; the next managed launch passes
`--dangerously-skip-permissions`. Member-level policies take precedence.

On a machine where nobody has accepted it yet, Claude Code then shows its
bypass-permissions warning in each new seat, and OpenRig reports the seat as
needing attention without sending its startup context. Either accept the warning
once beforehand (run `claude --dangerously-skip-permissions` in your repository,
accept, then `/exit`; Claude Code remembers it), or accept it in the seat and run
`rig seat continue <seat>`. Or launch with `rig up <spec> --non-interruptive`,
which accepts it with a launch flag and writes nothing to your settings; see
[non-interruptive mode](non-interruptive-mode.md).

`rig policy apply auto --spec ./my-claude-rig/rig.yaml` (also `rig setup --policy
auto --spec ./my-claude-rig/rig.yaml`) records `builtin:auto` instead: Claude seats launch with
`--permission-mode auto`, and Codex and Pi seats, which have no auto mode, launch
at the floor. To return future launches to the team default, remove
`permission_policy` from the spec along with any member-level bypass override.
`rig policy apply none --spec ./my-claude-rig/rig.yaml` instead records plain
`acceptEdits` without the team allowances. Native rules
and managed restrictions still matter; this flag is not a promise about sandbox
or account access. See [Claude permissions](https://code.claude.com/docs/en/permissions).

**Already running:** changing a file or running `rig policy apply` does not revoke
a live agent's permissions, and a spec edit does not rewrite a stored rig's policy
on restore: restore and resume read each seat's stored policy. To change that
for an existing seat, run `rig policy apply <name> --seat <seat> --reason <text>`,
adding `--operator <address>` outside a managed seat. Restore, resume and launches
that read the seat's stored state then use it, unless an explicit native selection
(`rig seat set-permissions`) takes precedence; the running process and the spec
file are unchanged. `rig up <rig name>` uses it, while launching from a spec that
declares a policy replaces it with the spec's policy, which later restores then
use. `--seat none` is an explicit floor for that seat, not "no policy", and it does
not inherit the rig's policy. After `--seat`, a `rig launch --retry-startup-from`
file has to carry the new policy. Pause
work and use the native permission controls for that conversation (current
Codex and Claude CLIs expose `/permissions`); inspect the effective mode again.
Keep the launch spec/profile consistent for subsequent launches. If the native
version cannot apply the change in place, preserve the work and use the supported
same-seat stop/resume path after checking its retained policy; do not erase the
rig or start a duplicate to reset permissions. A resume can reapply the stored
launch mode, so verify the native mode again before continuing work.

## Optional Mac local-user check

On a Mac shared by multiple OS accounts, `transport.local_user_guard` can reduce
accidental CLI routing to another account's local daemon. It is **off by default**.
Enable it with `rig config set transport.local_user_guard true`, or set
`OPENRIG_TRANSPORT_LOCAL_USER_GUARD=true` in the CLI's environment. Set it to
`false` to turn it off; no daemon restart is needed for the CLI check.

When enabled, automatic local CLI data requests compare the daemon's reported
`/healthz` PID and effective UID (`euid`) with two `ps` UID/start observations and
a second health response, with at most one second of observation per check.
Only stable agreement on a foreign effective UID stops the request. This does
not require visibility into another user's socket descriptors. It does not
stop the daemon, choose another port or retry. Diagnostic health/status checks
remain available. Older daemons without `euid` remain unknown and are permitted.
`sudo rig …` uses the caller's **effective** UID, so an enabled check against a
user-owned daemon refuses when its reported/observed UID differs from root.

Explicit `OPENRIG_URL`/`RIGGED_URL` targets and registered remote hosts retain
their selected routing, including tunnels. An internally resolved local URL is
still checked. Default UI and TUI openings are checked before launch; this does
not police later browser or TUI connections.

Missing, disagreeing, restricted or timed-out evidence **continues today's
behavior**. This is a partial accidental-routing check, not authenticated user
isolation: it trusts the daemon's PID/UID report and corroborates that process;
it does not establish the socket's owner. Identity can change between observation
and connection, and equal UIDs do not distinguish separate instances belonging
to one account. The check
does not add authentication to the daemon or protect direct HTTP clients.

## Optional database-conflict stop

By default, daemon startup warns and continues when another live daemon is confirmed
using the selected database. To stop before opening that database instead, run
`rig config set daemon.db_conflict stop` (set it to `warn` for the default).
The check requires an open-file holder, a matching `daemon.json`, and a listener
reporting the same PID; missing or inconclusive evidence does not stop startup.
When the check can't run (`lsof` is missing, fails or times out, or a recorded daemon's
listener doesn't answer), startup warns that ownership is unknown rather than reporting
no conflict, in either setting.
Selecting a database outside `OPENRIG_HOME` alone only warns; a confirmed live-daemon
conflict there still stops when `daemon.db_conflict` is `stop`.

To proceed deliberately for one start, use
`rig daemon start --allow-db-conflict` with the original start options.
The flag sets the override on that child only and does not change the setting.
The underlying `OPENRIG_ALLOW_DB_CONFLICT=1` environment override is also supported:
exporting it applies to every later start from that shell, even after changing
`OPENRIG_HOME`. An inherited copy can also bypass the stop in a later seat or test
home. An inherited `OPENRIG_DAEMON_DB_CONFLICT` overrides that home's file setting;
inspect or unset inherited overrides when changing homes.
Separate instances should use separate databases; the check is a startup observation,
not a lock against later concurrent starts. Changing the setting applies on the next
daemon start.

A second `OPENRIG_HOME` on the same user account isn't an isolated test environment.
Unless its `HOME` and `CODEX_HOME` also point inside it, its daemon still refreshes
OpenRig's own skills in that account's `~/.claude/skills` and `~/.agents/skills`. With
Codex hooks enabled, its managed setup can also update `~/.codex/config.toml` and, when
present, `~/.codex/hooks.json` with OpenRig's activity hooks. That setup runs at daemon
start and at later Codex launches, so a Codex home that several daemons use follows
whichever set it up most recently. The startup "home isolation advisory" names which of
these apply. For a test that needs its own OpenRig, use another machine, such as a VM
or VPS.

Two homes on one machine also need two daemon ports. A home with no daemon record
(no `daemon.json`, and no `OPENRIG_URL`) checks whose daemon answers at its
`daemon.port`, comparing the host id that daemon reports with the one in this home's
database. Its commands use whatever daemon answers there. When it's another home's, the
first command that checks the daemon, as most do, warns whose it is (naming the home
beside this one whose own database holds that daemon's id, when exactly one does and every
other home beside it can be checked) and how
to go on: set `OPENRIG_HOME` to that home to work in it, or give this home its own port
with `rig config set daemon.port <port>` and run `rig daemon start`. `rig daemon status`
and `rig status` say the same, and `rig status --json` reports `state: "unverified"`
with the other home under `daemon.otherHome`. When whose daemon it is can't be told (it
reports no host id, or this home has no database yet), the first command that checks the
daemon warns that OpenRig couldn't tell.

## Daemon start wait

`rig daemon start` waits up to 180 seconds for the child it started to answer on its
listeners. `rig config set daemon.start_readiness_wait_seconds <seconds>` (an integer from
1 up to 2147464, the longest a Node timer can hold for the TUI's call) or
`OPENRIG_DAEMON_START_READINESS_WAIT_SECONDS` sets that wait for later starts:
`rig daemon start`, `rig start`, the auto-start of `rig up` and `rig context add`, and the
TUI's start, which allows its own call that wait plus the probe, cleanup and a margin
(when it can't read the setting, it allows the longest accepted wait).
A running daemon isn't affected.
When the wait runs out and the child is still alive, the start ends pending as before:
the child is left running and the start reservation is kept, so inspect before retrying.
Once that child is ready, run `rig daemon start` again: it finishes the pending start
instead of starting another daemon. It checks that the reservation still names the child
(the same boot and pid namespace, the start gone, the same process) and that the child
passes the usual startup readiness, publishes `daemon.json` for it (or keeps a
`daemon.json` that already describes it in full), and retires that start's reservation as
`daemon-start.lock.finished-<inode>`. A `daemon.json` left by an earlier daemon that is no
longer running (after a crash, for example) is replaced, as an ordinary start replaces it.
The child keeps the settings it was launched with: this `rig daemon start` doesn't
reconfigure its port, host or database.
Readiness alone isn't always enough. A reservation written by an OpenRig before this
change doesn't record the child's database, so the finish publishes only the database a
`daemon.json` already names, or this start's own (`--db` or the configured path), and only
while the child has that file open. On an OS that gives no boot ID (Windows), the
reservation can't be matched to this boot, so the finish doesn't apply there.
Its output reports the publication, the reservation and the readiness on separate lines.
When publication succeeds but the reservation can't be archived, the output says
`Reservation: kept` and why, the start doesn't fail, and the next `rig daemon start`
retires it. When any check fails, it changes nothing and the start error says why.
A wait shorter than the host needs only makes the start end pending sooner; it doesn't
stop the child.
Set the wait to what the host and its supervisor expect. A longer wait doesn't make a slow
start faster.

## Custom settings and precedence

- **OpenRig:** member `permission_policy` overrides rig `permission_policy`.
  Normal managed launches bind the default mode explicitly when neither is set;
  exporting `OPENRIG_YOLO=1` in a client shell is not a reliable per-team recipe.
  A custom policy file is relative to the declaring rig spec, with no absolute
  path or `..`. `surface: flag` selects a launch mode. Config-surface policies
  (`locked`, `standard`, `open`, or custom) describe intent: recording one does
  not translate and enforce its rules. Apply and inspect the actual native
  settings separately. See [RigSpec policy references](rig-spec.md#attaching-a-permission-policy).
- **Codex:** personal settings live in `~/.codex/config.toml` or `CODEX_HOME`;
  trusted project settings live in `.codex/config.toml`. Current precedence is
  CLI overrides, trusted project settings, selected profile, user settings,
  cloud defaults when supplied, `/etc/codex/config.toml` on Unix, then built-in
  defaults, subject to managed requirements. OpenRig's explicit sandbox flag
  wins over a file's `sandbox_mode`; use `codex_config_profile` for a custom
  sandbox instead. For workspace edits with network access while retaining
  approvals, use a named profile with `sandbox_mode = "workspace-write"`,
  `approval_policy = "on-request"` and `[sandbox_workspace_write]`
  `network_access = true`. That grants network access generally, not just to
  the local daemon. See [Codex configuration](https://learn.chatgpt.com/docs/config-file/config-basic)
  and [sandbox/approval controls](https://learn.chatgpt.com/docs/agent-approvals-security).
- **Claude Code:** use `~/.claude/settings.json`, shared project
  `.claude/settings.json`, or personal project `.claude/settings.local.json`.
  Managed settings precede launch flags, then project-local, project-shared and
  user settings. Permission-rule lists combine; a higher-level allow is not a
  way to defeat a deny. OpenRig's `acceptEdits` launch flag overrides a file's
  `permissions.defaultMode`; selected runtime resources may also merge into
  project-local settings. See [Claude settings and precedence](https://code.claude.com/docs/en/settings)
  and [OpenRig's runtime config disclosure](agent-startup-guide.md#runtime-config-disclosure).

These recipes do not establish every provider/version/config combination.
Check the installed version and effective settings. Newer permission-profile or
automatic review features are provider choices, not implicit OpenRig capabilities.
Selecting rules or a broader mode does not change the shipped defaults.
