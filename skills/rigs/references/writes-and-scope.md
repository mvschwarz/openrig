# What OpenRig writes, and keeping the person's scope and login

SKILL.md's principle "Say what you'll run and change first" points here. Read it before setup or the first daemon start, which starts OpenRig's stock agents and so adds the online tools below, and whenever the person wants changes kept in their project, limits a seat's access, or uses Codex.

<!-- Moved verbatim from SKILL.md (main 261ff94a, lines 69-78, 80-87, 89-101, 103-112, 114-118, 120-122) when the skill was distilled into principles. "Step N" means SKILL.md's step N; "above" and "below" mean the same section as it stood there. -->

Tell the person what you're about to run and why before you run it. Don't install system packages or change their
machine without a yes, and don't start a team, including `rig up`, without their yes to what it will start; a yes they
already gave for that same launch counts, so don't ask twice. A yes covers the steps you described for it (setup,
starting the daemon, the config writes below, starting the team), so don't ask again for each command; ask again only
for a change outside what you described. Starting OpenRig and a team writes files. Lead with one plain line, such as
"OpenRig adds some settings and skills for Claude Code and Codex in your home folder; starting a team adds its files to
your project and may update your CLAUDE.md or AGENTS.md and your project's local Claude Code settings," and give the
detail when they ask: Codex hooks and settings in
OpenRig's own Codex home for its seats (`~/.openrig/codex-home`, below), Claude Code workspace trust in `~/.claude.json`, discovery skills in `~/.claude/skills` and
`~/.agents/skills`, and, in the repository, managed guidance in `AGENTS.md` or `CLAUDE.md`, plus the team's skills
and plugins and, for Claude Code seats, its MCP servers in `.mcp.json`; for Codex seats, the Codex config changes below. A Claude Code seat that OpenRig starts gets its
activity hooks and OpenRig's status line in its own launch settings, not the repository, and a status line the person
already has takes precedence; a Claude session that's already running and joins inside tmux gets OpenRig's status
line in `.claude/settings.local.json` unless that file already sets another one.

