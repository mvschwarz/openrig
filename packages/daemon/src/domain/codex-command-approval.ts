import { oneHighlightedChoice } from "./native-model-picker.js";

/** Codex's own command approval, open now at the bottom of the pane: Codex asks whether to run a command outside its
 *  sandbox (as drawn by 0.171.0). It's a permission question, not a choice such as a usage-limit menu: Enter there runs
 *  the highlighted answer. A later composer, an answered approval in the history above it or a partial dialog isn't this
 *  surface. The evidence names the command. */
const CODEX_APPROVAL_HEADER = "Would you like to run the following command?";
const CODEX_APPROVAL_FOOTER = "Press enter to confirm or esc to cancel";

export function currentCodexCommandApproval(pane: string): string | null {
  const lines = pane.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.at(-1) !== CODEX_APPROVAL_FOOTER) return null;
  const header = lines.lastIndexOf(CODEX_APPROVAL_HEADER);
  if (header < 0) return null;
  const body = lines.slice(header + 1, -1);
  const command = body.find(line => line.startsWith("$ "));
  if (!command || !oneHighlightedChoice(body, "›")) return null;
  return `${CODEX_APPROVAL_HEADER} ${command}`.slice(0, 300);
}

/** Whether a prompt reading's evidence is this recognizer's, rather than a question line matched in the history. */
export function isCodexCommandApprovalEvidence(evidence: string | null | undefined): boolean {
  return (evidence ?? "").startsWith(`${CODEX_APPROVAL_HEADER} $ `);
}
