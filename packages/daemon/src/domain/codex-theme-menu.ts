/** Codex's theme picker (`/theme`, as drawn by 0.171.0, in its wide and narrow forms), open now at the bottom of the pane. A positive reading establishes a dialog
 * for the native send guard, never permission to answer or cancel it: typed text goes into its filter, and an Enter there selects the
 * highlighted theme, so a wake typed into it is never the agent receiving it. Its filter line holds the placeholder or whatever was
 * typed there, so it isn't read. A later composer, quoted or fenced text, a partial menu or an unknown footer is not this surface. */
const CODEX_THEME_FOOTER = "enter select · esc back";
const CODEX_THEME_HEADER = "Select Syntax Theme";

export function currentCodexThemePicker(pane: string): string | null {
  const lines = pane.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.at(-1) !== CODEX_THEME_FOOTER) return null;
  const header = lines.lastIndexOf(CODEX_THEME_HEADER);
  // The line under the header is one of two (theme_picker.rs): the themes folder's sentence, or, where that doesn't fit the pane or the
  // folder isn't under ~, the live-preview hint.
  const sub = lines[header + 1] ?? "";
  if (header < 0 || !(sub.startsWith("Custom .tmTheme files can be added to the ") || sub === "Move up/down to live preview themes")) return null;
  // Between its filter line and the footer: the theme rows (at most one highlighted with ›, none when the filter matches nothing) and
  // the preview. No composer below the header: a later `›` prompt with text after the footer would have ended the pane elsewhere.
  const body = lines.slice(header + 3, -1);
  if (body.filter(line => /^›\s+\S/.test(line)).length > 1) return null;
  return lines[header]!;
}
