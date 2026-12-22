import type Database from "better-sqlite3";

export type ClaudeDeniedMcpServers = string[];
export type AppliedClaudeDeniedMcpServers = ClaudeDeniedMcpServers | null | { unknown: "settings_file" };
export interface UnreadableClaudeDeniedMcpServers { unreadable: string }
export type ClaudeDeniedMcpServersChoice = ClaudeDeniedMcpServers | UnreadableClaudeDeniedMcpServers;

export function validateClaudeDeniedMcpServers(value: unknown, label = "claude_denied_mcp_servers"): ClaudeDeniedMcpServers {
  if (!Array.isArray(value) || value.length === 0 || value.length > 100) {
    throw new Error(`${label}: expected 1 to 100 server names; use --clear-denied-mcp-servers to clear the list`);
  }
  const seen = new Set<string>();
  return value.map((name, index) => {
    if (typeof name !== "string") throw new Error(`${label}[${index}]: expected a string server name`);
    if (name.length === 0 || name.length > 200) throw new Error(`${label}[${index}]: expected 1 to 200 characters`);
    if (name.trim() !== name) throw new Error(`${label}[${index}]: leading or trailing whitespace is not allowed`);
    if (/[\x00-\x1f\x7f]/.test(name)) throw new Error(`${label}[${index}]: control characters are not allowed`);
    if (seen.has(name)) throw new Error(`${label}[${index}]: duplicate server name ${JSON.stringify(name)}`);
    seen.add(name);
    return name;
  });
}

export function claudeDeniedMcpServersForLaunch(choice: ClaudeDeniedMcpServersChoice | undefined): { names?: ClaudeDeniedMcpServers; warning?: string } {
  if (choice === undefined) return {};
  if (!Array.isArray(choice)) return { warning: choice.unreadable };
  return { names: choice };
}

export function readClaudeDeniedMcpServers(db: Database.Database, nodeId: string): ClaudeDeniedMcpServers | undefined {
  let seat = nodeId;
  try {
    const row = db.prepare("SELECT * FROM nodes WHERE id = ?").get(nodeId) as { logical_id?: string; claude_denied_mcp_servers_json?: string | null } | undefined;
    if (row?.claude_denied_mcp_servers_json == null) return undefined;
    if (row.logical_id) seat += ` (${row.logical_id})`;
    return validateClaudeDeniedMcpServers(JSON.parse(row.claude_denied_mcp_servers_json));
  } catch (error) {
    throw new Error(`Seat ${seat}: the saved claude_denied_mcp_servers can't be read (${(error as Error).message}), so launches don't send it. Set it again with rig seat set-permissions <seat> --denied-mcp-servers <names...> --reason <reason>, or clear it with --clear-denied-mcp-servers.`);
  }
}

export function readClaudeDeniedMcpServersForLaunch(db: Database.Database, nodeId: string): ClaudeDeniedMcpServersChoice | undefined {
  try { return readClaudeDeniedMcpServers(db, nodeId); } catch (error) { return { unreadable: (error as Error).message }; }
}

export interface ClaudeDeniedMcpServersStatus {
  saved: { state: "recorded"; names: string[] } | { state: "none" } | { state: "unavailable"; error: string };
  lastLaunch: { state: "sent"; names: string[] } | { state: "none" } | { state: "unknown"; reason?: "settings_file" };
  matchesLastLaunch: boolean | null;
  notes: string[];
}

export function claudeDeniedMcpServersStatus(db: Database.Database, nodeId: string,
  applied: AppliedClaudeDeniedMcpServers | undefined): ClaudeDeniedMcpServersStatus | undefined {
  let saved: ClaudeDeniedMcpServersStatus["saved"];
  try {
    const names = readClaudeDeniedMcpServers(db, nodeId);
    saved = names === undefined ? { state: "none" } : { state: "recorded", names };
  } catch (error) { saved = { state: "unavailable", error: (error as Error).message }; }
  const lastLaunch: ClaudeDeniedMcpServersStatus["lastLaunch"] = applied === undefined ? { state: "unknown" }
    : applied === null ? { state: "none" } : "unknown" in applied ? { state: "unknown", reason: applied.unknown } : { state: "sent", names: applied };
  if (saved.state === "none" && lastLaunch.state !== "sent" && !(lastLaunch.state === "unknown" && lastLaunch.reason)) return undefined;
  const matchesLastLaunch = saved.state === "unavailable" || lastLaunch.state === "unknown" ? null
    : JSON.stringify(saved.state === "recorded" ? saved.names : null) === JSON.stringify(lastLaunch.state === "sent" ? lastLaunch.names : null);
  const notes = ["Names match exactly and case-sensitively. The list adds to user and managed settings denies; it cannot remove them."];
  if (matchesLastLaunch === false) notes.push("The saved list differs from the last launch's; it applies at the next managed launch or resume.");
  return { saved, lastLaunch, matchesLastLaunch, notes };
}
