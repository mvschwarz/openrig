import type { Database } from "better-sqlite3";
import { readUsageSeries, type UsageSeriesQuery, type UsageSeriesRow } from "./usage-series.js";

const HOUR_MS = 3_600_000;

export interface UsageBudgetQuery {
  scope: { kind: "seat" | "rig"; target: string };
  sinceIso: string;
  untilIso: string;
  tokenLimit: number;
}

function measure(rows: UsageSeriesRow[]) {
  const first = rows[0];
  const last = rows.at(-1);
  const firstAt = first?.capturedAt ?? null;
  const lastAt = last?.capturedAt ?? null;
  const spanMs = firstAt && lastAt ? Date.parse(lastAt) - Date.parse(firstAt) : 0;
  const reasons = new Set<string>();
  if (spanMs <= 0) reasons.add("insufficient_sample_span");

  // The store orders by capture time then insertion ID. Equal-time observations
  // still carry counter movement (and resets), but cannot establish a rate alone.
  let observedTokens = 0;
  let previous: { history: string; input: number; output: number } | undefined;
  for (const row of rows) {
    const { totalInputTokens: input, totalOutputTokens: output } = row;
    if (input === null || output === null || input < 0 || output < 0 ||
        !Number.isSafeInteger(input) || !Number.isSafeInteger(output)) {
      reasons.add("missing_or_invalid_counters");
      previous = undefined;
      continue;
    }
    const history = JSON.stringify([row.nodeId, row.seatSession, row.source, row.nativeSessionId ?? null]);
    if (previous) {
      if (history !== previous.history) reasons.add("counter_history_changed");
      else if (input < previous.input || output < previous.output) reasons.add("counter_reset");
      else observedTokens += (input - previous.input) + (output - previous.output);
    }
    previous = { history, input, output };
  }
  if (!Number.isSafeInteger(observedTokens)) reasons.add("token_total_out_of_range");
  return {
    samples: rows.length,
    firstAt,
    lastAt,
    spanMs,
    reasons: [...reasons],
    observedTokens: reasons.size === 0 ? observedTokens : null,
    tokensPerHour: reasons.size === 0 ? observedTokens * HOUR_MS / spanMs : null,
  };
}

export function computeUsageBudget(db: Database, query: UsageBudgetQuery) {
  const { scope, sinceIso, untilIso, tokenLimit } = query;
  const window: UsageSeriesQuery = { lane: "context", sinceIso, untilIso };
  let rig: { id: string; name: string } | null = null;
  const members: Array<{ seat: string; nodeId: string | null } & ReturnType<typeof measure>> = [];
  if (scope.kind === "rig") {
    const rigs = db.prepare("SELECT id, name FROM rigs WHERE id = ? OR name = ?")
      .all(scope.target, scope.target) as Array<{ id: string; name: string }>;
    rig = rigs.find(({ id }) => id === scope.target) ?? (rigs.length === 1 ? rigs[0]! : null);
    if (!rig) return { error: rigs.length ? "Rig name is ambiguous. Supply its ID." : "Rig not found." };
    const nodes = db.prepare("SELECT id, logical_id FROM nodes WHERE rig_id = ? ORDER BY logical_id")
      .all(rig.id) as Array<{ id: string; logical_id: string }>;
    for (const node of nodes) {
      members.push({
        seat: node.logical_id,
        nodeId: node.id,
        ...measure(readUsageSeries(db, { ...window, nodeId: node.id }, true)),
      });
    }
  } else {
    members.push({
      seat: scope.target,
      nodeId: null,
      ...measure(readUsageSeries(db, { ...window, seatSession: scope.target }, true)),
    });
  }

  const reasons = new Set(members.flatMap((member) => member.reasons));
  if (!members.length) reasons.add("no_current_members");
  let observedTokens = 0;
  let tokensPerHour = 0;
  let asOf: string | null = null;
  for (const member of members) {
    if (member.observedTokens !== null) observedTokens += member.observedTokens;
    if (member.tokensPerHour !== null) tokensPerHour += member.tokensPerHour;
    if (member.lastAt && (!asOf || member.lastAt > asOf)) asOf = member.lastAt;
  }
  if (!Number.isSafeInteger(observedTokens)) reasons.add("token_total_out_of_range");
  const remainingTokens = reasons.size ? null : Math.max(0, tokenLimit - observedTokens);
  const status = remainingTokens === null ? "unknown" : remainingTokens === 0 ? "reached" : "remaining";
  const projectedMs = remainingTokens !== null && remainingTokens > 0 && tokensPerHour > 0 && asOf
    ? Date.parse(asOf) + Math.ceil(remainingTokens * HOUR_MS / tokensPerHour)
    : NaN;
  const projectedDate = new Date(projectedMs);
  const projectedExhaustionAt = Number.isFinite(projectedDate.getTime()) ? projectedDate.toISOString() : null;

  return {
    scope: rig ? { kind: "rig", ...rig, attribution: "current_membership" } : { kind: "seat", seat: scope.target },
    since: sinceIso,
    until: untilIso,
    tokenLimit,
    status,
    observedTokens: remainingTokens === null ? null : observedTokens,
    remainingTokens,
    tokensPerHour: remainingTokens === null ? null : tokensPerHour,
    asOf,
    projectedExhaustionAt,
    projectedWithinPeriod: projectedExhaustionAt === null ? null : projectedMs < Date.parse(untilIso),
    reasons: [...reasons],
    members,
    note: "Based on captured input and output token growth within member sample spans. Unsampled time is unmeasured. Forecast assumes the observed rates continue. This is a user-supplied allowance, not provider billing or quota.",
  };
}
