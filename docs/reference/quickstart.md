# Getting started

OpenRig runs a team of coding agents (Claude Code, Codex and others) on your project, each in its own terminal. You
talk to one agent, and it hands work to the others. The team keeps its tasks and messages between sessions.

Most people let their coding agent set it up. This page explains what happens either way, so nothing is a black
box, and shows how to do each step by hand if you'd rather.

## The quick way: let your coding agent do it

In your project folder, add OpenRig's `rigs` skill to the agent you use:

```sh
# Claude Code
npx skills add https://github.com/mvschwarz/openrig/tree/v0.8.7/skills/rigs --skill rigs --agent claude-code
# Codex
npx skills add https://github.com/mvschwarz/openrig/tree/v0.8.7/skills/rigs --skill rigs --agent codex
# OMP (Oh My Pi): the pi target installs to .agents/skills, which OMP reads
npx skills add https://github.com/mvschwarz/openrig/tree/v0.8.7/skills/rigs --skill rigs --agent pi
```

**OMP:** this pin installs the shared skill only. The `v0.8.7` skill includes OMP attachment guidance (`rig attach --self … --runtime omp`),
but complete setup from OMP has not been verified. OMP isn't a kernel provider; Claude Code or Codex must still be
signed in.

skills.sh may show a rating or an install count while it installs. Neither is a trust check, good or bad: check that
the source is `github.com/mvschwarz/openrig` at the release tag in the commands above.

These use this release's tag, for a new install. If OpenRig is already installed, replace the tag after `tree/` with
the one that matches `rig --version` (`v` and its version number), or upgrade first. If the command fails with `npx: command not found`, Node.js isn't
installed or isn't on your PATH yet (see [What you need](#what-you-need)). Then type `/rigs` in Claude Code, `$rigs`
in Codex, or `/skill:rigs` in OMP (after `/reload-plugins` if OMP was already open), and say what you want built.
If Claude Code was already running when you added the skill, type `/reload-skills` first, or start a new
session: a session doesn't see a skills folder created after it started.

**Agents: if you ran that command yourself, in the session that's running now,** your skill tool may not list the
skill yet, and `/reload-skills` is the person's to type. Read the `SKILL.md` the command just wrote (it prints the
folder, such as `~/project/.claude/skills/rigs`) with your file-read tool now, and follow it from there. It carries the
install, the OpenRig view and the handoff to the Operator, OpenRig's own agent, so adding it isn't the last setup step: it's the first.

The skill has your agent work through the steps below in order. It says what it will run and change before it runs
it, and it asks before installing anything on your system. It finishes when you're talking to the Operator.

## How the pieces fit

- **`rig`** is the command you and your agents use. It comes from the npm package `@openrig/cli`.
- **The daemon** is a small background service on your machine. It keeps tasks, messages and state in a local
  database. `rig daemon start` starts it.
- **tmux** runs each agent in its own terminal session. Agents keep running when you close a window, and one agent
  can type into another's terminal.
- **The kernel** is OpenRig's own small team, which starts with the daemon. You talk to the **Operator**, which
  starts and runs teams for you. Your **Advisor** helps you think through what you want.
- **Your team** (a *rig*) is the set of agents that work on your project, such as `starter`.
- **The OpenRig view** is a terminal window with the Operator and, beside it or on another page, a dashboard of your
  agents.

## What you need

