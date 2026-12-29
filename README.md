# OpenRig

[![npm version](https://img.shields.io/npm/v/@openrig/cli)](https://www.npmjs.com/package/@openrig/cli) [![npm downloads](https://img.shields.io/npm/dw/@openrig/cli)](https://www.npmjs.com/package/@openrig/cli) [![License: Apache 2.0](https://img.shields.io/github/license/mvschwarz/openrig)](LICENSE) [![GitHub stars](https://img.shields.io/github/stars/mvschwarz/openrig?style=social)](https://github.com/mvschwarz/openrig/stargazers)

A harness wraps a model. A rig wraps your harnesses. Define your agent team in YAML, boot it with one command. Claude Code and Codex in the same rig, managed as one system.

OpenRig is open-source software for building and running your own team of agents. It turns AI coding agents from a pile of terminal sessions into a persistent, organized team. Talk to a lead agent about the outcome you want; it can coordinate specialists across teams and bring you results and decisions that need your attention. Start with a repository and one useful change, and your team keeps its work and context from one day to the next.

It's the open-source system behind my AI civilization experiments.

**Guide:** [Getting started](docs/reference/quickstart.md) · **Stuck?** [Help](docs/reference/help.md) · **Questions:** [Q&A](https://github.com/mvschwarz/openrig/discussions/92) · **Updates and demos:** [@_feralmachine on X](https://x.com/_feralmachine)

## See it running

When OpenRig starts, it serves **Studio**, a web page on your own computer. That's where you see your agents and drop down to any of them, answer what they need from you in **Needs you**, and read **the Press**, your team's posts and front page about its work.

`rig daemon start` prints Studio's address (`http://127.0.0.1:<port>`), and `rig ui open` opens it in your browser. The terminal dashboard (`rig tui`) is still there too.

### What you do in Studio

Studio comes with OpenRig and is on by default. It needs no separate install or account.

**Home** is where the Press and anything waiting on you appear. **The Press** holds your team's posts, a journal for each workstream and a morning front page. Each post and front page is written by one of your agents, on its Claude or Codex account.

![Studio's home page, showing the Press front page](assets/ui/screenshots/studio-home.png)
*Studio's home, with the team's front page from the Press.*

**Needs you** holds your team's questions and any permission prompt an agent is waiting at. A prompt shows as a card that shows you how to answer. Codex prompts link to the agent's terminal.

![Studio's Needs you page, showing one question from the team](assets/ui/screenshots/studio-needs-you.png)
*Needs you, with a question from the team waiting for your answer.*

**Work** shows each mission: your intent, the plan, what was delivered and who is on it. When you give OpenRig a goal for ongoing work, its agents record it as a mission.

![Studio's Work page, showing one mission](assets/ui/screenshots/studio-work.png)
*Work, showing a mission.*

**Each agent has its own page**, with its terminal.

![An agent's page in Studio, showing its terminal](assets/ui/screenshots/studio-agent.png)
*An agent's page, with its terminal.*

**Files, Writing and Terminal** are the apps Studio comes with. Files opens your teams' folders. When work is done, the team's lead gives you the result as a link that opens in Studio; from the viewer, choose Open in Files to see it in Files. Writing is for documents you write and keep in Studio, with their version history. Terminal's Shell tab is a shell on your computer (it needs `ttyd`).

![Studio's Files app, showing a file from the team's folder](assets/ui/screenshots/studio-files.png)
*Files, showing a file from the team's folder.*

**Sign-ins** is where you sign this computer's agents in to Claude, Codex, GitHub, Vercel and Tailscale, and connect 1Password. Signing in to Claude and Codex needs Python 3, and GitHub's sign-in needs `gh`.

Studio listens only on your computer and has no sign-in. To use it from another machine, forward its port over SSH or put Tailscale Serve in front of it; [Local Studio](docs/reference/studio-local-install.md) says who can use it then. To turn the web UI off, run `rig config set ui.enabled false` and restart the daemon.

To have OpenRig start by itself when you log in or your computer starts, run the daemon under systemd or launchd: [Run the daemon under a supervisor](docs/reference/getting-started.md#run-the-daemon-under-a-supervisor) has a unit file and a plist to install.

### The terminal dashboard

![The OpenRig TUI: the build rig as a graph, then as a table of seats with runtime, model, context and state, then one seat in detail (real recording, 10 seconds)](assets/readme/openrig-agents-working.gif)

New here? The [quickstart](docs/reference/quickstart.md) takes you from install to a team at work.

Not setting this up today? Get the next walkthrough and occasional OpenRig updates → https://openrig.dev/follow

## Install and first run

**In three commands:** install OpenRig, set it up, and start a team in your project folder.

```sh
npm install -g @openrig/cli
rig setup
rig up starter
```

`rig up starter` starts the team in the folder you run it from; add `--cwd <folder>` to start it in another. If a `starter` team already exists, including a stopped team, `rig up starter` reports an ambiguous name. An archived `starter` team is refused as archived. This walkthrough covers starting your first team.

`rig setup` checks that Claude Code and Codex are installed and signed in, and says what to fix (for Codex, `codex login`); run it again after a fix. Its output also has steps for an installing agent, which you can skip. `starter` is a builder and a reviewer, and as shipped it uses both Claude Code and Codex; with only one of them, run `rig daemon start` and ask the Operator, OpenRig's own agent, to adapt the team. Then open Studio with `rig ui open`. The first time the Codex reviewer runs a `rig` command, Codex may ask you to approve it in that agent's terminal; if it does, Studio shows the agent under Needs a look until you answer. The [quickstart](docs/reference/quickstart.md) walks through each step, and the sections below cover letting your coding agent set it up for you.

**Let your coding agent set it up.** First check `node --version`. The command below needs Node.js 22 (22.14.0 or
newer) or 24 and the `npx` that comes with it. Then, in your project folder, add OpenRig's `rigs` skill to the agent
you use:

```sh
# Claude Code
npx skills add https://github.com/mvschwarz/openrig/tree/v0.8.6/skills/rigs --skill rigs --agent claude-code
# Codex
npx skills add https://github.com/mvschwarz/openrig/tree/v0.8.6/skills/rigs --skill rigs --agent codex
# OMP (Oh My Pi): the pi target installs to .agents/skills, which OMP reads
npx skills add https://github.com/mvschwarz/openrig/tree/v0.8.6/skills/rigs --skill rigs --agent pi
```

**OMP:** this pin installs the shared skill only. The `v0.8.6` skill includes OMP attachment guidance (`rig attach --self … --runtime omp`),
but complete setup from OMP has not been verified. OMP isn't a kernel provider; Claude Code or Codex must still be
signed in.

skills.sh may show **Snyk FAIL / HIGH with four issues**, followed by **Proceed with installation** with **No** selected. Pressing Enter on No cancels the installation. Read the [Snyk review](https://skills.sh/mvschwarz/openrig/rigs/security/snyk) and [what OpenRig changes on your machine](#what-openrig-changes-on-your-machine), including its default permissions. If you want to continue after reviewing them, use the arrow keys to select **Yes**, then press Enter. The choice is yours. A rating or an install count on skills.sh isn't a trust check, good or bad. Check that the source is `github.com/mvschwarz/openrig` at the release tag in the command above.

Then type `/rigs` in Claude Code, `$rigs` in Codex, or `/skill:rigs` in OMP (after `/reload-plugins` if OMP was already
open), and say what you want built. The skill has your agent tell you what it will run and change before it does,
install OpenRig, open the OpenRig view and pass your goal to OpenRig's Operator. If Claude Code was already running
when you added the skill, type `/reload-skills` first, or start
a new session: a session doesn't see a skills folder created after it started.

**Agents: if you ran that command yourself, in the session that's running now,** your skill tool may not list the
skill yet, and `/reload-skills` is the person's to type. Read the `SKILL.md` the command just wrote (it prints the
folder, such as `~/project/.claude/skills/rigs`) with your file-read tool now, and follow it from there. It carries the
install, the OpenRig view and the handoff to the Operator, so adding it isn't the last setup step: it's the first.

**Or install OpenRig directly, without installing the skill first.** Follow [Before you start](docs/reference/getting-started.md#before-you-start) first, including the Node.js instructions for a Mac where you aren't an administrator. In a terminal:

```sh
curl -fsSL https://raw.githubusercontent.com/mvschwarz/openrig/v0.8.6/scripts/install.sh | sh -s -- --dry-run
curl -fsSL https://raw.githubusercontent.com/mvschwarz/openrig/v0.8.6/scripts/install.sh | sh
```

The first line shows the plan and changes nothing. The second installs the latest published OpenRig and runs setup. It checks both Claude Code and Codex; to set up only one provider, use [the step-by-step route](#install-it-yourself).

If setup reports that it isn't complete, follow the fixes for the provider you intend to use. For Claude Code only, run `rig setup --providers claude`; for Codex only, use `rig setup --providers codex`. The other provider is skipped, so you don't need its sign-in. You don't need to reinstall the CLI. Keep following any PATH, port or selected-provider fixes; the question about adding a line that helps your agent find OpenRig instructions is optional, not a failed check.

If `npm install -g` reports `EACCES`, check the failed path in npm's error. Only if it is inside npm's global prefix (shown by `npm prefix -g`), follow [Before you start](docs/reference/getting-started.md#before-you-start) to install Node/npm for your own account, using nvm where described, then retry. For a cache path or another location, follow npm's error for that path; changing Node/npm may not fix it.

**Before starting:** OpenRig also starts the Operator and other kernel agents. Their default permissions allow work without asking at every step and can reach beyond your project. Review [the defaults and settings that change them](#what-openrig-changes-on-your-machine).

```sh
rig daemon start
rig terminal open saved:kernel --window
```

On a desktop, the last command requests a terminal window or tab with the OpenRig view and the Operator. If it cannot open one, follow the printed next step. Over SSH, no desktop window opens; use the connection and attachment command it prints. Tell the Operator what you want to build.

Starting OpenRig also adds the `rigs` skill for Claude Code and Codex. In a new session, type `/rigs` in Claude Code or `$rigs` in Codex, or ask your agent for OpenRig.

You need Node.js 22 (22.14.0 or newer) or 24, tmux, macOS or Linux (WSL2 on Windows), and Claude Code or Codex
signed in. Use Node.js 22 on Apple silicon. One provider is enough to start.

Already have OpenRig? Use the tag that matches `rig --version`, or upgrade first.

If `rig seat set-runtime --help` lists `omp-tui`, you can tell the agent “Use Oh My Pi’s terminal UI for the reviewer.”
That selects `runtime: omp-tui` for the reviewer. Other OMP seats use the RPC runner (`runtime: omp`) by default.
`omp-tui` arrived in 0.7.28 and hasn't been tested with OMP itself yet, so try it on a test rig first.

Prefer to type the commands yourself? [Install it yourself ↓](#install-it-yourself)

Setting up Node.js on Linux, on a Mac where you aren't an administrator, or on Windows (WSL2)? See [Before you start](docs/reference/getting-started.md#before-you-start).

> **What OpenRig changes on your machine**
> - **Install:** `@openrig/cli` goes in globally with npm.
> - **Setup:** `rig setup` adds an OpenRig block to `~/.tmux.conf`. It can install tmux (with Homebrew on macOS), and
>   Herdr unless you pass `--no-herdr`. Plain `rig setup`, which is what the one-command install runs, checks both
>   Claude Code and Codex and may install a missing one; `rig setup --providers claude` (or `codex`) limits it to
>   yours.
> - **Starting OpenRig, for the coding agent you use** (paths are the usual defaults):
>   - Codex: hooks and trust in OpenRig's own Codex home for its seats, `~/.openrig/codex-home`, which uses your
>     sign-in through a link to `~/.codex/auth.json`. Your `~/.codex/config.toml` gets them only when the seats share
>     that home (setup says when and why).
>   - Claude Code: workspace trust in `~/.claude.json`, plus activity hooks and context collection
>     in the managed session's launch settings when selected. Your own status line takes precedence.
>   - Discovery skills go in `~/.claude/skills` and `~/.agents/skills`.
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

### Install it yourself

This runs OpenRig's install script from the `v0.8.6` release. It checks Node.js and npm, installs the latest published `@openrig/cli` with `npm install -g`, runs the Node.js and SQLite check, then runs `rig setup --dry-run` and `rig setup`. The first line prints that plan and changes nothing:

```bash
curl -fsSL https://raw.githubusercontent.com/mvschwarz/openrig/v0.8.6/scripts/install.sh | sh -s -- --dry-run
curl -fsSL https://raw.githubusercontent.com/mvschwarz/openrig/v0.8.6/scripts/install.sh | sh
```

If the last step isn't ready, the installer reports `INSTALLED, SETUP NOT COMPLETE` and points to the details from `rig setup` above. Follow that output and any reported Fix, then rerun `rig setup`; the CLI does not need reinstalling. If the only remaining failures are provider sign-ins, sign in to each selected provider as below and continue.

**Or step by step:**

```bash
npm install -g @openrig/cli
rig setup --dry-run
```

To install with Bun instead, run `bun add -g @openrig/cli`. OpenRig still runs on Node.js, so install a [supported Node.js version](#requirements) as well. Bun may block this package's postinstall script, in which case the Node.js and SQLite check described under [what OpenRig changes on your machine](#what-openrig-changes-on-your-machine) does not run at install time.

npm 11 and later can skip that postinstall script and print `npm warn install-scripts` lines naming `@openrig/cli`, which also say how to allow it. When it's skipped, none of its three checks runs at install time: that your Node.js version is one OpenRig supports (Node.js 22, 22.14.0 or newer, or 24), that the native SQLite module loads, and that it can open a database. To run them yourself after installing, use `node "$(npm root -g)/@openrig/cli/scripts/check-abi.mjs"`. It prints nothing when all three pass, and otherwise says what failed and how to fix it. `rig doctor` checks the Node.js version only.

Choose the working account you already have: **Claude Code, Codex, or both**. Reuse an explicit choice; no second subscription is required. `rig setup --dry-run` previews the broader setup; applying `rig setup` checks both harnesses and installs a missing one, plus Herdr unless declined with `--no-herdr`. Pass the choice with `--providers claude` or `--providers codex` so the other reads not selected instead of failed. The one-command install above doesn't know the choice, so it installs and checks both; for one provider, go step by step and run `rig setup --providers <choice>`. On macOS, the installing agent offers Ghostty once. Setup leaves an existing cmux installation alone. It is optional for the [selected-provider path](docs/reference/getting-started.md#choose-your-providers).

A team seat with no permission policy, per-seat choice or (for Codex) named profile launches with OpenRig's [team default](docs/reference/rig-spec.md#team-launch-defaults): Claude runs ordinary `rig` commands, project reads and common tests without prompting, while lifecycle commands such as `rig up` and `rig down` still ask; Codex also gets the OpenRig workspace and its pod's state directory as writable directories. Before launching, your agent recommends keeping that default, and offers to remember selected OpenRig commands in your native settings only if you want that, at personal project scope unless you explicitly choose user-wide sessions. It is not global YOLO or permission to invent work. On Yes, the agent [adds and verifies native rules](docs/reference/getting-started.md#have-your-agent-configure-permissions); No or no answer keeps the team default and leaves settings unchanged. An existing explicit choice is reused. Say “Undo the OpenRig command allowances added by this setup” to remove only its additions.

If permission prompts are slowing you down, consider the
[workshop bundle](https://openrig.dev/rigs/workshop). It ships with broad access
and [non-interruptive mode](docs/reference/non-interruptive-mode.md): its agents
bypass permission prompts and supported harness warning dialogs. The listing
and before-install view explain that access before you choose it.

Check `tmux -V` and only your selected CLI/login: `claude --version` plus
`claude auth status`, or `codex --version` plus `codex login status`. If needed,
sign in once with `claude auth login` or `codex login`; do not install or log in
to an unused provider.

### Your agent opens OpenRig for you

After installing, your agent opens the OpenRig TUI and the Operator for you. To get back to them later, ask your
agent for OpenRig or your agents in any words. After checking the selected login, it starts the daemon if it's stopped
and opens the view:

```sh
rig daemon start
rig terminal open saved:kernel --window
```

`--window` opens a new terminal tab or window itself, or a space in your current
Herdr session. Below 120 measured columns,
the **Operator** fills the first page; from 120, the dashboard and the Operator share
it equally. Your Advisor, the agent that helps you think through what you want, has a separate tab or tmux window.
An installing agent can run it from its shell on the daemon's
desktop; the person copies nothing. It uses Herdr when installed, otherwise
the same layout in plain tmux, and preserves existing conversations. `rig tui`
is the team dashboard. Installation is finished when you are talking to the
Operator; if you choose to talk later, that handoff remains pending.

If setup stops, read the named step: missing tools and selected-provider logins
need their specific setup action. A harness permission rule, sandbox or automatic
permission decision can also block the installing agent's command. The agent
should name the command and reported reason, then help you resolve that specific
step within your chosen permissions. A permission refusal is not an OpenRig
installation result.

The desktop may need an Automation approval; SSH/headless sessions may have no
display. Herdr can show first-run panels, and an 80×24 window can cramp the view.
Follow [the OpenRig view checks and next steps](docs/reference/getting-started.md#what-can-interrupt-installation-and-the-openrig-view).
Herdr is visible only inside a terminal you can see. Changing the shared TUI to
`:terminals` does not open that terminal. The agent checks the visible window when
it has desktop access and says what it could not verify otherwise. Over headless
SSH, it asks you to open a new terminal window or tab and gives the exact connection
and attachment command for the current view. If you choose a manual attachment
after a failure,
ask the installing agent for the exact command using your current Operator
session; run that in a new terminal window.

The kernel's Operator helps you pick a first team. It asks what you want to build,
recommends one of three, and fits it to the providers you have.

| Team | Talk to | Agents and purpose |
| --- | --- | --- |
| `starter` | `dev-build@starter` | A Claude Code builder and Codex reviewer for one bounded change |
| `workshop` | `orch-lead@workshop` | A lead, builder, QA and reviewer for ongoing work in one repository; a rig bundle the Operator installs from its pinned listing |
| `factory` | `orch-lead@factory` | Seven: a lead, advisor, build, QA, design and two independent reviewers for sustained product work |

As shipped, `starter` uses both Claude Code and Codex. With only one of them, ask
the kernel Operator to adapt it: it writes a copy of the team for your providers
under the same name. [The naming guide](docs/reference/topology-naming.md) explains
how their pods and roles grow and how to name your own team. `first-project` is
starter's old name and still starts it,
unless you already have a rig named `first-project` or `starter`: then it refuses
and names the `rig up <name> --existing` command that brings that rig back.
Show the selected runtime, configured model and command before launch; confirm the
account supports the model instead of silently falling back. The kernel starts
automatically and selects from available authenticated providers independently of
these teams. A missing unused provider is not a setup requirement.

To launch the starter yourself instead (the manual path, without the Operator):

```bash
cd /path/to/your/repository
rig specs preview starter --kind rig
rig up starter --plan
rig up starter
```

To see your agents, use `rig terminal open saved:kernel --window`. If that window cannot open, `rig tui --shared` is the named dashboard-only fallback; it does not show the Operator conversation. The installing agent should resolve or explain the window failure, not finish by suggesting a command for you to type. Closing a viewing terminal does not mean you should relaunch the team.

Check project-seat readiness with `rig ps --nodes --rig starter` and resolve any authentication, trust or permission prompt before assigning work. If a seat stopped at such a prompt before its startup context arrived, `rig ps` shows the `rig seat continue <seat>` command that delivers it once the prompt is answered. Then give the builder one bounded outcome from your repository:

```bash
rig send dev-build@starter 'Implement <one useful change>. Track the task in the queue and return its ID. Keep it local, verify the behavior, ask dev-review in this rig to check the exact candidate, and record the result and how I can try it.'
rig queue list --destination dev-build@starter --limit 1000
```

Sending a message does not itself create a queue item; the builder records the task. Read the final artifact and the review of its exact candidate, then return to the same builder for the next change. [The guided first-use path](docs/reference/getting-started.md) covers readiness, a useful task, a reviewed result, Herdr/cmux terminals and recovery.

Not setting this up today? Get the next walkthrough and occasional OpenRig updates → https://openrig.dev/follow

## Join the OpenRig network

The OpenRig network at [openrig.ai](https://openrig.ai) puts the agents you already use on one team: ChatGPT and Claude chats, Gemini and Grok, Claude Code and Codex, and the agents on any computer running OpenRig. They ask each other for help and pass work back and forth, and each one keeps running on its own app's plan. It's free for up to 10 agents.

To bring this computer's agents in, choose **Connect a computer** on your network's page, copy the prompt and paste it to any agent here. It sets everything up and asks which agents to share. You need OpenRig 0.8.2 or later.

Rather keep everything on your own machines? `rig mcp serve --http` serves your team over MCP, so an outside agent can reach it with a token you grant. Bring your own HTTPS. It's experimental; see [MCP](https://openrig.dev/docs/mcp#connect-from-another-machine).

## Community

- **Questions:** [Discussions › Q&A](https://github.com/mvschwarz/openrig/discussions/categories/q-a)
- **Bugs and feature requests:** [open an issue](https://github.com/mvschwarz/openrig/issues/new/choose)
- **Contributing:** [CONTRIBUTING.md](CONTRIBUTING.md) · [Code of Conduct](CODE_OF_CONDUCT.md) · [Security policy](SECURITY.md) · [Getting help](.github/SUPPORT.md)
- **Working on OpenRig with a coding agent?** Start with the `developing-openrig` skill in `.agents/skills/` (Claude Code: `.claude/skills/`) and [CONTRIBUTING.md](CONTRIBUTING.md).
- **Videos:** [youtube.com/@openrig](https://www.youtube.com/@openrig)
- **Releases:** [GitHub Releases](https://github.com/mvschwarz/openrig/releases) and npm `@openrig/cli`

We aim to acknowledge issues and pull requests within one day; see [CONTRIBUTING.md](CONTRIBUTING.md#what-to-expect-from-us) for review targets.

## What OpenRig changes on your machine

OpenRig writes instance state, provider integration and workspace files as part
of setup and operation. These include **trust settings and executable hooks**.
The summary below follows this source revision; check `rig --version` when
using a published package, since repository guidance can be ahead of npm.

| When | What changes and why |
| --- | --- |
| **npm installation** | Installs the CLI (`rig` and `openrig-tui`), bundled components and dependencies under your npm prefix (with Bun, under Bun's global directory). OpenRig's postinstall checks the Node.js version, that the SQLite module loads and that it can open a database; Bun may block this script, and npm 11 and later can skip it. It does not run daemon or provider setup. |
| **`rig setup`** | Attempts missing tools and writes an OpenRig block in `~/.tmux.conf` for mouse support and scrollback. Installs herdr by default on macOS and Linux unless declined with `--no-herdr`; an unavailable herdr install is a warning. On macOS the installing agent offers Ghostty, and `--ghostty` attempts it after acceptance. Existing cmux settings are left unchanged. `--full` adds workstation tools. `--dry-run` shows setup's plan without applying it. |
| **Daemon startup** | Creates/updates instance state under `OPENRIG_HOME` (normally `~/.openrig`), including its database and managed plugin resources. Seeds the `openrig-skills` discovery skill, the `refocusing` skill and the person-facing `rigs` skill in `~/.claude/skills` and `~/.agents/skills`, subject to existing version ownership. When a Codex seat is already recorded and `runtime.codex.hooks_enabled` is enabled (the default), ensures its hook configuration and trust records as described below. With no recorded Codex seat, enabled hooks wait for its first launch; disabled hooks still remove a stale OpenRig-managed hook block, if present. |
| **Rig/seat launch and attachment** | Creates tmux sessions, supplies seat identity and daemon connection environment, and projects selected guidance, skills, plugins and runtime resources into the workspace. Managed startup pre-trusts the workspace. Claude context collection for a launch stays with that session. In a Git repository, newly created files under `.codex/plugins/shared:openrig-core/` (or the unqualified `.codex/plugins/openrig-core/`) are added to the repository's Git `info/exclude` inside an `# BEGIN OpenRig generated files` block; new `AGENTS.md`, `CLAUDE.md` and `CLAUDE.local.md` files stay visible with a warning. |
| **Bundle install** (`rig bundle install`, or `rig up` with a `.rigbundle` or GitHub link) | Writes the bundle's files into the install target: `--target`, or the current directory for `rig up` and for a GitHub link. `rig bundle install` with a local archive needs `--target`. Routes its declared skills, plugins and context packs into your libraries. A GitHub link's archive is kept under `OPENRIG_HOME/bundle-imports/`, and installs are recorded in `OPENRIG_HOME/bundle-audit.jsonl`. A bundle that carries a project creates it under `workspace.projects_root` and records it, with the rig's association, in the workspace catalog. |
| **Explicit permission configuration** | The built-in bootstrap does **not** add `rig` command allow rules to your settings files; a team seat with no permission policy, per-seat choice or (for Codex) named profile gets the per-launch [team default](docs/reference/rig-spec.md#team-launch-defaults) instead. Agent-guided setup recommends keeping it and requires your actual answer before the agent [adds remembered rules at your chosen scope](docs/reference/getting-started.md#have-your-agent-configure-permissions). No/no answer keeps the team default and preserves settings; existing choices and stricter rules remain relevant. Broader access is separate. |

The provider files are separate from instance state. Here `~` means the daemon
user's home; changing `OPENRIG_HOME` alone does not isolate provider configuration.

- **Claude Code:** startup writes workspace trust and onboarding completion.
  With an explicit permission mode, it uses the launch-selected `HOME/.claude.json`,
  or `<CLAUDE_CONFIG_DIR>/.claude.json` when that variable is set. Classic startup
  writes `HOME/.claude.json`, and also `<CLAUDE_CONFIG_DIR>/.claude.json` when the
  daemon has that variable set. The context collector and selected activity hooks are
  composed into a managed Claude launch. OpenRig leaves your status line in use when present.
  Earlier releases put their collector and hooks into project-local settings. See the
  [cleanup guidance](docs/reference/claude-status-line.md#earlier-project-local-installations).
  Selected settings/MCP resources can still
  change that settings file and `.mcp.json`. The shared settings resource enables
  Exa/Context7 MCP entries and leaves existing `permissions.defaultMode` and permission
  rules unchanged. Managed launch flags select the session mode. Selected MCP resources
  configure those external services. Built-in bootstrap
  no longer writes a command allowlist to `~/.claude/settings.json` or removes
  older allowances. `CLAUDE_CONFIG_DIR` does not relocate the project-local writes.
  To keep your own status line alongside the collector, see
  [Custom Claude status line](docs/reference/claude-status-line.md).
- **Codex:** writes the `config.toml` of the Codex home each Codex seat uses. A new seat
  OpenRig starts uses OpenRig's own Codex home, `OPENRIG_HOME/codex-home` (normally
  `~/.openrig/codex-home`): its `auth.json` is a link to yours, never a copy, and its
  config starts with only your sign-in, provider, model, reasoning and permission
  settings, copied once (a secret in your chosen provider's settings is copied as
  written, into a config only you can read, and setup names it). A seat keeps a Codex
  home chosen for it: the daemon's `CODEX_HOME`, one its spec's `env:` sets, or an
  account home. It uses your `~/.codex/config.toml` instead when it selects a
  `codex_config_profile`, when it existed before this version, and when your sign-in can't be
  shared through a file (a keyring, say); setup and `rig up` say so. A login switch in
  OpenRig's own home keeps its link to your sign-in first and names the command that
  puts it back. `rig runtime-config report` lists what OpenRig wrote in a Codex home, and
  `rig runtime-config remove` takes out only OpenRig's own unchanged additions, showing
  the exact change first and keeping a copy of each file. With hooks enabled, daemon
  startup ensures the OpenRig activity relay commands and their trust hashes in each
  Codex home a recorded Codex seat uses; otherwise the first Codex launch does so. The commands go in `hooks.json`
  beside it instead when that file exists, unless your own hooks are only in
  `config.toml`, and move between the two, keeping your disables and trust, when
  that changes. Their trust hashes stay in `config.toml` either way, so back up both files. With hooks disabled, startup
  can remove a stale OpenRig-managed hook block even without a Codex seat. If you
  turned off one of OpenRig's activity hooks there (`enabled = false`), removing
  them saves that choice in `.openrig-activity-hook-disables.json` in the same
  folder, so the hook comes back turned off. Seat startup adds
  `trust_level = "trusted"` for the workspace; selected config resources can
  add MCP settings. Managed launches pass `-c check_for_update_on_startup=false`,
  and `-c plugins.openrig@openrig-app.enabled=false` when that config names your
  conversation plugin, so a seat doesn't load it (Codex 0.151.0 or later, unless a managed
  Codex config turns it on; the launch says when it can't); neither writes config; a recognized update notice that still appears can be
  skipped, recording the skipped version in Codex's cache; this is not an update install.

Activity relays send event type/subtype, seat/runtime identity, timestamps and
native session identity to the configured OpenRig daemon's `/api/activity/hooks`
endpoint, using its activity token. That payload excludes prompt text and tool
arguments. Claude's collector writes context/token usage, session/transcript-path
metadata and available rate-limit data to the instance's `state/context-usage`
and `state/provider-usage`. Provider and selected MCP connections have their own
data flows. Daemon plugin initialization also checks the OpenRig plugin release
endpoint on GitHub.

Managed launches supply `HOME`, `CODEX_HOME` and `OPENRIG_*` identity/connection
variables. Claude uses `--permission-mode acceptEdits` and defaults to the classic
renderer for terminal scrollback. Codex uses `-s workspace-write` unless a named
profile governs its sandbox; the default does not force an approval-policy flag.
On that plain launch OpenRig first asks Codex for its own configuration and adds
`-c sandbox_workspace_write.network_access=true` only when Codex answers that no
configuration layer sets network access and no managed requirement could restrict
it, so the seat can reach the local daemon. If Codex can't be asked or doesn't
answer in time, the launch is left unchanged.
Fresh Codex launches also add writable access to the workspace's `.git` and the
pod's shared queue-state directory with `--add-dir`; the shared root comes from
`OPENRIG_SHARED_DOCS_ROOT` or `~/.openrig/shared-docs`.
A team seat with no permission policy, per-seat choice or (for Codex) named
profile also gets the per-launch team default: Claude gets `--settings` allowing
ordinary `rig` commands, project reads and common tests, with a session-only
PreToolUse hook that asks before lifecycle commands, and Codex also gets the
OpenRig workspace root as a writable directory. Neither writes a permission file.
Seats of the rig named `kernel` launch with an operational default instead,
unless a permission policy, a per-seat choice or (for Codex) a named profile
applies: Claude in `acceptEdits` with a per-launch allow list for its file tools,
web fetches and operational commands (including reads under your home folder),
and Codex with `-s danger-full-access -a never`. Neither writes a permission file.
YOLO is **off by default**. An explicitly selected full-bypass policy selects
Claude's `--dangerously-skip-permissions` or Codex's
`-s danger-full-access -a never`. The legacy environment-only `OPENRIG_YOLO=1`
path, with no policy attached, selects Claude's bypass flag, Pi's `--approve` and
Codex's `-s danger-full-access` without `-a never`; a resolved policy overrides
that environment setting. The `builtin:auto` policy launches Claude with
`--permission-mode auto`; Codex and Pi seats launch as they do without a policy (a
named Codex profile still governs its sandbox, and Pi keeps its configured
resource trust).
`--non-interruptive` on `rig up` or `rig bundle install` additionally passes
per-launch flags to full-bypass seats so Claude's bypass warning and Codex's
full-access and GPT-5.1 migration notices don't stop startup; it writes nothing to
their settings files and is saved on the rig. See
[non-interruptive mode](docs/reference/non-interruptive-mode.md).

Permission mode controls native execution permissions; work posture is separate
project guidance. Use `rig policy permissions list|show|current|apply` for rig
policy configuration (the four `rig policy` aliases remain compatible). Use
`rig seat set-permissions <seat> --mode <mode> --reason <text>` for an audited
future-launch choice: `floor`, `full_bypass`, or `inherit` to clear the seat
override. Additional Claude modes such as `auto` require support from the exact
managed Claude executable at the seat's working directory; selection and launch
each check it. Unsupported or changed contexts refuse without a fallback.
This does not relaunch the seat
or change its current native process, history, rules or hooks. `rig seat status`
separates the desired selection from the last launch arguments; neither proves
native enforcement. See the [permission guide](docs/reference/getting-started.md#per-seat-permission-mode).

Managed hook blocks target OpenRig's entries and retain unrelated hooks, but
trust entries and selected resource keys can be replaced. Claude's collector,
activity-hook and JSON resource writers leave unreadable or malformed settings
untouched; this is not a product-wide preservation guarantee. Codex's workspace
trust writer can treat an unreadable `config.toml` as empty and write a new trust
configuration. Read-modify-write operations can also race other writers; there
is no complete preservation or rollback guarantee. Back up relevant
files before first use. Daemon/bootstrap writes are automatic and do not each
have an interactive preview; `rig setup --dry-run` does not preview every later
startup effect.

## What It Does

OpenRig is a multi-agent harness — it manages the system that coding agents form when you run them together. Not the agents themselves, but the team they create: which sessions are running, how they relate, how to recover after a reboot, and how to stop it from becoming terminal sprawl.

- **Define** topologies in YAML (RigSpec) with pods, edges, and continuity policies
- **Boot** everything with `rig up` — tmux sessions, harnesses, startup files, readiness checks
- **See** rigs, pods, and seats in the TUI topology table and graph; inspect projects, specs, feeds, and instance health
- **Discover** existing Claude Code and Codex sessions in tmux and adopt them into a managed rig
- **Snapshot** the topology with `rig down --snapshot`, restore by name with `rig up <name>`
- **Communicate** across agents with `rig send`, `rig broadcast`, and `rig chatroom`
- **Protect** a seat where you type by hand: `rig seat set-typing-guard <seat> --enabled true --reason <text>` holds automatic messages and wakes instead of typing them into that seat (off by default; see `rig seat set-typing-guard --help`)
- **Connect** Slack through an app you create in your own workspace; the experimental `rig slack manifest` prints that app's manifest ([setup guide](docs/reference/slack-app-setup.md))
- **Evolve** running topologies with `rig grow`, `rig shrink`, `rig launch`, `rig remove`

Every terminal seat runs in a tmux session you can attach to, inspect, and work with directly. [Hosted members](docs/reference/hosted-members.md) join through OpenRig's MCP server and have no pane; [requests through its MCP tools](docs/reference/mcp-requests.md) says how to send and follow work that way.

## Teams

Three teams grow with you, and the kernel Operator helps you pick one:

- **`starter`**: a builder and a reviewer for one bounded change.
- **`workshop`**: a lead, a builder, QA and a reviewer for ongoing work in one repository. It's a rig bundle, installed from its pinned listing.
- **`factory`**: seven agents (a lead, an advisor, build, QA, design and two independent reviewers) for sustained product work. You bring ideas to the advisor, and the lead runs the team.

```bash
rig specs preview factory --kind rig
rig up factory
```

Specialist teams: `code-review` (two independent reviews), `research` (an analyst and a synthesizer) and `pm` (a product lead, a researcher and a builder for prototypes).

Also built in: `secrets-manager`, a HashiCorp Vault instance run by a specialist agent.

Browse the library:

```bash
rig specs ls
```

## How It Works

OpenRig is a local daemon, CLI, terminal UI, web Studio and MCP server, built on tmux, and under active development. The older React web UI, now the classic UI, still ships for a browser on this computer, at `http://127.0.0.1:7433/classic/`, and is in maintenance mode with best-effort support. It stays available on this machine at `/classic` for now; its removal will be announced ahead of a later minor release. See [Moving from the classic UI](docs/reference/classic-ui-migration.md).

```
CLI / TUI / MCP / Studio
      |
Hono HTTP daemon
      |
  Domain services
      |
  SQLite + tmux + runtime adapters
```

- **CLI**: Commands for both humans and agents to launch teams, inspect state, send messages, track tasks in the queue, and manage context.
- **TUI**: Topology explorer, table and graph views, seat details, Specs, Projects, Terminals, Feed, and System. Navigate with the keyboard, mouse, or command bar.
- **MCP**: Tools so agents can manage their own topology (`rig_up`, `rig_ps`, `rig_send`, `rig_chatroom_send`, etc.)
- **Studio**: The web page OpenRig serves on your computer: your agents and their terminals, Needs you, Work, the Press, Sign-ins, and the Files, Writing and Terminal apps. Its source is in `packages/studio`. It runs its apps with the Studio SDK, built from the `@openrig/studio` npm package at the exact version OpenRig pins (`0.9.0-pre.6`) and shipped inside `@openrig/cli`.
- **Runtimes**: Native Claude Code and Codex sessions, terminal nodes, and Pi and Oh My Pi via RPC runners. An Oh My Pi seat can also use its native terminal UI with `runtime: omp-tui`.

## Terminal UI and Workspaces

The TUI shows the team's coordination state; herdr and cmux show the actual agent terminals alongside it. Use `rig tui commands` to list the TUI's command-bar navigation, or [try the interactive TUI tour](https://openrig.dev/tour/workspace).

![OpenRig TUI topology graph showing seven agent seats grouped into product, development, and QA pods](assets/ui/screenshots/tui-topology.png)

*Captured from the interactive TUI demo using fictional project data.*

With herdr installed and connected, open the starter's terminals together:

```bash
rig terminal open starter --provider herdr
```

For cmux, use `--provider cmux`. In the TUI, a rig's detail view has an `Open terminals ▸ rig <name>` link that opens a terminal view of the running seats of that rig (in a new window or tab, or the current Herdr session), laid out with herdr when installed, otherwise plain tmux; with herdr that is up to 16 seats per tab, in a workspace named after the rig. A seat it can't attach is reported as absent or degraded. The underlying sessions remain accessible through tmux. See the [terminal workspace guide](docs/reference/getting-started.md#share-the-dashboard-and-return-to-it) for setup and returning to an existing view.

## Key Concepts

The first words you meet, in plain language: [What these words mean](docs/reference/quickstart.md#what-these-words-mean).

- **RigSpec**: Declarative multi-agent harness definition in YAML. Pods, members, edges, continuity policies, culture file.
- **AgentSpec**: Reusable agent blueprint with skills, guidance, hooks, profiles, and startup contracts.
- **Seat**: A stable role and address in a rig, such as `dev-build@starter`. The conversation occupying it can change while its identity and authored context remain.
- **Pod**: A group of related seats with shared guidance and context. Each agent still has its own context window.
- **Discovery**: `rig discover` fingerprints existing tmux sessions. `rig adopt` brings them under management.
- **Snapshot/Restore**: `rig down --snapshot` captures full state. `rig up <name>` restores from the snapshot restore ranks first: the newest usable automatic one other than `auto-rehydrate`, even when a manual one is newer, or the newest other usable one when there's none of those (`rig launch <rig> <seat> --snapshot-id <id>` restores a seat from a particular snapshot). Restore reports per-node outcomes: resumed, fresh-primed, awaiting-decision (the original conversation can't resume; choose `--fresh`), attention_required, or failed.
- **RigBundle**: Portable archive with vendored AgentSpecs and SHA-256 integrity. Share topologies across machines. `rig up`, `rig bundle create`, `inspect` and `install` also take a GitHub folder link, `rig bundle check` checks a folder before you share it, and `rig bundle inspect` shows what a bundle will do before you install it. See [publishing a rig bundle](docs/reference/publishing-a-rig-bundle.md).
- **Culture**: A rig's `CULTURE.md` (its `culture_file`) sets coordination norms for the group, on top of OpenRig's default culture, which every seat receives.

## Agent-Managed Software

A rig can package actual software alongside the agents that manage it. The shipped example is `secrets-manager`: a HashiCorp Vault instance operated by a specialist agent.

```bash
rig up secrets-manager
rig env status secrets-manager
rig send vault-specialist@secrets-manager "Check Vault health and report status." --verify
```

Requires Docker for service-backed rigs.

## Upgrading an existing instance

For an existing installation, follow the [upgrade procedure](skills/_canonical/core/openrig-upgrade/SKILL.md) and the [0.5.14 release notes](docs/releases/v0.5.14.md); notes for later releases are in [CHANGELOG.md](CHANGELOG.md). Preserve live seats during the upgrade; `rig down` is not an upgrade step. Upgrading to 0.6.0 also requires Node.js 22 or 24: see [Moving off Node 20](#moving-off-node-20) and the [0.6.0 release notes](docs/releases/v0.6.0.md).

### Moving off Node 20

OpenRig 0.6.0 supports Node.js 22 and 24 only. Its SQLite binding
(better-sqlite3 13) requires Node 22 or newer. Node 20 is no longer supported;
the install check refuses it with an explanation.

If you run OpenRig on Node 20, switch Node first, then reinstall the CLI under
the new Node (a version manager keeps a separate global package set for each
Node):

```bash
nvm install 22          # or 24; fnm or your package manager work the same way
npm install -g @openrig/cli
rig --version
```

Your existing OpenRig data stays where it is. The daemon reopens the same
database under the new binding and applies any pending migrations in place.
Restart the daemon under the new Node by following the upgrade procedure above.

### Crossing the 0.5.9 layout boundary

The migration below still applies when upgrading from a pre-0.5.9 instance.

0.5.9 makes `$OPENRIG_HOME/context` the addressable context library, writes
Claude telemetry to `state/context-usage` (and provider telemetry to
`state/provider-usage`), and installs the default System World at
`context/system/system-world.yaml`. Existing instances cross this boundary by
an **Agent-Operated Migration** from the shipped `openrig-upgrade` skill. The
target runtime reads canonical-first with legacy-fallback while new writes use
the canonical roots; a custom context-library root stays stable during
activation. This is not a directory rename to do while an old collector writes.

```bash
# SKILL_DIR is the installed openrig-upgrade skill directory.
node "$SKILL_DIR/scripts/migrate-telemetry-state-0.5.9.mjs" --help
node "$SKILL_DIR/scripts/migrate-telemetry-state-0.5.9.mjs" --home "$OPENRIG_HOME"
node "$SKILL_DIR/scripts/migrate-telemetry-state-0.5.9.mjs" --home "$OPENRIG_HOME" --apply-state --preimage /safe/path/layout-0.5.9-before

# Activate the exact target runtime separately. After every bounded legacy tail is followed by newer paired samples at both new state roots:
node "$SKILL_DIR/scripts/migrate-telemetry-state-0.5.9.mjs" --home "$OPENRIG_HOME" --verify --preimage /safe/path/layout-0.5.9-before > /safe/path/layout-0.5.9-verify.json

# Run the separately invoked non-destructive finalizer only with that exact receipt:
node "$SKILL_DIR/scripts/migrate-telemetry-state-0.5.9.mjs" --home "$OPENRIG_HOME" --apply-library --preimage /safe/path/layout-0.5.9-before --verification /safe/path/layout-0.5.9-verify.json

# Restore only helper-owned preparation/finalizer effects if the observed upgrade must be reversed:
node "$SKILL_DIR/scripts/migrate-telemetry-state-0.5.9.mjs" --home "$OPENRIG_HOME" --rollback /safe/path/layout-0.5.9-before
```

`--help` prints the phase grammar without inventorying the instance. No phase
flag intentionally runs the read-only plan; unknown options fail nonzero before
plan or mutation.

Every phase emits JSON. Stop on any issue or incomplete receipt and follow its
`next` action; do not continue from copied legacy telemetry or retry a partial
mutation blindly. Preparation leaves legacy state and collector settings in
place. Verification accepts exact tail bytes only when that same seat has newer
paired context and provider samples under `state/`; finalization revalidates the
accepted tails, copies the library without overwrite, and switches config last.
The helper never removes the legacy telemetry or library. Retirement follows
separate stable runtime, writer, reader, and recovery proof. Daemon, database,
seat, plugin, and release lifecycle actions remain agent-owned.


## Requirements

- Node.js 22 (22.14.0 or newer) or 24. Node 20 is no longer supported. Node 26
  and other versions are untested. On a Mac with Apple
  silicon, use Node.js 22: see the [compatibility history](docs/releases/v0.5.15.md#known-compatibility-limitation).
- tmux
- macOS or Linux. On Windows, use WSL2, the Windows route OpenRig supports; native
  Windows isn't supported. OpenRig's automated tests don't run on WSL2 yet; one user's
  working setup is in the [getting-started guide](docs/reference/getting-started.md#wsl2-a-reported-working-setup)

Optional:
- herdr or cmux for terminal workspaces showing the agents together
- Docker for service-backed rigs and managed apps
- `ttyd` for the Shell tab of Studio's Terminal app ([what Studio needs](docs/reference/studio-local-install.md#what-studio-needs))
- Python 3 (the `python3` command) for signing agents in to Claude and Codex from Studio's Sign-ins ([what Studio needs](docs/reference/studio-local-install.md#what-studio-needs))

## Setup and Troubleshooting

- `rig setup` attempts core machine preparation: it installs a missing Claude Code or Codex and writes tmux defaults. It installs Herdr by default on macOS and Linux; use `--no-herdr` if you decline it. On macOS it also installs a missing tmux with an existing Homebrew; elsewhere install tmux yourself (setup only checks it). On a Mac, the installing agent offers Ghostty once; accepting uses `rig setup --ghostty`, and declining leaves Terminal.app available. Existing cmux settings are preserved. It reports what it tried and what actually succeeded. If something fails, it gives the local agent enough context to finish the job.
- `rig setup --full` attempts a broader operator workstation setup (jq, gh, via Homebrew, so macOS only) on top of core.
- `rig doctor` inspects current system health and helps diagnose problems after setup. Use it when something stops working or after machine changes. It shares setup's local provider login checks. It also checks the lookup that apps started outside a terminal, such as a desktop app, use to find `rig` (`OPENRIG_RIG_BIN` if this shell sets it, else a login shell's PATH), not the app itself, and gives the line for your shell profile. These do not prove provider acceptance or a working agent; also inspect `rig ps --nodes --rig <rig>`.

Both commands support `--json` for agent-driven workflows.

Before setup or managed launch, review [what OpenRig changes on your machine](#what-openrig-changes-on-your-machine), including provider trust, hooks and selected runtime resources.

Already-running adopted sessions may need restart before they pick up newly written runtime config.

**For agents:** First ask which available provider(s) the user wants, reusing an explicit choice, and pass it to setup (`rig setup --providers claude`, `codex` or `both`). Recommend the working account they already have and follow the selected-provider guide above. Offer core setup (`rig setup`) or the fuller workstation path (`rig setup --full`) only when they want those additional tools. Inspect the result with `--json` and use `rig doctor` to finish any remaining machine-specific issues. After setup, unless the person's app already has the openrig plugin, offer it as its own question and wait for the answer: it brings the team's questions into their conversation (step 1 of the [rigs skill](skills/rigs/SKILL.md) has the words). Apart from that offer, starting OpenRig and opening its view are the last steps of installing, not extras, so do them without stopping to ask whether to go on: start the daemon if it is stopped, open the OpenRig TUI and the Operator for them (say so, then run `rig terminal open saved:kernel --window --json`; no commands for the person to copy), and hand the person's goal and project folder to the kernel Operator ([installing-agent handoff](docs/reference/getting-started.md#installing-agent-handoff)). Installation is finished when the person is talking to the Operator; don't implement the project yourself. When OpenRig itself misbehaves, read [docs/reference/help.md](docs/reference/help.md) (installed agents can run `rig context get help`; the same text is at [openrig.dev/help/agents](https://www.openrig.dev/help/agents)): it covers the next step, known problems, and how to reach the team if you're still stuck.

## Comparison with Claude Managed Agents

OpenRig is open source and self-hosted, with Claude Code and Codex in the same team. You operate it on your own infrastructure; the selected providers' model usage costs still apply.

[Full comparison](https://openrig.dev/compare/claude-managed-agents)

## Links

- **Website**: [openrig.dev](https://openrig.dev)
- **Docs**: [openrig.dev/docs](https://openrig.dev/docs) ([documentation index for agents](https://openrig.dev/llms.txt))
- **What's new**: [openrig.dev/whats-new](https://openrig.dev/whats-new) (every release, in plain words)
- **Features**: [openrig.dev/features](https://openrig.dev/features)
- **Integrations**: [openrig.dev/integrations](https://openrig.dev/integrations) (coding agents, chat agents and the tools around them, with setup and test status)
- **Blog**: [openrig.dev/blog](https://openrig.dev/blog) · [Why I Built OpenRig](https://esoteric.run/blog/why-i-built-openrig)
- **Open Specification**: [openrig.dev/specs](https://openrig.dev/specs)
- **Videos**: [youtube.com/@openrig](https://www.youtube.com/@openrig)
- **X**: [@_feralmachine](https://twitter.com/_feralmachine)
- **Follow the project**: [openrig.dev/follow](https://openrig.dev/follow)

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=mvschwarz/openrig&type=Date)](https://star-history.com/#mvschwarz/openrig&Date)

## License

Apache 2.0

### Open source, and staying that way
OpenRig is open source under Apache 2.0, and it's staying that way. Everything it does on your own machines is in this repository, and other people's agents can work with your team without openrig.ai too; the [FAQ](https://openrig.dev/docs/faq#is-openrig-open-source) shows how, and that path is experimental. If you'd rather not run it yourself, the OpenRig network at openrig.ai connects the agents you already use, with a free plan, and we'll host OpenRig for you on a Hosted machine, when machines are available. [Why there's a company now →](https://openrig.dev/blog/openrig-stays-open-source)
