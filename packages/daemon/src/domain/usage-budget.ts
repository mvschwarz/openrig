import type { Database } from "better-sqlite3";
import { readUsageSeries, type UsageSeriesQuery, type UsageSeriesRow } from "./usage-series.js";
import { queueSpans } from "./queue-budget-spans.js";

const HOUR_MS = 3_600_000;

export interface UsageBudgetQuery {
  scope: { kind: "seat" | "rig" | "queue" | "qitem"; target: string; role?: string; pod?: string };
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
  let queueScope: { kind: "queue" | "qitem"; target: string; seat: string; attribution: "active_intervals" } | undefined;
  const members: Array<{ seat: string; nodeId: string | null } & ReturnType<typeof measure>> = [];
  if (scope.kind === "rig") {
    const rigs = db.prepare("SELECT id, name FROM rigs WHERE id = ? OR name = ?")
      .all(scope.target, scope.target) as Array<{ id: string; name: string }>;
    rig = rigs.find(({ id }) => id === scope.target) ?? (rigs.length === 1 ? rigs[0]! : null);
    if (!rig) return { error: rigs.length ? "Rig name is ambiguous. Supply its ID." : "Rig not found." };
    const nodes = db.prepare(`SELECT id, logical_id FROM nodes WHERE rig_id = ?
      ${scope.role ? "AND role = ?" : ""}
      ${scope.pod ? "AND pod_id IN (SELECT id FROM pods WHERE rig_id = ? AND namespace = ?)" : ""}
      ORDER BY logical_id`)
      .all(rig.id, ...(scope.role ? [scope.role] : []), ...(scope.pod ? [rig.id, scope.pod] : [])) as Array<{ id: string; logical_id: string }>;
    for (const node of nodes) {
      members.push({
        seat: node.logical_id,
        nodeId: node.id,
        ...measure(readUsageSeries(db, { ...window, nodeId: node.id }, true)),
      });
    }
  } else if (scope.kind === "queue" || scope.kind === "qitem") {
    const spans = queueSpans(db, scope.kind, scope.target, window);
    if ("error" in spans) return spans;
    queueScope = { kind: scope.kind, target: scope.target, seat: spans.seat, attribution: "active_intervals" };
    const parts = spans.spans.map(measure);
    const reasons = new Set(parts.flatMap(part => part.reasons));
    if (!parts.length) reasons.add("no_active_samples");
    if (spans.overlap) reasons.add("concurrent_items");
    const spanMs = parts.reduce((sum, part) => sum + part.spanMs, 0);
    const growth = parts.reduce((sum, part) => sum + (part.observedTokens ?? 0), 0);
    if (!Number.isSafeInteger(growth)) reasons.add("token_total_out_of_range");
    members.push({
      seat: spans.seat, nodeId: null, spanMs, reasons: [...reasons],
      samples: parts.reduce((sum, part) => sum + part.samples, 0),
      firstAt: parts[0]?.firstAt ?? null, lastAt: parts.at(-1)?.lastAt ?? null,
      observedTokens: reasons.size ? null : growth,
      tokensPerHour: reasons.size ? null : growth * HOUR_MS / spanMs,
    });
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
  const projectedMs = !queueScope && remainingTokens !== null && remainingTokens > 0 && tokensPerHour > 0 && asOf
    ? Date.parse(asOf) + Math.ceil(remainingTokens * HOUR_MS / tokensPerHour)
    : NaN;
  const projectedDate = new Date(projectedMs);
  const projectedExhaustionAt = Number.isFinite(projectedDate.getTime()) ? projectedDate.toISOString() : null;

  return {
    scope: queueScope ?? (rig ? { kind: "rig", ...rig, role: scope.role, pod: scope.pod, attribution: "current_membership" } : { kind: "seat", seat: scope.target }),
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
    note: queueScope
      ? "Estimate from seat counters during local in-progress intervals for current queue members. Includes unrelated seat work. Gaps are unmeasured. Rate is per sampled active hour. No wall-clock forecast or per-task billing."
      : "Based on captured input and output token growth within member sample spans. Unsampled time is unmeasured. Forecast assumes the observed rates continue. This is a user-supplied allowance, not provider billing or quota.",
  };
}
