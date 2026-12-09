# Codex 0.171.0 frames at 80x24

Captured on a Linux test machine on 2026-12-03 for #14 on Codex, from a Codex 0.171.0 seat that published OpenRig 0.7.27 launched
(`--no-daemon`, model `gpt-5.1-codex` on a local Responses stand-in), in its own 80x24 pane with no client attached: tmux's
`default-size`, which is what an unattached team seat gets.

- Codex's default status line (model, folder, thread name) doesn't fit 80 columns here, because the thread name is the
  first input's first line ("OpenRig-generated identity context (not a project task): …"). Codex 0.171.0 wraps it onto a
  second row (`codex-rs/tui/src/bottom_pane/status_line.rs` at `rust-v0.171.0`), so the footer is three rows: the status
  line, its wrapped row and the hint row.
- `idle`: the empty composer before the paste.
- `staged-envelope`: OpenRig's message (`texts/envelope-0171.txt`) pasted the way OpenRig pastes it, with the pane's input
  turned off before OpenRig's Enter (a lost Enter, `tmux select-pane -d`). The hint row is the warning alone while the box
  holds text.
- `cleared-without-enter`: the box cleared with C-c, never submitted.
- Each frame is captured three ways: `.raw` (`capture-pane -p`), `.J` (`-p -J`) and `.styled` (`-p -e`), with the cursor
  (`cursor_x|cursor_y|pane_width|pane_height`) in `.cursor.txt`.
