// What an agent waiting at a permission prompt asks to run, from Core's own reading of its screen (node.agentActivity):
// a Codex approval reads "Would you like to run the following command? $ <the command's first line>" (pane_heuristic, at most 300
// characters). A Claude prompt is read from its hooks, which deliberately carry no command (only the tool's name), so it has none here.
// null when there's no command to show; Needs you then keeps its general line.
const CODEX = /^Would you like to run the following command\?\s*\$\s*(\S[^\n]*)/;

/** @param {any} node a Core node (/api/rigs/<id>/nodes) @returns {string | null} */
export function promptCommandOf(node) {
  const a = node?.agentActivity;
  // The sample itself must still say it needs input: a left-over permission_prompt reading never names a command.
  if (!a || typeof a !== "object" || a.state !== "needs_input" || a.reason !== "permission_prompt" || typeof a.evidence !== "string") return null;
  const m = CODEX.exec(a.evidence.trim());
  const cmd = m ? m[1].trim().slice(0, 300) : "";
  return cmd || null;
}

// A Claude prompt (Core's contract): the relay carries only a constant descriptor, never raw input. For Bash it names a program from
// a short known list, "Bash: npm [arguments hidden]"; anything else is "Bash: details withheld". The card says
// "<agent> asks to run an `npm` command": never "asks to run `npm`", which would read as if npm alone were the command.
const CLAUDE = /^Bash: ([a-z][a-z0-9._+-]{0,40}) \[arguments hidden\]$/;

/** The program a Claude prompt names (only the program, its arguments hidden), or null. @param {any} node @returns {string | null} */
export function promptProgramOf(node) {
  const a = node?.agentActivity;
  if (!a || typeof a !== "object" || a.state !== "needs_input" || a.reason !== "permission_prompt" || typeof a.evidence !== "string") return null;
  return CLAUDE.exec(a.evidence.trim())?.[1] ?? null;
}
