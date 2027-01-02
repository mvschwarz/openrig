/** Claude Code's settings panel (/config), as 2.1.330 draws it, open now: its key-hint footer is the pane's last row (above
 *  OpenRig's named seat rule), and its tab row sits under a rule above that. The panel replaces Claude's input box and draws
 *  its own search field, which takes typed text, and opening it fires no hook. This establishes a dialog for the send guard,
 *  never permission to close it. A reply quoting the panel has Claude's input box below it, so the footer isn't the last row. */
export function currentClaudeSettingsPanel(pane: string): string | null {
  const raw = pane.split(/\r?\n/).map(line => line.trimEnd()).filter(line => line.trim().length > 0);
  const lines = raw.map(line => line.trim());
  if (/^─{3,} [\w.-]+@[\w.-]+ ─+$/.test(lines.at(-1) ?? "")) { lines.pop(); raw.pop(); }
  // In its list ("Esc to go back") and while its search field holds text ("Esc to clear").
  if (!/^↓ to navigate · ↑ to switch tabs · Esc to (?:go back|clear)$/.test(lines.at(-1) ?? "")) return null;
  let tabs = lines.length - 2;
  while (tabs >= 0 && !/^Settings\s+Status\s+Config\s+Usage(?:\s+Stats)?$/.test(lines[tabs]!)) tabs--;
  if (tabs < 1 || !/^─{3,}$/.test(lines[tabs - 1]!)) return null;
  // Nothing between the tabs and the footer is Claude's own input box, whose prompt starts its row. The panel's list marks its
  // selected setting with an indented pointer.
  if (raw.slice(tabs + 1, -1).some(line => /^❯(?:\s|$)/.test(line))) return null;
  return "Claude settings panel";
}
