# Opening the OpenRig view: where it opens

SKILL.md step 2 has the command and the fallback. This file has where the view opens from each kind of terminal, and the layout.

<!-- Moved verbatim from SKILL.md (main 261ff94a, lines 236-265) when the skill was distilled into principles. "Step N" means SKILL.md's step N; "above" and "below" mean the same section as it stood there. -->

- **Show them OpenRig, the handoff:** once OpenRig is running, open the OpenRig TUI and operator for the person. Say
  you're opening it, then run `rig terminal open saved:kernel --window` on the daemon's desktop. This is the next step
  after installing or starting OpenRig, and the way back whenever they want their agents or OpenRig again. Don't wait
  to be asked or for particular words. If they've said not now, give them that command for later. It opens a view
  itself, using herdr when installed or plain tmux otherwise:
  - **Inside Herdr** (you run in a Herdr pane): it switches the person's Herdr to an `openrig kernel` space, reusing a live
    one. No new window and no macOS prompt; their own spaces stay in the sidebar.
  - **Inside Rex** (you run in a Rex block, or in a tmux started in one): it opens an `openrig kernel` session on the same Rex server and asks the
    Rex app to switch to it. No new window and no macOS prompt. Opening it again adds a numbered session.
  - **In Terminal or Ghostty:** a new tab or window the size of theirs, unless `terminal.macos_app` names another app.
  - **From Claude Desktop, iTerm or VS Code on a Mac:** with `terminal.macos_app` unset, a new Ghostty window when
    supported, otherwise Terminal. Set `rig config set terminal.macos_app iterm2` (or `ghostty` / `terminal`) to open
    that app instead; an explicit choice wins over Ghostty detection.
  - **Whenever the app that opens is not the one you run in** (the cases above, or Terminal or Ghostty with
    `terminal.macos_app` naming another app), tell the person before running it that **Allow is fine** if macOS asks to
    control that app.
    `echo $TERM_PROGRAM $__CFBundleIdentifier $REX_BLOCK` tells you where you run. `herdr`, `rex`, `Apple_Terminal` or
    `ghostty`, or `tmux` with `com.apple.Terminal`, `com.mitchellh.ghostty` or a `REX_BLOCK` value, mean no macOS
    prompt when the chosen app is that host, so don't mention one. `tmux` with anything else (iTerm, VS Code) can prompt,
    so say Allow is fine first.
  - **Layout:** under 120 columns the operator fills the first page; from 120, the dashboard and operator share it. The
    advisor has its own tab or tmux window.

  Then tell the person in a sentence or two where it opened and that the operator is ready for what they want to
  build. Don't list agents or statuses (the TUI shows them), and don't suggest a command for them to type.
  Preserve the current terminal. If OpenRig's notes say it couldn't confirm the view, say so plainly. If it's already
  open, point them to it rather than opening another. Only if the window cannot open, `rig tui --shared` is the
  dashboard-only fallback; explain the failure and help with the chosen fallback. Herdr is visible only in a terminal
  the person can see; switching the shared TUI to `:terminals` does not open one. No and headless/SSH use are valid
  background outcomes. Provider-only `--provider herdr`, `--provider cmux` or `--provider rex` is for a provider that's
  already running, not the first desktop window. Each `cmux` or `rex` open adds a new workspace; `herdr` focuses one
  that still shows the view live, else adds one. `--provider herdr-app` opens
  the view in the herdr-app window you run it in (it adds OpenRig's mods there first). Inside a herdr-app
  terminal, plain `rig terminal open <view>` does the same when that window is answering. `--window` always asks for a
  new desktop window.
