# Installing OpenRig and offering the openrig plugin: the cases

SKILL.md step 1 has the install's short version, and step 2 the plugin offer's. This file has the details, app by app.

<!-- Moved verbatim from SKILL.md (main 261ff94a, lines 126-145, 146-217) when the skill was distilled into principles. "Step N" means SKILL.md's step N; "above" and "below" mean the same section as it stood there. -->

- **Check first:** `rig --version`. If it prints a version, run `rig doctor`; when its `rig_login_shell` row warns, give
  the person its Fix. Then go on to SKILL.md step 2; the plugin is offered after its handover (below), except in Codex, where it
  comes earlier, with the config writes.
- **What it needs:** macOS or Linux, Node.js 22 or 24, tmux, and Claude Code or Codex signed in. Check only what's
  missing: `node --version`, `tmux -V`, `claude auth status` or `codex login status`.
- **A check that needs the network** (`gh auth status`, a registry or other fetch) can fail falsely in a sandbox without
  network access, such as Codex's default one. Re-run that one command with network access before you tell the person
  to sign in again or fix anything.
- **Install:** `npm install -g @openrig/cli`, then `rig setup --providers codex` (or `claude`, or `both`: the harness
  the person uses). If the global install fails because npm's global prefix isn't writable (often a system Node with
  prefix `/usr`), first point npm's prefix at a folder the person owns whose `bin` is on their login PATH, for example
  `npm config set prefix ~/.local` when `~/.local/bin` is on it; say first that this changes their npm settings, and
  their shell profile if `~/.local/bin` isn't on the login PATH. If they use a Node version manager such as nvm,
  install with its Node instead; nvm refuses an npm `prefix` setting. Install inside the project only if neither is
  possible, or the person chooses it after hearing what it costs ([writes-and-scope.md](writes-and-scope.md)): Codex
  seats can then report `rig: command not found`. Setting and checking the login PATH: "Before you
  start" in `rig context get reference/getting-started.md#before-you-start` when that command can retrieve it (it needs
  OpenRig's daemon running and doesn't start it), or otherwise the same section on OpenRig's site:
  https://openrig.dev/docs/setup-reference#before-you-start. Setup
  checks Node, tmux and the logins. It installs tmux (with Homebrew, when present) or the chosen harness (with npm) if
  either is missing, installs Herdr for the OpenRig view unless they decline it (`--no-herdr`), and adds an OpenRig
  block to `~/.tmux.conf`, so say all of that first, in one message with the CLI install itself, before you run
  either (SKILL.md step 1 has the words). It doesn't start the daemon. Then `rig doctor`. A login it reports
  missing isn't harmless: say which one, and that a team may need it (`starter` runs its reviewer on Codex). Pass it on
  in the handoff so the operator fits the team before anything starts.

