import { createHash } from "node:crypto";
import type Database from "better-sqlite3";

export type ClaudeDeniedMcpServers = string[];
/** What a launch sent. `handwritten` is a key OpenRig didn't send and a relaunch kept (its names, or null when an entry
 *  holds more than a serverName), so that a later relaunch doesn't take it for OpenRig's own and remove it. */
export type AppliedClaudeDeniedMcpServers = ClaudeDeniedMcpServers | null | { unknown: "settings_file" } | { handwritten: string[] | null };
/** A launch left the saved list out because Claude's settings would have been `bytes` long. The digest says which list. */
export interface ClaudeDeniedMcpNotApplied { bytes: number; digest: string }
export const claudeDeniedMcpServersDigest = (names: readonly string[]) => createHash("sha256").update(JSON.stringify(names)).digest("hex");
export interface UnreadableClaudeDeniedMcpServers { unreadable: string }
export type ClaudeDeniedMcpServersChoice = ClaudeDeniedMcpServers | UnreadableClaudeDeniedMcpServers;

export function validateClaudeDeniedMcpServers(value: unknown, label = "claude_denied_mcp_servers"): ClaudeDeniedMcpServers {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${label}: expected at least one server name; use --clear-denied-mcp-servers to clear the list`);
  }
  const names = value.map((name, index) => {
    if (typeof name !== "string") throw new Error(`${label}[${index}]: expected a string server name`);
    if (name.length === 0) throw new Error(`${label}[${index}]: an empty name is not allowed`);
    if (name.trim() !== name) throw new Error(`${label}[${index}]: leading or trailing whitespace is not allowed`);
    if (/[\u0000-\u001f\u007f]/.test(name)) throw new Error(`${label}[${index}]: control characters are not allowed`);
    return name;
  });
  return names;
}

export function claudeDeniedMcpServersForLaunch(choice: ClaudeDeniedMcpServersChoice | undefined): { names?: ClaudeDeniedMcpServers; warning?: string } {
  if (choice === undefined) return {};
  if (!Array.isArray(choice)) return { warning: choice.unreadable };
  return { names: choice };
}

export function keptClaudeDeniedMcpServersWarning(seat: string, unreadable: boolean): string {
  const saved = unreadable ? "this seat's saved claude_denied_mcp_servers can't be read" : "this seat has no saved claude_denied_mcp_servers";
  return `The running Claude's --settings has a deniedMcpServers that OpenRig didn't send, and ${saved}, so the relaunch kept it. To replace it, run \`rig seat set-permissions ${seat} --denied-mcp-servers <names...> --reason "<why>"\`.`;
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
  lastLaunch: { state: "sent"; names: string[] } | { state: "none" } | { state: "unknown"; reason?: "settings_file" }
    | { state: "handwritten"; names?: string[] };
  matchesLastLaunch: boolean | null;
  notes: string[];
}

export function claudeDeniedMcpServersStatus(db: Database.Database, nodeId: string,
  applied: AppliedClaudeDeniedMcpServers | undefined, notApplied?: ClaudeDeniedMcpNotApplied): ClaudeDeniedMcpServersStatus | undefined {
  let saved: ClaudeDeniedMcpServersStatus["saved"];
  try {
    const names = readClaudeDeniedMcpServers(db, nodeId);
    saved = names === undefined ? { state: "none" } : { state: "recorded", names };
  } catch (error) { saved = { state: "unavailable", error: (error as Error).message }; }
  const lastLaunch: ClaudeDeniedMcpServersStatus["lastLaunch"] = applied === undefined ? { state: "unknown" }
    : applied === null ? { state: "none" } : Array.isArray(applied) ? { state: "sent", names: applied }
      : "unknown" in applied ? { state: "unknown", reason: applied.unknown }
        : { state: "handwritten", ...(applied.handwritten ? { names: applied.handwritten } : {}) };
  if (saved.state === "none" && (lastLaunch.state === "none" || (lastLaunch.state === "unknown" && !lastLaunch.reason))) return undefined;
  const matchesLastLaunch = saved.state === "unavailable" || lastLaunch.state === "unknown" ? null
    // A kept key is never the absence of a list, so with nothing saved it doesn't match.
    : lastLaunch.state === "handwritten" ? saved.state === "recorded" && JSON.stringify(saved.names) === JSON.stringify(lastLaunch.names)
      : JSON.stringify(saved.state === "recorded" ? saved.names : null) === JSON.stringify(lastLaunch.state === "sent" ? lastLaunch.names : null);
  const notes: string[] = [];
  if (saved.state === "recorded" && notApplied?.digest === claudeDeniedMcpServersDigest(saved.names)) {
    notes.push(`The saved list wasn't applied at the last launch: Claude Code's settings would have been ${notApplied.bytes} bytes, over the 2 MiB that a settings file may have. Save a shorter list or clear it.`);
  } else if (lastLaunch.state === "handwritten") {
    if (matchesLastLaunch !== true) notes.push("The last launch kept a deniedMcpServers that OpenRig didn't send. A saved list replaces it at the next managed launch or resume.");
  } else if (matchesLastLaunch === false) notes.push("The saved list differs from the last launch's; it applies at the next managed launch or resume.");
  return { saved, lastLaunch, matchesLastLaunch, notes };
}
