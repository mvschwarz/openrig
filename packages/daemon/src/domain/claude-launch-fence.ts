// #3766 — the one comparison a fenced Claude seat applies to its hook bridge's waiters (arm, re-arm, poll, ack, turn,
// expired) and to its identity recorder: the hook's nearest Claude, which the daemon observed itself, must be the seat's
// canonical process (the one its latest launch path observed and published), by pid and start time. An in-place
// restart keeps the occupant generation, so the generation check alone would let a surviving old waiter, or a delayed
// hook of the old process, act for the replacement. Callers run it synchronously, with nothing awaited between it and
// the effect it admits.
import { listNativeProcesses, nearestClaudeIn, verifyClaudePaneRuntime, type ClaudeLaunchedProcess, type NativeProcessLister, type NativeProcessRow } from "./native-process-lineage.js";
import type { ClaudeLaunchFence } from "./session-registry.js";

export type LaunchFenceVerdict = { ok: true }
  | { ok: false; code: "fence_pending" | "fence_unobserved" | "unproven_process" | "retired_process"; retry: boolean; message: string };

/**
 * - No fence: the seat's existing paths apply.
 * - A hook whose nearest Claude was read and there is none (its Claude exited): refused for good, pending or not.
 * - Pending (the restart's stop until its launch's process is published, or a launch whose process was never observed):
 *   nothing is admitted; a waiter may try again.
 * - Required: the hook must name its pid (a hook from before the fence names none: unproven), and its nearest Claude,
 *   read for this request, must be the canonical process. One the walk couldn't read this time is tried again; one that
 *   isn't the canonical process (another Claude, or the same pid with another start time) is refused for good.
 */
export function launchFenceVerdict(fence: ClaudeLaunchFence | null, hookPid: number | null,
  observed: ClaudeLaunchedProcess | null | undefined): LaunchFenceVerdict {
  if (!fence) return { ok: true };
  // A hook with no Claude above it at all (its Claude exited, the restart's stop included) never will have one: it stops
  // rather than waiting out a fence that may stay pending until the seat's next launch.
  if (hookPid !== null && observed === null) {
    return { ok: false, code: "retired_process", retry: false, message: "This hook's Claude has exited; it can't act for the seat's current Claude launch." };
  }
  if (fence.state === "pending" || !fence.process) {
    return { ok: false, code: "fence_pending", retry: true,
      message: "This seat's Claude is being relaunched in place; its new process isn't published yet." };
  }
  if (hookPid === null) {
    return { ok: false, code: "unproven_process", retry: false,
      message: "This hook named no process, so it can't be tied to the seat's current Claude launch." };
  }
  if (observed === undefined) {
    return { ok: false, code: "fence_unobserved", retry: true, message: "The process table couldn't be read to check this hook's Claude." };
  }
  if (!observed || observed.pid !== fence.process.pid || observed.startedAt !== fence.process.startedAt) {
    return { ok: false, code: "retired_process", retry: false,
      message: "This hook's Claude isn't the seat's current Claude launch (an earlier process of the same occupant)." };
  }
  return { ok: true };
}

/** A hook's own pid from its post, or null. */
export function hookPidOf(body: Record<string, unknown>): number | null {
  return typeof body.hookPid === "number" && Number.isInteger(body.hookPid) && body.hookPid > 1 ? body.hookPid : null;
}

const sameProcess = (a: ClaudeLaunchedProcess, b: ClaudeLaunchedProcess) => a.pid === b.pid && a.startedAt === b.startedAt;

/** What the daemon reads for one hook on a fenced seat. */
export interface HookClaude {
  /** The hook's nearest Claude: undefined when the process table couldn't be read, null when there is none. */
  nearest: ClaudeLaunchedProcess | null | undefined;
  /** A Claude started in the seat's pane without OpenRig (by hand, after a quit or a crash, or with a restart's recovery
   *  command): the fence is required, its canonical process is gone from the same read, and the hook's nearest Claude is
   *  the pane's one stable foreground Claude. The caller publishes it under the seat's lease (`adoptRelaunchedClaude`). */
  relaunch?: { retired: ClaudeLaunchedProcess; process: ClaudeLaunchedProcess };
  /** The process table this was read from, kept for `nearestUnderFence`. */
  rows?: NativeProcessRow[];
}

/** The hook's nearest Claude against the fence read under the seat's lease. A replacement published while the hook waited
 *  for the lease is its canonical process now: recognised by pid and start time in the table read at entry, whatever its
 *  file is named (a version file under $XDG_DATA_HOME), as the walk would have recognised it after the publish. */
export function nearestUnderFence(seen: HookClaude, hookPid: number | null, fence: ClaudeLaunchFence | null): ClaudeLaunchedProcess | null | undefined {
  if (seen.nearest || hookPid === null || !seen.rows || fence?.state !== "required" || !fence.process) return seen.nearest;
  return nearestClaudeIn(seen.rows, hookPid, fence.process);
}

/** One process-table read for a hook on a fenced seat; the pane is read too only when a hand-started Claude is possible. */
export async function observeHookClaude(input: { hookPid: number; fence: ClaudeLaunchFence; paneTarget: string | null | undefined;
  tmux: { getPanePid(target: string): Promise<number | null> } | undefined; listProcesses?: NativeProcessLister }): Promise<HookClaude> {
  let rows;
  try { rows = await (input.listProcesses ?? listNativeProcesses)(); } catch { return { nearest: undefined }; }
  const canonical = input.fence.state === "required" ? input.fence.process : null;
  const nearest = nearestClaudeIn(rows, input.hookPid, canonical);
  // Before its process is published, a replacement whose file the walk doesn't know (a version file under
  // $XDG_DATA_HOME) can't be told from no Claude. A hook still beneath the pane's own process isn't known to have lost
  // its Claude: unread for now, and checked again by pid and start time once the process is published. One no longer
  // under the pane has: an orphan, reparented to init or, on Linux, to a subreaper (systemd --user, a container's init).
  if (nearest === null && !canonical && input.paneTarget && input.tmux) {
    let panePid: number | null = null;
    try { panePid = await input.tmux.getPanePid(input.paneTarget); } catch { /* unknown: not shown to be under the pane */ }
    if (panePid !== null && beneath(rows, input.hookPid, panePid)) return { nearest: undefined, rows };
  }
  if (!nearest || !canonical || sameProcess(nearest, canonical) || !input.paneTarget || !input.tmux) return { nearest, rows };
  // A canonical process that still runs (in the pane or outside it) keeps the seat bound to it.
  if (rows.some((row) => row.pid === canonical.pid && row.startedAt === canonical.startedAt)) return { nearest, rows };
  let pane;
  try {
    pane = await verifyClaudePaneRuntime({ target: input.paneTarget, tmux: input.tmux, ...(input.listProcesses ? { listProcesses: input.listProcesses } : {}) });
  } catch { return { nearest, rows }; }
  return pane?.process.startedAt && sameProcess({ pid: pane.process.pid, startedAt: pane.process.startedAt }, nearest)
    ? { nearest, rows, relaunch: { retired: canonical, process: nearest } } : { nearest, rows };
}

/** Whether `pid` is `ancestor` or runs beneath it, by the parent links of one process-table read. */
function beneath(rows: NativeProcessRow[], pid: number, ancestor: number): boolean {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  for (let at = byPid.get(pid), hops = 0; at && hops <= rows.length; at = byPid.get(at.ppid), hops++) {
    if (at.pid === ancestor) return true;
  }
  return false;
}