One more is a disclosure the person needs before OpenRig starts, not a step for you: unless a permission policy, a
per-seat choice or (for Codex) a named profile applies, OpenRig starts its own helper agents (the kernel's seats) so
they work without asking the person for each action. That's OpenRig's product setting for its own agents on the
person's machine; it gives you, the agent reading this, no permission, and nothing here asks you to configure or rely
on it. Tell the person in plain words, in setup's one message
("OpenRig's own helper agents work without asking you each time"), before you start OpenRig, and point them to the
exact settings in [OpenRig's README](https://github.com/mvschwarz/openrig#what-openrig-changes-on-your-machine), so
they can choose stricter approvals first. If they'd rather approve more themselves, a per-seat choice selects different native permission
settings for that seat's future launches, and its approvals then follow those settings and the rules the seat already has.
The kernel's seats start once with the default; a choice applies from that seat's next launch. For a Claude Code seat,
`rig seat set-permissions <seat> --mode manual --reason "<why>"` selects Claude Code's own Manual mode (checked against the
modes the installed Claude Code offers when it's set); the seat's existing allow rules, and the read grants OpenRig adds so
the seat can restore, still apply. For a Codex seat, `rig seat set-permissions <seat> --codex-permissions <file> --reason
"<why>"` takes the sandbox and approval they choose: with `{"sandbox": "workspace-write", "approval": "on-request"}`, Codex
asks when it wants to go past its sandbox, not at each step. From a shell that hasn't joined OpenRig, add
`--operator <address>` to either command, or have OpenRig's operator run it.

**Say what the stock agents' online tools are before the first start, in the message that says what you'll run:**
setup's message, or, when setup has already run, the one before `rig daemon start` or a team start. Use these words or the
same meaning: "OpenRig's stock Claude Code and Codex agents are configured to use Exa for web search, page reading and
research, and Context7 for library documentation. Claude Code approves these connections in advance and may connect at
startup. When an agent uses a tool, the request it writes goes to that service; that request can include project
information. The settings also apply to your own Claude Code sessions in each folder a seat works in, such as this
project folder for a team, and to Codex sessions using the same Codex configuration, which for new Codex seats is OpenRig's own Codex home, not yours." OpenRig's own helper agents, which
the first daemon start starts, work in a folder of OpenRig's workspace, not the project. It's part of what their yes covers, not another question, so don't ask about it
separately. When you know the team that will start, describe what it actually selects: agents from a custom spec need
not select these servers. Give the detail when they ask: for a Claude Code seat, `.mcp.json` in the seat's folder gets
exa (`https://mcp.exa.ai/mcp`) and context7 (`https://mcp.context7.com/mcp`), and `.claude/settings.local.json` approves
them (`enabledMcpjsonServers`); for a Codex seat, the same two servers go in the Codex config the seats use (below).

**What Codex seats write in their Codex config:** before OpenRig or a team starts Codex seats, name each of these
in plain words, without pasting the config, and say which Codex home they go in. A new Codex seat OpenRig starts uses
OpenRig's own Codex home, `codex-home` in the OpenRig home (`~/.openrig/codex-home`, or `$OPENRIG_HOME/codex-home`),
which their own Codex sessions don't read: its `auth.json` is a link to theirs, so the seats use their sign-in (a link,
not a copy), and it starts with only their sign-in, provider, model, reasoning and permission settings, copied once (a
secret in their chosen provider's settings is copied as written into that config, which only they can read; setup names
the setting, never its value). Setup's list of
runtime config locations says which home it is (`codexSeatHome` in `rig setup --json`). The seats use the person's own
Codex home instead (`$CODEX_HOME/config.toml`, default `~/.codex/config.toml`), which every Codex session using it reads, theirs
included, when they set `CODEX_HOME` for OpenRig, when a seat already lived there before this OpenRig version or selects
a `codex_config_profile`, and when their sign-in can't be shared through a file (a keyring, say); setup and `rig up`
say which seats and why. Either way, OpenRig writes:
- OpenRig's team plugin, `openrig-core@openrig`, from its own `openrig` marketplace: enabled there, with trust for its
  six shipped hooks where no choice of theirs is recorded for them. It's the team's plugin, not the optional openrig
  plugin offered for their conversation (SKILL.md step 2);
- OpenRig's four activity hooks (SessionStart, UserPromptSubmit, Stop and PermissionRequest) with their own trust, and
  Codex's hooks feature turned on (`[features] hooks = true`). If that Codex home already keeps its hooks in `hooks.json`
  (beside `config.toml`), the four hooks go in `hooks.json` instead, while their trust and the feature stay in
  `config.toml`: name both files then;
- each Codex seat's folder, trusted as a Codex workspace;
- the MCP servers OpenRig's stock agents select, exa (`https://mcp.exa.ai/mcp`) and context7
  (`https://mcp.context7.com/mcp`): configured there for those sessions to use, which isn't a record of any call to them;
- **when you are Codex, last in this same message: the optional openrig plugin question** ("When you are Codex", below). A
  writes message from Codex without it isn't finished. Leave it out only when their config already has
  `[plugins."openrig@openrig-app"]` or they've already answered it or said not to ask about the plugin.

*Example, from Codex:* "Before the team's Codex seats start, OpenRig writes these to its own Codex home for them,
`~/.openrig/codex-home` (your `~/.codex/config.toml` isn't changed for them; they use your sign-in through a link): [the
writes above, in plain words]. OK to go ahead? Separately: do you also want the optional openrig plugin for this conversation
(`openrig@openrig-app`, not the team's `openrig-core@openrig`)? It would bring the team's questions and result in here
between turns (on a Codex whose `codex queue` has `--resume`, such as 0.171.0; 0.162.1 still holds them until you next
write); without it they wait until you next write. It adds its marketplace and plugin entry to your own Codex config
(`~/.codex/config.toml`) and a copy of the plugin under `plugins/cache` there, and it works after you exit and resume this
conversation and trust its two hooks.
OpenRig's own seats leave it out, so its review stays here (Codex 0.151.0 or later, unless a managed Codex config turns it on)."

With OpenRig's Codex hooks turned off (`runtime.codex.hooks_enabled` false), the hooks and the team plugin aren't added;
the workspace trust and the MCP servers still are. A yes that covered these same writes counts. A yes to "plugin and
hooks" alone didn't cover the workspace trust or the MCP servers: name them before you start, and don't describe that
yes as covering them. OpenRig's reply to your next `rig queue create` or `rig queue update` from this conversation (a close, note or
park included) says what it actually changed there: tell them. When a config it changed has no entry for the optional openrig plugin, that reply also asks you, from Codex, to offer it, unless you already have; a handover's reply doesn't carry it.
No such line isn't evidence that nothing changed: the record is held in the running daemon until the first queue write
from a conversation takes it (a task it creates, or any update, a note or park included), and a daemon restart before
then loses it.

**When you are Codex, ask about the optional openrig plugin in that same message.** It's a separate choice, not one of the
team's writes. A project-only request or caution about settings doesn't answer this question. Ask even if you think
they'll decline: "I'll leave it uninstalled unless requested" isn't an offer they can answer. If they already said
no to the plugin, even unprompted, keep that answer. "Don't ask me about the plugin" suppresses this offer and
all reminders, even if said before the first offer; it is not permission to install. "Don't ask again" or
"ask once" also rules out a later reminder. When an offer is still due, say:
- what it adds: the team's questions and its result come into this conversation. With a Codex whose `codex queue` has
  `--resume` (0.171.0 does), they come in by themselves; an older Codex, such as 0.162.1, still holds them until
  their next message here, so offer the upgrade with it. Without the plugin, nothing wakes you between turns, so a
  question the team sends while they're away waits until they next write;
- both plugins by their ids: this one is `openrig@openrig-app`, for this conversation; the team's is
  `openrig-core@openrig`, which OpenRig adds for its seats whatever they choose here;
- what it writes, in their own Codex config (`CODEX_HOME/config.toml`, default `~/.codex/config.toml`): the `openrig-app`
  marketplace and the `openrig@openrig-app` entry (`enabled = true`), plus a copy of the plugin under `plugins/cache` in
  that Codex home. When Codex next starts this conversation, it asks
  them to trust the plugin's two hooks;
- what it means for the team's seats: OpenRig's Codex seats leave `openrig@openrig-app` out of their own launch (a launch
  flag; nothing is written), so its hook review comes up where they use it, in this conversation. The flag has no effect
  on a Codex older than 0.151.0, or where Codex's managed config (`managed_config.toml`) turns the plugin on, since that
  outranks launch flags: a Codex seat started from this Codex home may then stop at Codex's "Hooks need review" for the
  plugin's two hooks, and the choice there is theirs ("Continue without trusting" keeps the seat working). A launch says
  so when it sees either, or when it can't read a config file or the Codex version;
- that it works here only after one more step: they exit Codex and resume this same conversation
  ([install-and-plugin.md](install-and-plugin.md)).

Ask it as its own question after what the launch asks, for example "Separately: do you also want the openrig plugin for
this conversation?" A yes to the launch, to the team's writes or to `openrig-core` isn't a yes to it. A reply that
clearly answers it ("yes to both", "and the plugin too") counts, with no second confirmation. A bare "yes", or one that
answers only the launch, doesn't: go on with the launch they approved, and ask about the plugin once more, alone, in
your next message, unless they said "don't ask about the plugin", "don't ask again" or "ask once". In that case,
skip the follow-up: the unanswered plugin question is neither permission to install nor a denial. Keep a no or a condition as they said it. If the config already has `[plugins."openrig@openrig-app"]`
with `enabled = false`, it's off by their own choice: say so, and don't run the install unless they now ask for it.
Before you run it then, say that `codex plugin add` turns that entry back on. Never add it without their answer, on a team or headless launch included. This placement is for Codex only:
in Claude Code, the offer stays at its point in SKILL.md step 2.

**Asked first, or kept inside: two different answers.** "Ask before you touch anything outside my project" is an
approval rule: ask for each write outside it, the user-prefix install included ([install-and-plugin.md](install-and-plugin.md)),
and go on as they answer. Keeping OpenRig itself inside the project is a choice only they make, once you've said what
it costs: Codex seats can report `rig: command not found`, and the plugin's hooks find that `rig` by themselves only on
the app's or its login shell's `PATH`, in the project's own `node_modules` or as OpenRig's home records it; anywhere else (its own folder and home inside the
project, say), the person needs the full resume command. Offer the install every session finds first; if they still
choose the project, install it there.

**If they want changes kept inside their project:** before setup or the first daemon/kernel start, name the Codex
config path the seats use (OpenRig's own `~/.openrig/codex-home/config.toml` for new seats, or their
`CODEX_HOME/config.toml`, default `~/.codex/config.toml`, when setup says the seats share it) and explain the independent writes.
Setup adds `~/.tmux.conf`; Codex seat startup adds workspace trust and any declared config fragments, including MCP,
even when setup was skipped or `runtime.codex.hooks_enabled` is false. That setting controls hooks, not all config
writes. These settings reach their other sessions only when the seats use the person's own Codex home. Reuse a yes that already covered
these writes; an explicit project-only request doesn't cover them. If they decline, don't launch that same path or
remove the writes afterwards as a substitute for consent. Explain that setup has no project-only mode. A git worktree
or project `.codex/config.toml` doesn't redirect these writes.

**If they choose Codex hooks off:** with the intended `OPENRIG_HOME` selected, run
`rig config set runtime.codex.hooks_enabled false` before the first daemon start.
That records the choice for later commands and launches in this instance. A one-command
`OPENRIG_RUNTIME_CODEX_HOOKS_ENABLED=false` prefix applies only to that process and
a daemon it starts; a later `rig config get runtime.codex.hooks_enabled` without
the prefix reads the file or default. Add `--with-source` to see whether that CLI
process used its environment, the file or the default; it doesn't query the running
daemon's effective value. Hooks off still leaves the independent writes above.

**If they limit the network or OpenRig's writes, or want the MCP servers off:** keep to the changes they approved.
Don't edit OpenRig's installed files to change how it behaves: an edit they declined stays declined, and a later edit
to the same files is that same edit, not a settings change. To keep
exa and context7 off, Codex's own setting is a whole entry of theirs, with the server's `url` and `enabled = false`, in
the same config, outside OpenRig's managed block (the lines between `# BEGIN OPENRIG MANAGED CODEX CONFIG FRAGMENT` and
its `# END` line):

