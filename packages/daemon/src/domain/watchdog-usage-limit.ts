import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { isRunnerUsageLimit, latestHookState, type AgentActivityStore } from "./agent-activity-store.js";
import { collectReactiveEventSignals } from "./provider/reactive-tap.js";
import { resolveGuardTarget } from "./seat-delivery-guard.js";
import { claudeConfigRootFor, seatRuntimeHome } from "./seat-runtime-home.js";
import { latestRuntimeHomeRecord } from "./seat-runtime-home-record.js";
import { hookOrPaneActivity } from "./node-inventory.js";
import type { StructuralObservation } from "./seat-structural-activity-service.js";
import type { AgentActivity } from "./types.js";

export interface WatchdogUsageLimitState {
  /** Opaque comparison key, not an account path or credential. */
  identity: string;
  /** A runner's limit also names the provider and account its post named. */
  limit: { asOf: string; resetsAt: string; provider?: string; account?: string } | null;
  /** Positive activity/clear evidence; absence is unknown, not recovery. */
  clearedAt?: string;
}

/** The farthest a stated reset may sit after its failure: the relay's and the tap's eight days (#99). */
const STATED_RESET_MAX_MS = 8 * 24 * 3600_000;

/** Read existing, generation-checked provider evidence and selected-home metadata. No native probes or login reads.
 * A retained latest Claude limit stays relevant until its stated reset, even when its hook freshness window expires, and
 * so does a runner's typed usage limit (Pi, OMP, a community runner) whose provider stated a reset.
 * Codex's banner currently supplies no stated reset, nor does a runner whose provider stated none; they keep the ordinary
 * retry rather than guessing one. */
export function readWatchdogUsageLimitState(deps: {
  db: Database.Database;
  activity: Pick<AgentActivityStore, "getLatestForNode">;
  /** The existing current-observation cache; never capture a pane for this read. */
  structuralActivity?: (session: string) => StructuralObservation | null;
  now?: () => Date;
}, session: string): WatchdogUsageLimitState | null {
  try {
    const target = resolveGuardTarget(deps.db, session);
    if (!target?.occupant) return null;
    const node = deps.db.prepare("SELECT runtime FROM nodes WHERE id=?").get(target.nodeId) as { runtime: string | null } | undefined;
    if (!node?.runtime) return null;
    const runtime = node.runtime, now = (deps.now ?? (() => new Date()))();
    const home = runtime === "claude-code" ? claudeConfigRootFor(deps.db, target.nodeId)
      : runtime === "codex" ? seatRuntimeHome(deps.db, target.nodeId, "codex").home : null;
    const record = latestRuntimeHomeRecord(deps.db, target.nodeId);
    const identity = createHash("sha256").update(JSON.stringify([target.nodeId, target.occupant, runtime, home, record?.revision])).digest("hex");
    const activity = deps.activity.getLatestForNode({ nodeId: target.nodeId, sessionName: target.session, now,
      order: runtime === "claude-code" ? "source" : "arrival" });
    // Reuse #2917's typed at_limit conversion and reset validation. Only age staleness may be lifted here:
    // generation mismatch/unresolved evidence remains ineligible. Eight days is the existing relay/tap reset bound.
    const retained = activity?.reason === "stale_runtime_hook" ? { ...activity, stale: false } : activity;
    const claude = runtime === "claude-code" ? collectReactiveEventSignals({
      seats: [{ seatSession: target.session, runtime }], auth: { profiles: [], seats: [] },
      activity: { getLatestForNode: () => retained }, now: now.toISOString(), freshnessMs: STATED_RESET_MAX_MS,
    }).signals.find(s => s.resetsAt) : undefined;
    const stated = claude?.resetsAt ? { asOf: claude.asOf, resetsAt: claude.resetsAt } : runnerStatedLimit(retained, runtime);
    const limit = stated && Date.parse(stated.resetsAt) > now.getTime()
      // A recorded account/home move postdating the hook means the hook describes the old selection.
      && !(record && Date.parse(record.recordedAt) >= Date.parse(stated.asOf)) ? stated : null;
    const state = latestHookState(activity, runtime);
    let clearedAt = state === "running" || state === "idle" ? activity?.eventAt ?? undefined : undefined;
    const structural = deps.structuralActivity?.(session) ?? null;
    // The general inventory fold deliberately keeps a fresh limit ahead of pane motion.
    // For recovery of this owed wake, a strictly later working frame is positive evidence;
    // reuse the fold's classification without that superseded hook. A redraw/idle frame is not recovery.
    const workingAfterLimit = limit && structural?.state === "agent_active"
      && Date.parse(structural.observedAt) > Date.parse(limit.asOf);
    const current = hookOrPaneActivity(workingAfterLimit ? null : activity, structural, false, runtime)?.activity;
    if (current && !current.stale && current.state === "running") {
      const at = current.eventAt ?? current.sampledAt;
      if (!clearedAt || Date.parse(at) > Date.parse(clearedAt)) clearedAt = at;
    }
    return { identity, limit, ...(clearedAt ? { clearedAt } : {}) };
  } catch {
    // Unreadable state must not turn an ordinary failed wake into a long hold.
    return null;
  }
}

/** A runner's typed usage limit with the reset its provider stated, judged as the tap judges Claude's: the current
 *  occupant's (generation resolved, not stale but for age), the reset after the failure and within eight days of it.
 *  Without a stated reset there is none to hold to. The provider and account it named go with it. */
function runnerStatedLimit(activity: AgentActivity | null | undefined, runtime: string):
  NonNullable<WatchdogUsageLimitState["limit"]> | undefined {
  if (!activity || !isRunnerUsageLimit(activity, runtime) || activity.generationProvenance !== "resolved" || activity.stale) return undefined;
  const asOfMs = Date.parse(activity.eventAt ?? ""), resetMs = Date.parse(activity.resetsAt ?? "");
  if (!Number.isFinite(asOfMs) || !(resetMs > asOfMs) || resetMs > asOfMs + STATED_RESET_MAX_MS) return undefined;
  return { asOf: new Date(asOfMs).toISOString(), resetsAt: new Date(resetMs).toISOString(),
    ...(activity.limitProvider ? { provider: activity.limitProvider } : {}),
    ...(activity.limitAccount ? { account: activity.limitAccount } : {}) };
}
