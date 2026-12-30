# Codex 0.179.0 frames from native Windows

`sent-markdown-before` and `sent-markdown-0.5s` were captured on Windows 11 on 2026-12-18 from Codex 0.179.0 in a
120x40 psmux 3.4.0 pane, as the 0.177.3 frames were, with `capture-pane -p -J`.

- `texts/sent-markdown.txt`, an OpenRig message whose body uses Markdown, before it and 0.5 s after Enter. Codex drops
  `**`, backticks and fence rows, and redraws `-` as `•`, a link as `text (url)` and the last `---` as `———`.
