import type { AgentActivity } from "./types.js";

/** The typed usage limit the seat activity oracle holds (Claude's StopFailure/rate_limit, Codex's at_limit or banner),
 *  as it stores it: the rung that reported it, when it was seen, and the reset the provider stated (null when it didn't). */
export interface UsageLimitEvidence {
  rung: string;
  observedAt: string;
  resetsAt: string | null;
}

/** A held usage limit as a lead reads it: the evidence, and where its stated reset stands now.
 *  - `pending`: the stated reset is still ahead.
 *  - `passed`: the stated reset has passed and no newer turn has started. The seat may have resumed or may still be
 *    limited: recovery is unconfirmed until newer evidence, never read as working or as still exhausted.
 *  - `unknown`: the provider stated no reset (or one that can't be read). */
export interface HeldUsageLimit extends UsageLimitEvidence {
  reset: "pending" | "passed" | "unknown";
}

/** Whether a seat is held at its usage limit, and until when: the one reader for every view of the oracle's typed limit
 *  (the node inventory, rig ps, seat status, a wake deciding whether to wait). It reads the limit the oracle already holds
 *  (held until a strictly newer turn starts, across restarts); it detects nothing itself. Null when none is held. */
export function heldUsageLimitOf(state: { usageLimit?: UsageLimitEvidence | null } | null | undefined, now: Date): HeldUsageLimit | null {
  const limit = state?.usageLimit;
  if (!limit) return null;
  const resetMs = limit.resetsAt ? Date.parse(limit.resetsAt) : Number.NaN;
  const reset = !Number.isFinite(resetMs) ? "unknown" : resetMs > now.getTime() ? "pending" : "passed";
  return { rung: limit.rung, observedAt: limit.observedAt, resetsAt: limit.resetsAt, reset };
}

/** The seat's served agent activity while the oracle holds a usage limit. A reading that would present the seat as
 *  working or at rest (a hook gone stale after five minutes, the pane's idle prompt, a redraw lifted by terminal motion)
 *  is not newer evidence of a turn, so it gives way to the limit. A pending question stays shown when the oracle counts
 *  one too (a permission prompt, from the hooks or the pane's chrome): a person's prompt is never hidden. One it doesn't
 *  count is the limit's own menu, which the pane reads as a selection prompt: that is the limit, not a question.
 *  The raw terminal facts (terminalActive, lastActivityAt) are served beside it unchanged. */
export function activityUnderUsageLimit(served: AgentActivity | null | undefined, held: HeldUsageLimit, runtime?: string | null,
  questionCounted = false): AgentActivity | undefined {
  if (served === undefined) return undefined; // not attached on this read: leave the row's shape as it was
  if (served?.state === "needs_input" && questionCounted) return served;
  if (served?.state === "unknown" && served.reason === "usage_limit" && served.stale !== true && !served.fallback) {
    return { ...served, resetsAt: served.resetsAt ?? held.resetsAt };
  }
  return {
    state: "unknown",
    reason: "usage_limit",
    evidenceSource: held.rung === "lifecycle-hooks" ? "runtime_hook" : "pane_heuristic",
    sampledAt: held.observedAt,
    evidence: null,
    resetsAt: held.resetsAt,
    // The typed event the oracle's limit came from: Claude's rate-limit stop, or Codex's at_limit (hook or banner record).
    ...(typedLimitEvent(runtime ?? served?.runtime)),
    runtime: served?.runtime ?? runtime ?? null,
    stale: false,
  };
}

function typedLimitEvent(runtime: string | null | undefined): Pick<AgentActivity, "rawEvent" | "rawSubtype"> {
  if (runtime === "claude-code") return { rawEvent: "StopFailure", rawSubtype: "rate_limit" };
  if (runtime === "codex") return { rawEvent: "at_limit", rawSubtype: null };
  return {};
}
