/** Claude's current project MCP approval prompt in a supplied capture, as its heading row, or null. Two prompts are read:
 * the menu for several new servers (currentClaudeMcpMenuForServers) and the prompt for one (currentClaudeMcpServerPrompt).
 * A later composer (including a draft) ends either. */
export function currentClaudeMcpMenu(pane: string): string | null {
  const lines = pane.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  return currentClaudeMcpMenuForServers(lines) ?? currentClaudeMcpServerPrompt(lines);
}

/** The server a current prompt for one new server names, as Claude draws it ("mine", or "mine (from plugin tools)"), or
 *  null for the menu for several servers or a heading whose name wrapped to the next row. */
export function claudeMcpPromptServer(heading: string): string | null {
  return /^New MCP server found in (?:\.mcp\.json|this project):\s+(\S.*)$/.exec(heading)?.[1] ?? null;
}

/** Complete current MCP approval menus. This is not a general checkbox detector: heading, instruction, warning, items and
 * terminal footer must agree. */
function currentClaudeMcpMenuForServers(lines: string[]): string | null {
  const footer = lines.at(-1);
  if (footer !== "Space to select · Enter to confirm · Esc to reject all"
    && footer !== "Space to select · Esc to reject all") return null;
  const header = lines.map(line => /^\d+ new MCP servers found in (?:\.mcp\.json|this project)$/.test(line)).lastIndexOf(true);
  if (header < 0 || lines[header + 1] !== "Select any you wish to enable.") return null;
  const item = /^(?:❯\s+)?\[(?:✔| )\]\s+\S.*$/;
  const firstItem = lines.findIndex((line, i) => i > header + 1 && item.test(line));
  if (firstItem < 0 || lines.slice(header + 2, firstItem).join(" ") !==
    "MCP servers may execute code or access system resources. All tool calls require approval. Learn more in the MCP documentation.") return null;
  const choices = lines.slice(firstItem, -1);
  if (/^(?:❯\s+)?Enable selected$/.test(choices.at(-1) ?? "")) choices.pop();
  if (!choices.length || !choices.every(line => item.test(line))) return null;
  return lines[header]!;
}

// The prompt for one new server, as Claude Code's bundles build it: 2.1.220 and 2.1.316 title it "New MCP server found in
// this project: <name>", 1.0.100 "New MCP server found in .mcp.json: <name>", over the MCP warning and these three choices.
// 2.1.316 draws them without numbers and focuses "Continue without using this MCP server"; 2.1.220 numbers them; 1.0.100
// lists "Use this and all future..." first. Enter picks the focused choice, so it's a choice the person makes.
const SERVER_PROMPT_HEADING = /^New MCP server found in (?:\.mcp\.json|this project):(?:\s+\S.*)?$/;
const SERVER_PROMPT_CHOICES = new Set(["Use this MCP server", "Use this and all future MCP servers in this project",
  "Continue without using this MCP server"]);
const choiceLabel = (line: string) => line.replace(/^[❯›]\s*/, "").replace(/^\d+\.\s+/, "");

/** The prompt for one new server while it's current: its heading, then at most six rows (the warning, wrapped, or a name
 *  that wrapped), then the three choices with exactly one focused, then at most one row: the footer, whose words are
 *  Claude's key hints and vary by version, so they aren't matched. OpenRig's divider with the seat's name may be last.
 *  Anything more below the choices (an input box, a reply quoting the prompt above one, a shell prompt after Claude
 *  exited) means the prompt isn't current. */
function currentClaudeMcpServerPrompt(lines: string[]): string | null {
  const header = lines.map(line => SERVER_PROMPT_HEADING.test(line)).lastIndexOf(true);
  if (header < 0) return null;
  const first = lines.findIndex((line, i) => i > header && SERVER_PROMPT_CHOICES.has(choiceLabel(line)));
  if (first < 0 || first - header - 1 > 6) return null;
  const choices = lines.slice(first, first + SERVER_PROMPT_CHOICES.size);
  if (new Set(choices.map(choiceLabel)).size !== SERVER_PROMPT_CHOICES.size
    || !choices.every(line => SERVER_PROMPT_CHOICES.has(choiceLabel(line)))
    || choices.filter(line => /^[❯›]/.test(line)).length !== 1) return null;
  const below = lines.slice(first + SERVER_PROMPT_CHOICES.size);
  if (/^─{3,} \S+ ─+$/.test(below.at(-1) ?? "")) below.pop();
  // A row ending like a shell prompt ($, # or %) is the shell Claude exited to; Claude's key-hint footers don't end that way.
  if (below.length > 1 || below.some(line => /^[❯›>]/.test(line) || /^[─━═-]{3,}$/.test(line) || /[$#%]\s*$/.test(line))) return null;
  return lines[header]!;
}
