# Contributing to OpenRig

Thanks for being here. OpenRig is built in the open and by the thing it is: a rig of coding
agents and a small group of people. External pull requests and issues have started arriving
faster than we planned for, which is the best problem to have. This page says how to get a
change in with the least friction on both sides.

## Before you start

- **Bugs:** open an issue with the bug template. Include your OpenRig version (`rig --version`),
  OS, Node and tmux versions, which harnesses are involved (or none), and the relevant command and output.
  Reports are public: remove credentials, private prompts, personal details and private paths
  before posting. Share a small reproduction rather than a full transcript or instance dump.
- **Features and behaviour changes:** open an issue or a Discussion in *Ideas* first. Search issues
  and Discussions, and check ROADMAP.md, before proposing a feature. A short "what I am trying to do
  and what stops me" saves both of us a rewrite. Small, obvious fixes do not need an issue.
- **Questions:** use [Discussions › Q&A](https://github.com/mvschwarz/openrig/discussions/categories/q-a),
  not an issue.

## Before a security or integration PR

OpenRig connects your coding agents to each other: shared context, messaging, coordination and long-running seats.
It's designed for your own machine or a trusted private network, for you and people you trust, not for the open
internet. It doesn't try to act for you in the outside world; your agents already have tools for that.

**Security-related PRs.** If you've found something exploitable, report it privately first (see
[SECURITY.md](SECURITY.md)) rather than in a public PR. For hardening changes, tell us in the PR description:

- the scenario: how this goes wrong for someone using OpenRig as it's designed to be used, and the evidence you have
- who or what causes it, and how they reach the install
- what the change costs everyone else: a refusal, an extra step, a new setting

We look at the finding and the fix separately. We may agree with a finding and fix it differently, or decide the fix
costs more than it protects. If the answers are missing we'll ask once, and close the PR with thanks if they don't
come.

**Integrations with other tools or projects.** Open an issue or an Ideas Discussion and wait for a maintainer's yes on
scope before you build it; an issue on its own isn't a yes. Often the best home for an integration is your own
repository, and we're happy to link to it.

## Setting up

Node `^22.14.0 || ^24`, a working `tmux` and `rsync` are required. Node 22 must be at least
22.14.0 for better-sqlite3's Node-API 10 binding. macOS includes `rsync`; many Linux
installs don't (`sudo apt-get install rsync` on Debian or Ubuntu). `npm test` and `npm run mirror-skills`
use it. Use the npm that comes with your Node, which is npm 10 or newer (`npm --version` shows which you
have). A separately packaged npm 9, such as Debian or Ubuntu's `npm` package, fails a fresh `npm ci` with
`ENOENT` on `chmod` of `node_modules/@openrig/tui/dist/main.js`. Then:

```bash
git clone https://github.com/mvschwarz/openrig.git
cd openrig
npm ci                 # exactly what package-lock.json records
npm run build          # all workspaces
npm test               # repo checks + daemon, cli, tui test suites
npm run lint           # typecheck every package
```

`npm ci` installs the locked versions and never rewrites `package-lock.json`, which is what CI
runs too. Use `npm install <package>` only when you're adding or changing a dependency, and commit
the lockfile change with it.

