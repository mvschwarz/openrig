import { readPlatformEnv } from "./platform-env.js";

// Identity of the Claude Code session, Herdr pane or Rex block that started the daemon.
// The herdr-core terminal a process was started in. When that terminal ends, core
// ends every process whose environment carries its HC_SCOPE, and their children
// (herdr-core sweep.rs). HC_SESSION and HC_SOCKET only select which core to talk
// to, so they stay. Core reads the environment a process was started with
// (/proc/<pid>/environ), so removing these from a running process protects only
// what it starts later: the CLI also leaves them out when it spawns the daemon.
export const HERDR_CORE_TERMINAL_ENV_KEYS = ["HC_SCOPE", "HC_TERMINAL_ID", "HC_TERMINAL_SOCKET"] as const;

// Identity of the Claude Code session, Herdr pane, herdr-core terminal or Rex block that started the daemon.
// The daemon starts the tmux server, so anything left here reaches every seat.
// Named variables, never prefixes: CLAUDE_CODE_* also carries user configuration
// (for example CLAUDE_CODE_USE_BEDROCK) that seats must keep.
export const PARENT_SESSION_ENV_KEYS = [
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_PID",
  "HERDR_ENV",
  "HERDR_PANE_ID",
  "HERDR_TAB_ID",
  "HERDR_WORKSPACE_ID",
  "HERDR_STARTUP_CWD",
  ...HERDR_CORE_TERMINAL_ENV_KEYS,
  "REX_SESSION",
  "REX_BLOCK",
] as const;

/** The parent-session names present in `env`. CLAUDE_EFFORT is user
 * configuration unless CLAUDECODE shows a parent Claude Code session set it. */
export function parentSessionEnvKeys(env: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform = process.platform): string[] {
  const keys: string[] = [...PARENT_SESSION_ENV_KEYS];
  if (readPlatformEnv(env, "CLAUDECODE", platform)) keys.push("CLAUDE_EFFORT");
  // Windows names are case-insensitive: every spelling of a listed name, in the list's order.
  if (platform === "win32") return keys.flatMap(name => Object.keys(env).filter(key => key.toUpperCase() === name));
  return keys.filter((key) => key in env);
}

/** The names the daemon's entry removed from its own environment (index.ts), kept for readers that run after they're
 *  gone. Empty when the daemon wasn't started through its entry. */
let launchingSessionKeys: readonly string[] = [];
export function recordLaunchingSessionEnv(removed: readonly string[]): void { launchingSessionKeys = [...removed]; }
/** Whether this daemon was started by a command a Claude Code session ran: its entry removed CLAUDECODE. */
export function startedFromClaudeCode(): boolean {
  return launchingSessionKeys.some((key) => key.toUpperCase() === "CLAUDECODE");
}

/** Remove the parent session's identity from `env` in place; nothing else is
 * set or changed. Returns the removed names. */
export function removeParentSessionEnv(env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): string[] {
  const removed = parentSessionEnvKeys(env, platform);
  for (const key of removed) delete env[key];
  return removed;
}