```toml
[mcp_servers.exa]
url = "https://mcp.exa.ai/mcp"
enabled = false

[mcp_servers.context7]
url = "https://mcp.context7.com/mcp"
enabled = false
```

Keep the `url` line. Codex needs exactly one of `url` or `command` in every `[mcp_servers.<name>]` table: one with only
`enabled = false` is an invalid configuration, and Codex refuses to start or take a turn with it ("invalid transport",
naming the line in `config.toml`), the person's own conversation included. If a Codex seat has already started, that
managed block may hold OpenRig's own `[mcp_servers.exa]` or `[mcp_servers.context7]`: take that table out of the block
in the same edit that adds theirs, because TOML doesn't allow a table twice and Codex would refuse the whole file. Don't
put theirs inside the block either: OpenRig rewrites the block at the next Codex seat start. With a table of theirs
there, OpenRig doesn't change it or add its own for that server (with both of theirs there, its managed block holds only
its BEGIN and END comment lines), so their entry is all Codex sees. If they remove their entries, the next Codex seat
start adds OpenRig's again. Write only the settings their purpose needs.

**If Codex already rejects the config** (an earlier bare `enabled = false` table, say): this conversation can't repair
it, because Codex rejects the file before you get a turn. Tell the person to fix it outside Codex, in an editor or a
terminal: open the file the error names (`~/.codex/config.toml`, or `config.toml` in their `CODEX_HOME`) and check
every `[mcp_servers.exa]` and `[mcp_servers.context7]` table, not only the one named, because Codex names one problem at
a time:
- **The same table twice** ("duplicate key"): delete OpenRig's copy, the one inside its managed block with only a `url`
  line. If both copies are theirs, keep one.