With npm 12, dependency install scripts are blocked unless the root
`package.json` permits them in `allowScripts`. That field approves the locked
esbuild versions so their postinstall binary checks run. better-sqlite3 13.0.3 has
no install script (`gypfile: false`) and bundles
prebuilt binaries for x64 and arm64 on macOS, Windows and Linux (glibc or musl), so
it needs no install-script approval. On other platforms, install the native
build tools required by [node-gyp](https://github.com/nodejs/node-gyp#installation),
then explicitly build with `npm --prefix node_modules/better-sqlite3 run build-release`;
this runs the package's build script without adding an install-script approval.
When updating esbuild, review its script and run
[`npm install-scripts approve esbuild`](https://docs.npmjs.com/cli/v12/commands/npm-install-scripts/)
to update the pinned entries alongside the lockfile, then run `npm rebuild esbuild`
to execute any postinstall checks skipped before approval. Other dependency
scripts remain blocked. Keep these approvals in the project, without changing
user or global npm settings.

`npm test` builds the daemon and runs repository checks before the package suites. Read the
specific failure. The whole run can take hours on a small machine: about four on a 2-CPU machine
with 4 GB of memory. While you work, run only the package you changed, for example
`npm run test -w packages/cli`, or a single file with `npx vitest run test/<name>.test.ts` from
that package's folder. To run a whole package suite in parts, give vitest's `--shard` option, for
example `npm run test -w packages/daemon -- --shard=1/12` through `--shard=12/12`. CI splits the
daemon suite the same way. Each shipped skill has one editable home in this repository (see
["A shipped skill" in ARCHITECTURE.md](ARCHITECTURE.md#a-shipped-skill)). Edit its home, run
`npm run mirror-skills` to regenerate its other copies and refresh the digests, then run
`npm run mirror-skills:check` and commit the result. The apply reads nothing outside the repository.
The repository checks include a docs guard: a
tracked file under `docs/` must be in `docs/as-built/`, `docs/reference/` or `docs/releases/`
(`docs/DESIGN.md` is the one exception). They check that shipped first-run text names only teams, skills and
commands that exist, and they validate the context-pack sources;
`npm run generate-context-packs` rebuilds the generated packs locally, which aren't committed.
The UI unit-test suite is separate from `npm test`: run `npm run test:ui`. CI runs it on every pull
request as `package-tests (ui)`, so a change has to pass it. The macOS `package-tests (cli)` check
starts when a maintainer approves your pull request's current head, so it shows as expected until then,
and a later push needs a new approval to run it. Your pull request runs the daemon suite on Ubuntu; on
macOS the daemon suite runs on `main` after merges, in batches. On a first pull
request here, GitHub also holds its workflow runs until a maintainer approves them.
[docs/as-built/test-layers.md](docs/as-built/test-layers.md) lists every test layer, what CI runs,
and what each layer can and cannot prove.

For hands-on development, read the [check requirements](docs/reference/developing.md),
[worktree setup](docs/reference/worktree-builds.md), and
[machine changes](README.md#what-openrig-changes-on-your-machine). Use an isolated environment
for changes that start daemons or agents; `OPENRIG_HOME` alone does not isolate provider settings.
Permission configuration is an [explicit choice](docs/reference/getting-started.md#have-your-agent-configure-permissions).
A checked-out tree is not the installed daemon; restarting an installed daemon does not adopt
your working copy.

## Making the change

- One concern per pull request. Keep unrelated refactors separate; explain any refactor needed
  for the fix.
- Keep the diff small enough to review in one sitting. If it is not, say why in the description.
- Add or update a test where the change is testable. Use focused deterministic tests where
  possible. For terminal or provider behaviour, state what was exercised with the actual runtime
  and what was simulated; a stub alone does not prove the native interaction works.
- Do not edit `CHANGELOG.md`. Maintainers write release notes at the tag.
- Do not bump versions.
- If the change touches dependencies, bin entries, build scripts or files a package ships, also
  run `npm run build:package`, which assembles the publishable `@openrig/cli`. It leaves an
  assembled copy of the daemon in `packages/cli/daemon/`. If you change daemon source after that,
  run it again or delete that folder, or `npm test` can fail on the stale copy.
- Match the surrounding style. `npm run lint` typechecks; it does not format code.
- Write commit messages in the form the log already uses: `fix(cli): …`, `feat(daemon): …`,
  `docs(reference): …`, `test: …`.

## The pull request

Fill in the template. The three things a reviewer needs are: what a user gets, how you verified
it, and anything you were unsure about. State the revision and relevant local changes you tested,
what you actually ran, and any checks you could not run. Redact private information from evidence.

Contributions follow the repository's [Apache-2.0 license](LICENSE). Preserve attribution and any
applicable license notices when adapting third-party material.

## What to expect from us

- We aim to acknowledge issues and pull requests within **one day**. An acknowledgement is not
  a completed review or a merge decision.
- Our target for a first substantive review decision on an external PR is **seven days**. If it
  takes longer, we explain what is pending on the PR. This is a target, not a guaranteed deadline.
- Labels you will see: `needs-repro` (we could not reproduce it yet; waiting on versions or steps),
  `fixed-on-main` (merged, not yet on npm), `good first issue`, `help wanted`, `discussion`
  (direction question; continues in Discussions).

Reviews here are done by people and by the project's own agents. An agent may ask the first
clarifying question or run the reproduction; a maintainer makes the merge decision.

## Where things live

- **Start here:** [ARCHITECTURE.md](ARCHITECTURE.md) maps the packages, the request path, and where to
  add a command, route, migration, adapter, skill, context pack or scenario.
  [docs/as-built/arteries.md](docs/as-built/arteries.md) lists the areas where a small change has a
  large effect; if your change touches one, read it first.
- **Using a coding agent?** Claude Code and Codex load the repository's `developing-openrig` skill
  when they work in this checkout (`.claude/skills/` and `.agents/skills/`). It points at the maps
  above and at what to run before you push.
- **Want a team of agents on it?** [Workshop](https://github.com/mvschwarz/openrig-world/tree/main/rigs/workshop)
  is a four-seat OpenRig team that works in a clone of this repository: a lead that scopes your goal and
  hands it on, a builder, a QA seat and a reviewer, on Claude Code and Codex by default. In an OpenRig
  clone its seats also load the `developing-openrig` skill. Its README says what you need first, how to
  keep OpenRig's local setup files out of your commits, and how to install it ("Run it"). Its seats run with
  permission prompts off, so read its "Permissions" section before you start.
- Repository reference: `docs/reference/`; user documentation: [openrig.dev/docs](https://openrig.dev/docs).
- Skills: `packages/daemon/specs/agents/shared/skills/`, plugin skills under
  `packages/daemon/assets/plugins/`, and `skills/_canonical/`; static context-pack sources:
  `packages/daemon/context-packs-src/`.
  Generated packs live in `packages/daemon/context-packs/` and are not hand-edited or committed.
- Releases: [GitHub Releases](https://github.com/mvschwarz/openrig/releases) and npm `@openrig/cli`.