- macOS or Linux. On Windows, use WSL2 ([one person's working setup](getting-started.md#wsl2-a-reported-working-setup)).
- Node.js 22 (22.14.0 or newer) or 24, and tmux. Use Node.js 22 on Apple silicon.
- Optional: Python 3 (the `python3` command), for signing agents in from Studio's Sign-ins ([what Studio needs](studio-local-install.md#what-studio-needs)).
- Claude Code or Codex, signed in. One is enough to start.

If `node --version` does not show a supported version, first check your existing Node installation and PATH.
Ask your coding agent to help use the toolchain already on your machine. On a Mac, a shared Homebrew installation
may belong to another user; do not change its ownership to complete this setup. After correcting PATH or installing
Node, open a new terminal and check `node --version` and `npx --version` before continuing.

On a Mac where you aren't an administrator, or where another account owns Homebrew, install Node.js in your own home
folder with [nvm](https://github.com/nvm-sh/nvm); nvm itself needs no administrator password. A new Mac account has no
`~/.zshrc`, and nvm's installer only adds itself to a profile file that already exists, so create one first:

```sh
touch ~/.zshrc
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.8/install.sh | bash
```

Then open a new terminal and run `nvm install 22`. If nvm's installer says you need Apple's command line tools, run
`xcode-select --install`, then its install command again. That's nvm v0.40.8's install command; [nvm's
page](https://github.com/nvm-sh/nvm#install--update-script) has the newest.

On Linux, a distribution's Node.js can be too old (Ubuntu 24.04's is 18). Even with a supported version,
`npm install -g` can fail with `EACCES` when npm's global folder isn't writable by your account. If the failed
path is inside the global prefix shown by `npm prefix -g`, install Node.js for your own account with
[nvm](https://github.com/nvm-sh/nvm) (`nvm install 22`, then `nvm alias default 22` if nvm already had another
default), open a new terminal and run the installer again. For a cache path or another location, follow npm's error
for that path instead.
If you use only Claude Code, add `--providers claude`
(`curl -fsSL https://openrig.dev/install.sh | sh -s -- --providers claude`). Without it, setup also installs Codex, and
if Codex's sign-in is all that's left, `INSTALLED, SETUP NOT COMPLETE` still means OpenRig is installed: run
`rig setup --providers claude`.

## What happens, step by step

Each step shows the command, so you can run it yourself.

### 1. Install the `rig` command

```sh
npm install -g @openrig/cli
rig --version
```

This installs the CLI globally under your npm prefix. `rig --version` prints the version and a commit, such as
`0.6.12 (9e5382dd)`. With npm 11 or later, an `npm warn install-scripts` line is expected: it means only the
Node.js and SQLite check was skipped.

### 2. Set up the tools around it

```sh
rig setup --providers claude
```

Use `codex` or `both` in place of `claude` to match the coding agents you use. Add `--dry-run` first to see the plan without changing anything. Setup does four things:
- it checks Node.js, tmux and your sign-in;
- it installs a missing tmux on macOS (with Homebrew, if you have it; on Linux, install tmux yourself) or the coding agent you chose;
- it installs Herdr, a terminal workspace app the OpenRig view can use, unless you add `--no-herdr`;
- it adds an OpenRig block to `~/.tmux.conf` (mouse support and longer scrollback).

It doesn't start anything. It ends with a summary of what's done and what still needs you. A missing sign-in shows
there: run `claude auth login` or `codex login`, then carry on. Setup also tries to record the selected providers
for a new kernel's first boot; its summary warns if it could not save the choice.

### 3. Start OpenRig

```sh
rig daemon start
rig status
rig ps --nodes --rig kernel
```

On the kernel's first boot, the daemon uses the providers selected by `rig setup --providers` that are signed in.
If no provider choice was recorded, it considers every signed-in provider. An existing kernel keeps its seats;
changing the setup choice does not replace them. An `OPENRIG_PROVIDER_SELECTED` value in the daemon's environment
takes precedence over the saved choice.

**What starting OpenRig changes, for the coding agents you use** (paths are the usual defaults):
- **For Codex:** trust in `~/.codex/config.toml`, and hooks there too, or in `~/.codex/hooks.json` when that file exists
  and your own hooks aren't only in `config.toml`, when OpenRig or a Codex agent starts.
- **For Claude Code:** workspace trust in `~/.claude.json`, plus activity hooks and context collection in each managed
  launch's own settings, not your project's files; your own status line takes precedence. A Claude session that's
  already running and joins a team inside tmux (with `rig attach --self`, for example) gets OpenRig's status line in
  the project's `.claude/settings.local.json` instead, unless that file already sets your own. `rig down` takes
  OpenRig's entries back out of that file once no Claude seat uses that directory.
- **For both:** small discovery skills in `~/.claude/skills` and `~/.agents/skills`.
- **Kernel access:** by default the kernel gets broader permissions than a project team gets by default. On Codex
  that's full access with no approval prompts. On Claude Code, its file tools, web fetches and operational commands,
  including reads under your home folder, run without asking. A permission policy, per-agent choice or Codex profile
  changes that.

OpenRig doesn't guarantee it can preserve or roll back these files, so back them up first. [Everything OpenRig writes, and why](../../README.md#what-openrig-changes-on-your-machine).

Started isn't the same as ready. `rig status` shows a `Kernel:` line, and `rig ps --nodes --rig kernel` shows each
kernel agent's state. They can take a moment after the daemon is up.

### 4. Open Studio

Run `rig ui open`, or open the address `rig daemon start` printed (`Studio ready at http://127.0.0.1:<port>`).
Studio shows your agents as they start. Needs you is where they ask you things, and the Press is where your team's
posts and front page appear. Studio sets them up by itself once your first team starts: each team's post comes at
05:00 and the front page at 07:00, in your time zone.

The daemon's own address, `http://127.0.0.1:7433` unless you changed `daemon.port`, takes you there too.

### 5. Open the OpenRig view

```sh
rig terminal open saved:kernel --window
```

**What you'll see:**
- **Where it opens:** a new terminal window or tab. If your agent is already running inside Herdr, it opens a new
  Herdr space instead. It uses Herdr when installed, plain tmux otherwise.
- **Layout:** in a narrow window, or when the width can't be measured, the Operator fills the first page. From 120
  columns, the dashboard and the Operator share it. Your Advisor has its own tab.
- **On a Mac:** you may be asked to let your terminal app be controlled. Allowing it is fine.
- **Over SSH or with no display:** the window can't open. The command says why and, where it can, prints a command
  to run in a new terminal. Otherwise your agent works out the exact command to join the Operator.

You're installed when you're talking to the Operator.

### 6. Start your first team

Tell the Operator what you want built, and in which folder. It recommends one of three teams:
- `starter`: a builder and a reviewer, for one bounded change;
- `workshop`: a lead, a builder, QA and a reviewer, for ongoing work in one repository;
- `factory`: seven agents, for sustained product work.

Before it starts one, it tells you what starting a team in your folder changes: managed guidance in `AGENTS.md` or
`CLAUDE.md`, plus the team's skills. Then it waits for your yes. As shipped, `starter` uses both Claude Code and
Codex. With only one of them, ask the Operator to adapt it.

By hand, from your repository (the first command shows what it would start, and starts nothing):

```sh
rig up starter --plan
rig up starter
rig ps --nodes --rig starter
```

The team starts in the folder you run `rig up` from; add `--cwd <folder>` to start it in another.

If an agent stops at a sign-in, trust or permission prompt, `rig up` reports `Status: partial` and names the prompt.
Answer it in that agent's terminal, then run the `rig seat continue <seat>` command it prints. The team is ready
for work once its agents show as ready in `rig ps --nodes --rig starter`.

### 7. Give the team work, and stop it

```sh
rig send dev-build@starter 'Fix <one useful thing>. Ask dev-review to check it, and record the result and how I can try it.'
rig queue list --destination dev-build@starter
```

The builder records the work as a task, so you can follow it with `rig queue`. When you're done, `rig down starter`
stops that team. `rig daemon stop` stops the background service and leaves agent sessions running.

## The one-command install

Instead of steps 1 and 2 (the first line shows the plan and changes nothing):

```sh
curl -fsSL https://openrig.dev/install.sh | sh -s -- --dry-run
curl -fsSL https://openrig.dev/install.sh | sh
```

It checks Node.js and npm, installs the latest `@openrig/cli`, then runs `rig setup`. On its own it checks and may
install both coding agents. For just one, add `--providers claude` (or `codex`) after `sh -s --`. If a sign-in is missing, setup reports
it as the step to finish: sign in, then continue at step 3.

## What these words mean

- **Rig:** a team of agents, started with one command. Your first one is usually `starter`.
- **Seat:** one agent's role and address in a team, such as `dev-build@starter`.
- **Harness:** the software around the model that an agent runs in: Claude Code, Codex or Pi.
- **Kernel:** OpenRig's own small team, which starts with OpenRig. It isn't your project's team.
- **Operator:** the kernel's agent you talk to first. It recommends a team for your goal and starts it when you say
  yes.
- **Advisor:** the kernel's agent for thinking through what you want before a team starts. It has its own tab.
- **OpenRig view:** the terminal view that opens on the Operator. In a wide window the dashboard sits beside it;
  otherwise, or when the width can't be measured, the dashboard is on its own page. `saved:kernel` in
  `rig terminal open saved:kernel` is the name of this saved view.

## Learn it in this order

1. **How OpenRig works:** [the world and its purpose](../../packages/daemon/assets/onboarding/01-world-and-purpose.md),
   the first page a new agent in a team gets. It's written to agents, and it's the shortest account of rigs, seats and
   queued work. Your install has the same page under `$(npm root -g)/@openrig/cli/daemon/assets/onboarding/`.
2. **First use:** this page, and [what these words mean](#what-these-words-mean).
3. **One command:** `rig <command> --help` is the exact answer for the version you have installed, and `rig --help`
   lists every command.
4. **Every command and flag:** the [CLI reference](../as-built/cli-reference.md).
   It describes the source commit it names, so where it and your installed `--help` disagree, `--help` is right for
   your version.

## More

- **Every detail of setup:** troubleshooting, permissions, headless and SSH use, and what can stop the view from
  opening. See the [setup reference](getting-started.md).
- **Stuck?** Run `rig context get help`, or read [Help](help.md).
