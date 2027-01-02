# Codex 0.177.3 frames at 120x40, native Windows

Captured on Windows 11 on 2026-12-18 from Codex 0.177.3 (model `GPT-6.3-Astra`, a fresh session in an empty git
repository) running in a psmux 3.4.0 pane of 120x40 with a pwsh shell, on a private psmux server with no OpenRig daemon.

- Codex 0.177.3 draws its input box between two full-width rules (`─`), the layout #5213 reported for 0.179. The closing
  rule stands where 0.160.0 and 0.171.0 leave a blank row between the box and the footer. Each frame also names the
  version (`>_ OpenAI Codex (v0.177.3)`, `Update available! 0.177.3 -> 0.179.0`), so each read `unrecognized` until
  0.177.3 was a recorded version.
- `idle`: the empty box. Its hint row is the shortcuts row with the warning at the end.
- `staged-short`, `staged-envelope`, `staged-wrapped`, `submit-staged`: `texts/short.txt`, `envelope.txt`, `wrapped.txt`
  and `submit.txt`, each pasted with `load-buffer` then `paste-buffer -d -r -p`, and never submitted. While the box
  holds text the hint row is the warning alone.
  `staged-wrapped` takes three box rows.
- `staged-large-collapsed`: `texts/large.txt` pasted the same way; Codex collapses it to `[Pasted Content 6770 chars]`.
- `cleared-without-enter`: the box cleared with C-c, never submitted.
- `after-enter-0.4s`, `after-enter-1s`, `after-enter-15s`: `submit-staged` after one Enter (`send-keys Enter`): the turn
  running ("Working") above an empty box, then finished.
- Each frame is kept as `.raw` (`capture-pane -p`) and `.J` (`-p -J`). `idle` also has `.styled` (`-p -e`), where Codex
  draws its placeholder faint, and the cursor (`cursor_x|cursor_y|pane_width|pane_height`) in `.cursor.txt`.
- An OpenRig seat's staged frame on the same Codex drew no hint row under the status line; the tests cover that by
  editing `staged-short`.
- `sent-envelope-before`, `sent-envelope-0.5s` (`-p -J` only): `texts/sent-envelope.txt`, an OpenRig message, before it and
  0.5 s after Enter. Codex draws a sent message as Markdown: the envelope's `---` rows turn its header and a one-paragraph
  body into headings (`› ## From: …`).
