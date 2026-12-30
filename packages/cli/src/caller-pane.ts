import { execFileSync } from "node:child_process";

/** A tmux or process read for the caller's pane is bounded: past this, the pane counts as unproven. */
const READ_TIMEOUT_MS = 1_000;

/** The caller's process and every ancestor of it, or null when the process table can't be read. */
export type CallerAncestors = () => ReadonlySet<number> | null;

/** Whether `TMUX` names a server: tmux takes the socket from it when no -S/-L is given, and ignores an empty one. */
export function tmuxNamesServer(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env["TMUX"];
  return !!value && !value.startsWith(",");
}

/**
 * Whether a `TMUX_PANE` value is the caller's own pane, so the identity a tmux lookup of it returns is the caller's.
 * With `TMUX` set, tmux asks the caller's own server (the socket `TMUX` names), as before. Without it, tmux asks the
 * default server, whose pane with that id can be another seat altogether (a tool that removed `TMUX`, or a stray
 * `TMUX_PANE`). There the pane counts only when its process is the caller or one of the caller's ancestors. Anything
 * that can't be read counts as unproven: no identity is borrowed from it.
 */
export function callerOwnsPane(pane: string, deps: {
  env?: NodeJS.ProcessEnv;
  panePid: (pane: string) => number | null;
  ancestors?: CallerAncestors;
}): boolean {
  if (tmuxNamesServer(deps.env)) return true;
  let pid: number | null;
  try { pid = deps.panePid(pane); } catch { return false; }
  if (pid === null || !Number.isInteger(pid) || pid <= 0) return false;
  let chain: ReadonlySet<number> | null;
  try { chain = (deps.ancestors ?? callerAncestors)(); } catch { return false; }
  return chain !== null && chain.has(pid);
}

/** The pane's own process, as the default tmux server reports it. */
export function tmuxPanePid(pane: string): number | null {
  try {
    const value = execFileSync("tmux", ["display-message", "-p", "-t", pane, "#{pane_pid}"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: READ_TIMEOUT_MS,
    }).trim();
    return /^\d+$/.test(value) ? Number(value) : null;
  } catch { return null; }
}

/** This process and its ancestors, from one read of the process table (`ps`, on macOS and Linux). Null on Windows, and
 *  whenever the table can't be read. */
export const callerAncestors: CallerAncestors = () => {
  if (process.platform === "win32") return null;
  let output: string;
  try {
    output = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: READ_TIMEOUT_MS });
  } catch { return null; }
  const parent = new Map<number, number>();
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (match) parent.set(Number(match[1]), Number(match[2]));
  }
  const chain = new Set<number>();
  for (let pid: number | undefined = process.pid; pid !== undefined && pid > 0 && !chain.has(pid); pid = parent.get(pid)) chain.add(pid);
  return chain;
};
