// #3766 — the one comparison a fenced Claude seat applies to its hook bridge's waiters (arm, re-arm, poll, ack, turn,
// expired) and to its identity recorder: the hook's nearest Claude, which the daemon observed itself, must be the seat's
// canonical process (the one its latest launch path observed and published), by pid and start time. An in-place
// restart keeps the occupant generation, so the generation check alone would let a surviving old waiter, or a delayed
// hook of the old process, act for the replacement. Callers run it synchronously, with nothing awaited between it and
// the effect it admits.
import { listNativeProcessesOrThrow, nearestClaudeIn, verifyClaudePaneRuntime, type ClaudeLaunchedProcess, type NativeProcessLister } from "./native-process-lineage.js";
import type { ClaudeLaunchFence } from "./session-registry.js";

export type LaunchFenceVerdict = { ok: true }
  | { ok: false; code: "fence_pending" | "fence_unobserved" | "unproven_process" | "retired_process"; retry: boolean; message: string };

/**
 * - No fence: the seat's existing paths apply.
 * - A hook whose whole chain was read, up to init, with no Claude in it (its Claude exited): refused for good, pending
 *   or not. A read that couldn't show the chain (failed, or missing a link) is unknown: a waiter tries again.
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
}

/** One process-table read for a hook on a fenced seat; the pane is read too only when a hand-started Claude is possible. */
export async function observeHookClaude(input: { hookPid: number; fence: ClaudeLaunchFence; paneTarget: string | null | undefined;
  tmux: { getPanePid(target: string): Promise<number | null> } | undefined; listProcesses?: NativeProcessLister }): Promise<HookClaude> {
  let rows;
  // A failed read is unknown, never an empty table: an empty table would read every hook as orphaned and retire a live
  // replacement's waiters for good.
  try { rows = await (input.listProcesses ?? listNativeProcessesOrThrow)(); } catch { return { nearest: undefined }; }
  const nearest = nearestClaudeIn(rows, input.hookPid);
  const canonical = input.fence.state === "required" ? input.fence.process : null;
  if (!nearest || !canonical || sameProcess(nearest, canonical) || !input.paneTarget || !input.tmux) return { nearest };
  // A canonical process that still runs (in the pane or outside it) keeps the seat bound to it.
  if (rows.some((row) => row.pid === canonical.pid && row.startedAt === canonical.startedAt)) return { nearest };
  let pane;
  try {
    pane = await verifyClaudePaneRuntime({ target: input.paneTarget, tmux: input.tmux, ...(input.listProcesses ? { listProcesses: input.listProcesses } : {}) });
  } catch { return { nearest }; }
  return pane?.process.startedAt && sameProcess({ pid: pane.process.pid, startedAt: pane.process.startedAt }, nearest)
    ? { nearest, relaunch: { retired: canonical, process: nearest } } : { nearest };
}