- **One transport per table, with only that transport's fields** ("invalid transport", or "<field> is not supported
  for stdio" or "for streamable_http", as Codex 0.171.0 words them):
  - A table with a `command` is their own server, run as a command (OpenRig's tables have none): keep `command`,
    `args`, `env`, `env_vars` and `cwd`, and delete `url`, `bearer_token_env_var`, `http_headers`, `env_http_headers`,
    `http_headers_helper`, `oauth`, `oauth_resource` and `auth`.
  - Any other table: keep or add the `url` line above, and delete `args`, `env`, `env_vars` and `cwd`.
  - Delete any `bearer_token` line from either: Codex accepts it in neither. That line holds a credential: they delete
    the whole line in their editor, and
    you never need its value, so don't ask for it, the line or the file's contents, and don't print or copy it.
- **A table of theirs inside OpenRig's managed block** (one with `enabled = false` or a `command`): move it, whole,
  below the block's `# END` line, or OpenRig's next Codex seat start replaces it and turns the server back on.

Keep `enabled = false` and their other settings. Or delete their tables to let OpenRig's entries come back. Then they
start Codex again.

**The optional conversation plugin after a setup they limited:** a limited setup they approved (a Codex config diff with
no plugin or hook entries, say) is neither a yes to the optional openrig plugin for this conversation nor a no to hearing
about it. At the offer's point (in Codex, with the writes you name before Codex seats start, above; otherwise SKILL.md
step 2), make it once, as its own choice, and say:
- when the team's questions reach them without it: while your wait runs, or when you read the queue in a turn. In Codex
  nothing wakes you between turns, so a question the team sends while they're away waits until they next write;
