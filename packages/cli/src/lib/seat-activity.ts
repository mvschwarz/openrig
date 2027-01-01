/** The activity fields a seat's inventory row carries, as the daemon serves them. */
export interface SeatActivityFields {
  agentActivity?: { state: string } | null;
  activityState?: { display: string; needsInput: { count: number }; usageLimit?: UsageLimitFields | null } | null;
  /** Present on a community harness's seat; `activityHooks` when its own hooks decide its activity. */
  communityHarness?: { activityHooks?: unknown } | null;
}

/** A usage limit the daemon's activity oracle holds for a seat (served on activityState.usageLimit). */
export interface UsageLimitFields {
  observedAt: string;
  resetsAt: string | null;
  /** Where the stated reset stands at the read: ahead, passed (recovery unconfirmed), or not stated. */
  reset?: "pending" | "passed" | "unknown";
}

/** "2026-12-30 19:00Z" from an ISO instant (minute precision, UTC), or the text as given when it can't be read. */
function minuteUtc(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 16).replace("T", " ") + "Z" : iso;
}

/** Where a held usage limit's reset stands: the daemon's own reading, or, from a daemon that serves none, the stated time
 *  read against the clock (ahead, passed, or unknown when there's none or it can't be read). Never assumed ahead. */
export function usageLimitResetState(limit: UsageLimitFields, now: Date = new Date()): "pending" | "passed" | "unknown" {
  if (limit.reset) return limit.reset;
  const at = limit.resetsAt ? Date.parse(limit.resetsAt) : Number.NaN;
  return !Number.isFinite(at) ? "unknown" : at > now.getTime() ? "pending" : "passed";
}

/** Where a held usage limit's reset stands, in words. A reset that has passed with no newer turn is said as that, never
 *  as working or as still exhausted; a reset the provider didn't state is said as not stated. */
export function usageLimitResetWords(limit: UsageLimitFields, now: Date = new Date()): string {
  const reset = usageLimitResetState(limit, now);
  if (reset === "unknown" || !limit.resetsAt) return "reset not stated";
  if (reset === "passed") return `reset ${minuteUtc(limit.resetsAt)} passed; not seen working since`;
  return `resets ${minuteUtc(limit.resetsAt)}`;
}

/** A held usage limit in words: held, and where its reset stands. */
export function usageLimitWords(limit: UsageLimitFields, now: Date = new Date()): string {
  return `usage limit (${usageLimitResetWords(limit, now)})`;
}

/** A row's reason with a held limit's reset beside it: a provider failure, a question or another diagnostic keeps its own
 *  words first; the reset follows. With no other reason, the reset alone. */
export function withUsageLimitReset(reason: string | null | undefined, limit: UsageLimitFields, now: Date = new Date()): string {
  const words = usageLimitResetWords(limit, now);
  return !reason || reason === "—" || reason === "usage_limit" || reason === words ? words : `${reason}; ${words}`;
}

/** The activity word for a seat, shared by rig ps and the MCP team read. A seat the daemon knows nothing about is
 *  unknown, never idle. */
export function formatSeatActivity(n: SeatActivityFields): string {
  // S19 — render from the served taxonomy state when present: needs-input as
  // count(+reason), otherwise the bridge's display value. No local arbitration.
  const tax = n.activityState;
  if (tax) {
    if (tax.needsInput.count > 0) return `needs-input x${tax.needsInput.count}`;
    // #99: held at its usage limit, from the oracle's typed limit: never "unknown" with the reason left out.
    if (tax.usageLimit) return "usage limit";
    // A screen-only community harness has no needs-input source in that state, so its zero isn't a clearance: a prompt
    // the screen shows is kept. A seat whose declared hooks decide its activity has one (its hooks and the screen's
    // dialog, ordered against them), so its decision is rendered as served.
    if (n.communityHarness && !n.communityHarness.activityHooks && n.agentActivity?.state === "needs_input") return "needs-input (screen)";
    return tax.display;
  }
  // Legacy fallback (a daemon without the S19 enrichment) — retires with the
  // pre-taxonomy surfaces per the ladder-as-migration rule.
  const activity = n.agentActivity;
  if (!activity) return "unknown";
  if (activity.state === "running") return "running";
  if (activity.state === "needs_input") return "needs_input";
  if (activity.state === "idle") return "idle";
  return "unknown";
}