- **Then offer the openrig plugin for this app** (once, and once more only as below), unless this app already has it, they've already said no, or they've said not to ask about it. Say in one clause what it does, so they can decide: it brings the team's questions, seat prompts and results into this conversation by themselves, so they don't have to ask you to check. **Ask it as its own question,
  once you've relayed the person's answers to the operator's first questions after the handover, or, at your first turn
  after the handover, if no question from the operator is waiting then (SKILL.md step 2), in a message of its own: not
  in a list of optional extras, and not together with joining, registering or the operator's questions.** If a
  question you've already put to the person is open then, wait for their reply and relay it; then make the offer your
  very next message, alone, ahead of any seat prompts that came in meanwhile, which you relay right after it. Outside Codex, never ask it before that handover. In Codex it comes earlier, with the shared config writes before
  Codex seats start, and at this point only if that moment passed without it (**Codex** below). Outside Codex, never
  ask it in the same dialog as any other choice: a message that lists several choices, numbered or not, counts as one
  dialog, so the offer is the only choice in its message. In Codex it shares a message at two points only: after the
  launch question, with the config writes ([writes-and-scope.md](writes-and-scope.md)), and last in a reply that relays
  seat prompts (below). At both it's its own question, and only a reply that clearly answers it counts. If your app asks with a choice
  dialog, give it a dialog of its own and list installing it first, since a dialog marks its first option; the person
  can still say no.
  **In Codex, ask it in your reply as one plain question, and end your turn to wait.** Because that ends your turn,
  relay any seat prompts that came in meanwhile first, in the same reply, and put the offer last, as its own question:
  that's the exception here to a message of its own with no other choice in it, so they don't wait for the person's
  next message. A bare yes to
  that reply isn't a yes to the plugin: ask it once more, alone, unless they said "don't ask about the plugin",
  "don't ask again" or "ask once". If so, skip the follow-up; the unanswered plugin question is neither permission
  to install nor a denial. Don't use a question tool for it:
  Codex can keep that question in a list of pending questions the person may never open (seen with Codex 0.171). And
  don't let an approval prompt stand in for it: approving the install command isn't their answer to the offer, so run
  the command only after they answer.
  **Before you offer it, check that `rig` resolves:** `command -v rig`, and the `rig_login_shell` row of the `rig doctor`
  you ran above. The plugin's hooks and its MCP server run an executable `OPENRIG_RIG_BIN` first, else the `rig` on PATH, else
  the project's own `node_modules/.bin/rig`, else the first on a login shell's PATH. If OpenRig is installed only inside
  the project (`command -v rig` prints nothing, and that row says a login shell doesn't find it either), say in the offer
  that the plugin finds it only in sessions started in this project, or first recommend an install every session finds
  (the global install above). Your shell isn't an app's: an app started outside a terminal, such as Claude Desktop's Code
  tab, finds `rig` through a login shell, which is the lookup that row checks (setup's end lists it when it warns); when
  it warns, give the person its Fix before the offer.
  Bundled, it reads as skippable, and the person can't tell what they'd lose. Before running anything, tell the person in
  plain words what it adds, what it doesn't do, what happens without it, and that it's their choice: the skill's step 2
  ([SKILL.md](../SKILL.md)) has the words.

  On their yes, use the commands below, with `<plugins>` from this install. The plugin's README
  (`<plugins>/openrig/README.md`) has more detail, but its `$(npm root -g)` path fits only an npm global install. This route uses the `rig` CLI, so leave out the README's
  seat setting and `codex mcp add`: they're for the plugin's MCP tools. On no, install nothing. Unless they said
  "don't ask about the plugin", "don't ask again" or "ask once", offer it once more,
  only when the team's first question reaches the person through your own check, once their answer to it is recorded:
  say the plugin would have brought it here by itself (in Claude Code, within two hours of a turn here; in an older
  Codex, such as 0.162.1, at their next message), and that the choice is still theirs. After a second no, don't offer
  it again. After a setup they limited, a no isn't asked again: [writes-and-scope.md](writes-and-scope.md) says what to
  tell them instead.
  - **First find the plugins folder of the OpenRig you're using:** the `rig doctor` you ran in step 1 names it. Its
    `daemon_dist` row says "Daemon dist found at `<folder>`", and the plugins folder is `<folder>/assets/plugins`: the
    package behind the `rig` that ran it, wherever it was installed (for a project's own `rig`, run `doctor` through
    that `rig`). Not `npm root -g`: that's npm's global folder now, which needn't hold this install. Check that the
    folder has `openrig/.claude-plugin/marketplace.json`, write it out in full where the commands below say
    `<plugins>`, and don't install another copy to fit the path.
  - **Claude Code 2.1.275 or later** (`claude --version`): on their yes, give them one command to type in this
    conversation, with the folder written out in full: `/plugin install openrig --marketplace <plugins>/openrig`. You
    can't run it for them. Say what its screens ask, and leave each choice to them:
    - it shows the folder and asks to add it as a marketplace (`y` adds it);
    - it shows the plugin and asks where to install it: "Install for you" adds it to every session of this app on
      this computer, project adds it for everyone who works in this repository (through its shared settings), and
      local adds it for them in this repository only;
    - it may show the plugin's "OpenRig seat" option: that's the seat for its MCP tools, which this route leaves
      empty, so they can choose Save as it is.

    Its last line is the result, such as "Installed openrig. Plugin is now active.", or what to do next: if it says to
    run `/reload-plugins`, ask for that as its own short request. A no or a cancel installs nothing. The command doesn't
    start a turn for you, so ask them to send any message once it's done, such as "done", then check (below).
    They can type it while you're working: Claude Code queues a command until your turn ends. Until its result shows
    here or they say not now, end each message you send them with the command, relays included, since the team's
    prompts can push it off their screen; never hold a relay for it.
    If it says `Marketplace "openrig-app" is already added from a different source`, an earlier install added the
    plugin from another folder, and Claude Code kept that one and installed nothing. Tell them, and ask which source
    to use before changing anything. To keep the one they have, they type `/plugin install openrig@openrig-app`. To use
    this install's folder, they type `/plugin marketplace remove openrig-app` (it also removes the plugin installed
    from it), then the command again. The shell install below meets the same conflict, with
    `claude plugin install openrig@openrig-app` and `claude plugin marketplace remove openrig-app` as its two answers.
    If you can't tell the version (`claude --version` reports the `claude` on your `PATH`, which needn't be the app
    you're in), or the command's result is any other error rather than a result (an older Claude Code that doesn't
    know `--marketplace`, say), use the shell install below, and tell the person which way you're using.
  - **An older Claude Code, a version you can't tell, a native command that answered with an error, a space in the
    folder's path, or an app without `/plugin`** (in a session the command can't take a path with spaces, and quoting
    doesn't change that): on their yes, run the two commands yourself:
    `claude plugin marketplace add "<plugins>/openrig"`, then
    `claude plugin install openrig@openrig-app`. If they already chose where to install it on Claude Code's screens
    before the command failed, keep that choice: add `--scope user`, `--scope project` or `--scope local` to match.
    If your app refuses that run (Claude Code's auto mode can refuse a plugin install), tell them what it refused and
    why, and let them choose: add the plugin themselves on their app's own plugin screen, if it has one (in Claude Code,
    `/plugin`: its **Marketplaces** tab adds the folder `<plugins>/openrig`, then they install `openrig` from it), or
    leave it out for now: then the team's questions reach you only through the running wait (SKILL.md step 2), when
    your app wakes you as it ends, and otherwise at your check each turn. Don't retry it another way. If they leave it
    out, skip the reload and the active check below and go on with the wait and those checks. The shell install reports one option not yet set: that's the seat for the MCP tools,
    which this route leaves blank, so don't ask the person to set it. **Installed this way, the plugin does nothing in
    this conversation until the person types `/reload-plugins`** (you can't run it) or starts a new session. Ask for the
    reload: it keeps this conversation, and the hooks wake only the conversation that handed the work over.
    - **Make the reload its own short request, and wait for it.** Put nothing else to read or decide in that message,
      for example: "One step left: please type `/reload-plugins`, then send me any message, such as "done", so I can
      check the plugin is on." The command doesn't reach you, so their message is your cue.
  - **Then check that it's active,** either way: you now have the plugin's MCP tools (`mcp__plugin_openrig_…`, such as
    `rig_whoami` and `rig_queue_create`; where your tools load on demand, search them for `rig_whoami`). If they're
    there, tell the person it's on.
  - **If they aren't there:** when your tool search says the `plugin:openrig:openrig` server failed to connect, the
    plugin did load, so don't ask again: say its tools didn't start, and check that `rig` resolves (above). Otherwise
    say plainly that the plugin isn't active yet, so the team's questions come in only through the running wait (SKILL.md
    step 2), or at your check each turn. If what's missing is the reload or their message, ask for it once more, the same
    way; after a native command that answered with an error, use the shell install instead of asking for the command
    again, unless the shell install was refused (above). If it's still not active after that, say so
    and check at each turn (SKILL.md step 2).
  - **Active means the plugin loaded,** not that a question from the team has arrived: keep the wait running while
    work is open (SKILL.md step 2).
  - **Codex:** the offer comes with the shared Codex config writes you name before Codex seats first start
    ([writes-and-scope.md](writes-and-scope.md)). Make it at the point above only if that moment has passed without it.
    Before you run anything, read the selected config (`$CODEX_HOME/config.toml`, else `~/.codex/config.toml`). If
    `[plugins."openrig@openrig-app"]` there has `enabled = false`, the plugin is off by the person's own choice: say so,
    and install nothing unless they now ask for it, because `codex plugin add` sets it back to `enabled = true`.
    On their yes: `codex plugin marketplace add "<plugins>/openrig-codex"`, then `codex plugin add openrig@openrig-app`.
    - **What they write:** `[marketplaces.openrig-app]` (this folder, as a local source) and `[plugins."openrig@openrig-app"]`
      with `enabled = true` in that file, and a copy of the plugin under `plugins/cache/openrig-app` in that Codex home.
      Run again, they change nothing.
    - **No plugin command:** if `codex plugin --help` has no such command, this Codex can't take the plugin. Say so, and
      check at each turn.
    - **A source conflict:** if Codex answers `marketplace 'openrig-app' is already added from a different source`, an
      earlier install added it from another folder (the `openrig` one, say) and nothing changed. Read that folder in
      `[marketplaces.openrig-app]` of the same config, tell them, and ask which to use before changing anything. If it's
      an `openrig` folder rather than `openrig-codex`, say first that Codex reads that folder's root `plugin.json` and
      runs no hooks from it (the plugin's README says so for Codex 0.171), so the team's questions won't come in by
      themselves. To keep theirs, run only `codex plugin add openrig@openrig-app`; kept from an `openrig` folder, check
      at each turn, don't say the hooks will run, and skip the resume step below, which would activate nothing. To use this install's folder, run `codex plugin marketplace remove
      openrig-app` (it leaves the plugin's entry in place), then both commands again.
    - **Versions:** these commands and `codex resume <id>` behave the same in Codex 0.162.1, 0.171.0 and 0.174.0.

    Codex runs hooks outside its sandbox. So when it next starts this conversation, it shows "Hooks need review" for the
    plugin's two hooks (session start and end), with "Review hooks", "Trust all and continue" and "Continue without
    trusting (hooks won't run)". The choice is theirs, so don't answer it for them. Untrusted, the hooks don't run, and
    Codex asks again after the plugin changes. They load when a Codex session starts, so they don't run in this
    conversation yet: never say the install made it active here. They wake only the conversation that handed the work
    over. The team's Codex seats don't load this plugin: each OpenRig launch turns `openrig@openrig-app` off for that
    seat's own process, with nothing written, so this review isn't theirs to answer. That takes Codex 0.151.0 or later,
    and no managed Codex config turning the plugin on (it outranks launch flags); otherwise a seat may show the same
    review, "Continue without trusting" keeps that seat working, and the launch says so.
    A Codex whose `codex queue` has no `--resume` (0.162.1, say) gets the team's tasks only at the chat's next turn, and
    the hooks say so once in the chat: then tell the person the team's questions wait until they next write here, and
    offer the upgrade (Codex 0.171.0 starts the turn by itself).
    Unless they kept an `openrig` folder (above), offer the step that keeps this conversation, as its own short request
    soon after the install: before the handover if it hasn't happened yet, since the team's first questions follow it. They exit Codex, run `codex resume <id>` with this
    conversation's id, and trust the hooks when Codex asks. Give them the exact command, `codex resume <id>` (the id is
    `$CODEX_SESSION_ID` in your shell; `--last` can pick a newer session), with nothing in front of it when the defaults
    find this install: the hooks use the home in `OPENRIG_HOME`, else `~/.openrig`, and find `rig` at `OPENRIG_RIG_BIN`,
    on `PATH` (the app's or a login shell's), in `node_modules/.bin` of the folder Codex runs in, or as that home records
    it. Only when this install's home or `rig` isn't found that way (OpenRig inside the project with its own home folder,
    say), put both in front, each path shell-quoted, and say why:
    `OPENRIG_HOME='<its home>' OPENRIG_RIG_BIN='<its rig>' codex resume <id>`. In that case only, tell them the
    `codex resume <id>` that Codex's own exit message shows has no prefix, so it won't bring the team's replies here: they use yours. Its "Disconnected from this task" line is normal on exit, not a failure. Once back, they send any
    message: the hooks start with its first turn. Codex's background server (on by default in Codex 0.171.0) keeps the
    environment it started with, so if one was already running before this install, the hooks may not get these two
    values, and the team's results may not come back here by themselves: say so, and that you'll check when they next
    write to you. Don't stop or restart their Codex server. A new chat (`/new`) or a new session is a different conversation,
    which the hooks don't wake for work handed over here. If they'd rather not, or they don't trust the hooks, say
    that the team's questions won't arrive here by themselves, and check at each turn (step 2); they can review the
    hooks later with `/hooks`, then resume. A team seat's own hook-review prompt is about that seat: their answer
    there doesn't change how the team reaches them here.
  - **Any other app** (OMP, for one): there's no wake there. Say so plainly, skip the plugin, and check at each turn
    (step 2).