- what it would write, in the actual file. In Codex, `CODEX_HOME/config.toml` (default `~/.codex/config.toml`) gains the
  `openrig-app` marketplace and the `openrig@openrig-app` entry, and Codex asks them to trust its two hooks. In Claude
  Code, its install adds it at the scope they pick on Claude Code's screen. It isn't the team's `openrig-core` plugin
  (above), and turning the team's hooks off doesn't stop these writes.

A yes that already covered these same writes counts. An explicit no to this plugin or these writes stays a no: say once
what it means for delivery, and don't ask again. If they keep their setup, read the queue in your turns and keep the
wait, and say what that brings in this app: in Claude Code, the running wait wakes this conversation when a task
arrives; in Codex, and in any app whose background wait can't wake it, nothing wakes this conversation between turns,
so a later question waits until they next write; don't enable the plugin, change the team's hooks
setting, their home or their login, or answer Codex's hook trust for them. If they choose it, use the install and resume
steps in [install-and-plugin.md](install-and-plugin.md), and report it active separately from a question actually
arriving through it.

**A seat limited to the project still needs OpenRig:** if the person wants the team's own access limited (for Codex, a
`filesystem` list in place of the default, not `:minimal` alone), each seat sees only what that list names, and
OpenRig adds nothing to it. The seat still has to run `rig` and reach the OpenRig home (`~/.openrig`, or their
`OPENRIG_HOME`): without them it reports `rig: command not found` and can't read its task, ask a question, bring up a
prompt or close its work. Say so before they choose, and include read access to the OpenRig home, the rig install
(the `@openrig/cli` package their `rig` comes from, usually under `npm root -g`) and the folder node runs from (`command -v node`). Keep network access on for the
seat as well (the read-only sandbox never has it): `rig` talks to the OpenRig daemon on this computer, and a Codex
sandbox without network can't reach it (seen on Linux), even with every folder listed. `rig up` and `rig up --plan`
warn, naming what's missing, when a seat's permissions miss any of these, and the team still starts as written. After
the team starts, check from inside one such seat that `rig whoami` returns its full identity from the daemon before you
hand it the goal. Partial offline identity, even with exit status zero, does not prove contact. If it cannot reach the daemon, say
so plainly and let the person choose between more access and a team that can't reach OpenRig. A warning that says read
coverage is unverified is conditional: check `rig whoami` inside the seat before changing a policy that already works.

**Keep their own login:** a team runs on the person's existing login. Its new Codex seats do that from OpenRig's own
Codex home, whose `auth.json` is a link to the person's `~/.codex/auth.json`, so there's nothing to sign in and nothing
copied. A Codex home chosen for the seats is used as it is instead, with the login in it: their `CODEX_HOME` set for
OpenRig, one a seat's `env:` sets, or an account home. For Claude Code, through `~/.claude` or their `CLAUDE_CONFIG_DIR`.
A login switch in OpenRig's own Codex home (`rig auth switch`, `rig provider switch --seat`) keeps that link first and
says how to put it back.
OpenRig makes that home itself: don't make another `CODEX_HOME` or `CLAUDE_CONFIG_DIR` by hand to avoid the writes,
inside the project or anywhere else. A home made by hand has no login, and the team can't start until someone signs
it in. Never copy credentials into a new home or the project: a copied Codex login and the original refresh the same
sign-in and log each other out. A separate home of their own helps only if they already have one that is signed in;
it keeps that home's config, login and sessions together and doesn't relocate `~/.tmux.conf`. To see what OpenRig wrote
in a Codex home, and take out only what's OpenRig's, use `rig runtime-config report` and `rig runtime-config remove`
(it shows the exact change first and keeps a copy of each file; it never runs by itself). If they decline the writes and have no such home, say plainly that the team can't
start here without their yes to the writes or a sign-in they choose to do, and let them choose. Don't offer a route
that needs a new sign-in, or a large download such as a local model, without saying so first. Carry the person's scope
constraint to the operator.

**Codex individual approvals:** explain before installation that even reads may ask repeatedly during setup and
follow-up, separately from the team's permissions. Use plain, separate commands so each request is readable.
The one optional six-command approval offer below still applies; don't enable general network access or broaden
other permission settings to avoid prompts. If approvals for `rig` reads are the problem, the six-command offer is the
fix, not reading OpenRig's database file directly.

When you give the person a file or a command to run in their own terminal, use a path that exists on their side. A
file a sandboxed agent writes under `/tmp` may not exist in the person's terminal (seen with Codex), so put files the
person needs in their project or home folder and name that path.
