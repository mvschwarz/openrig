// Claude Code's prompt for one new project MCP server. Its heading, warning and choices are in Claude Code's bundles:
// 2.1.316 titles it "New MCP server found in this project: <name>" and draws the three choices without numbers, focused on
// "Continue without using this MCP server"; 2.1.220 numbers the same choices and focuses the first; 1.0.100 titles it
// "New MCP server found in .mcp.json: <name>", lists "Use this and all future MCP servers in this project" first and ends
// "Enter to confirm · Esc to reject". CLAUDE_MCP_SERVER_PROMPT's rows, indentation and footer are those of a Claude Code
// 2.1.332 screen published in a public issue, with its server renamed "mine". The other two are built from their bundles
// in the same layout; their footer rows are assumed (the readers don't match a footer's words).
const warning = [
  "  MCP servers may execute code or access system resources. All tool calls",
  "  require approval. Learn more in the MCP documentation.",
];

/** Claude Code 2.1.316 and later, server "mine". */
export const CLAUDE_MCP_SERVER_PROMPT = [
  "  New MCP server found in this project: mine",
  "",
  ...warning,
  "",
  "    Use this MCP server",
  "    Use this and all future MCP servers in this project",
  "  ❯ Continue without using this MCP server",
  "",
  "  Enter to confirm · Esc to reject",
].join("\n");

/** Claude Code 2.1.220, server "mine": numbered choices, the first focused. */
export const CLAUDE_MCP_SERVER_PROMPT_NUMBERED = [
  "─".repeat(80),
  "  New MCP server found in this project: mine",
  "",
  ...warning,
  "",
  "  ❯ 1. Use this MCP server",
  "    2. Use this and all future MCP servers in this project",
  "    3. Continue without using this MCP server",
  "",
  "  Enter to confirm · Esc to cancel",
].join("\n");

/** The older heading, choice order and footer (1.0.100), without that version's rounded box, server "mine". */
export const CLAUDE_MCP_SERVER_PROMPT_MCP_JSON = [
  "  New MCP server found in .mcp.json: mine",
  "",
  ...warning,
  "",
  "  ❯ 1. Use this and all future MCP servers in this project",
  "    2. Use this MCP server",
  "    3. Continue without using this MCP server",
  "",
  "   Enter to confirm · Esc to reject",
].join("\n");

/** The reason a person reads for the prompt about "mine". */
export const MINE_PROMPT_REASON =
  "Claude is asking whether to use the project's MCP server \"mine\"; answer in the seat's terminal. OpenRig doesn't answer it for you.";
