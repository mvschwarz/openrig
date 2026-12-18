import { hostname, networkInterfaces, release } from "node:os";
import type { TerminalPreview } from "./terminal-model.js";

/** Direct macOS or Linux Orca terminals only, not WSL. A tmux server can carry stale markers from another viewer. */
export function inOrcaTerminal(env: NodeJS.ProcessEnv): boolean {
  const wsl = !!(env["WSL_DISTRO_NAME"] || env["WSL_INTEROP"]) || /microsoft/i.test(release());
  return (process.platform === "darwin" || (process.platform === "linux" && !wsl)) && !env["TMUX"] && !env["TMUX_PANE"] && env["TERM_PROGRAM"]?.toLowerCase() === "orca"
    && /^term_[\w-]+$/.test(env["ORCA_TERMINAL_HANDLE"] ?? "") && !!(env["ORCA_WORKSPACE_ID"]?.trim() || env["ORCA_WORKTREE_ID"]?.trim());
}

/** Reject clearly remote endpoints before offering an Orca open. The CLI also verifies instance identity. */
export function orcaDaemonMayBeLocal(endpoint: string): boolean {
  let host: string;
  try { host = new URL(endpoint).hostname.replace(/^\[|\]$/g, ""); }
  catch { return false; }
  // Match the host screen used by the CLI's Orca opener; an address alone is not proof of a local instance.
  return ["localhost", "::1", "::", "0.0.0.0", hostname()].includes(host) || /^127\./.test(host)
    || Object.values(networkInterfaces()).flat().some(iface => iface?.address === host);
}

/** Mirror the CLI's local-only split layout without changing the daemon's opaque planId. */
export function orcaPreview(preview: TerminalPreview): TerminalPreview {
  if (typeof preview.planId !== "string" || !preview.planId) throw new Error("The daemon did not confirm a terminal preview plan for Orca.");
  const { composed } = preview;
  const degraded = [...composed.degraded];
  const pages = composed.pages.map(page => page.filter(pane => {
    if (!pane.host) return true;
    degraded.push({ seat: pane.seat, reason: "The experimental Orca provider does not open remote seats." });
    return false;
  })).filter(page => page.length > 0);
  const grids = pages.map(page => {
    const columns = Math.min(page.length, composed.columns || Math.ceil(Math.sqrt(page.length)));
    const rows = Math.ceil(page.length / columns);
    return { columns, rows, blanks: columns * rows - page.length };
  });
  return { ...preview, composed: { ...composed, pages, degraded, opened: pages.flat() }, grids };
}
