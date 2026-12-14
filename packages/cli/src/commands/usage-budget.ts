export interface UsageBudgetPayload {
  scope: { kind: "seat"; seat: string } | { kind: "rig"; name: string; id: string; role?: string; pod?: string }
    | { kind: "queue" | "qitem"; target: string; seat: string };
  since: string;
  until: string;
  tokenLimit: number;
  status: "unknown" | "reached" | "remaining";
  observedTokens: number | null;
  remainingTokens: number | null;
  tokensPerHour: number | null;
  asOf: string | null;
  projectedExhaustionAt: string | null;
  projectedWithinPeriod: boolean | null;
  reasons: string[];
  members: Array<{
    seat: string;
    samples: number;
    firstAt: string | null;
    lastAt: string | null;
    reasons: string[];
  }>;
  note: string;
}

export function renderUsageBudget(report: UsageBudgetPayload): string {
  const { scope } = report;
  const target = scope.kind === "seat" ? `seat ${scope.seat}`
    : scope.kind === "rig" ? [`rig ${scope.name} (${scope.id}, current membership)`,
      scope.pod && `pod ${scope.pod}`, scope.role && `role ${scope.role}`].filter(Boolean).join(" / ")
    : `${scope.kind} ${scope.target} (estimate)`;
  const count = (value: number | null) => value === null ? "unknown" : value.toLocaleString();
  const lines = [
    `TOKEN BUDGET — ${target}`,
    `Period: [${report.since}, ${report.until})`,
    `Allowance: ${count(report.tokenLimit)}  Sampled growth: ${count(report.observedTokens)}  Remaining: ${count(report.remainingTokens)}`,
    `Rate: ${report.tokensPerHour === null ? "unknown" : `${report.tokensPerHour.toLocaleString(undefined, { maximumSignificantDigits: 6 })} tokens/hour`}`,
  ];
  if (report.status === "reached") lines.push("Allowance reached in sampled growth.");
  else if (scope.kind === "queue" || scope.kind === "qitem") lines.push("No wall-clock forecast for intermittent work.");
  else if (report.projectedExhaustionAt) {
    lines.push(`Projected exhaustion: ${report.projectedExhaustionAt} (from ${report.asOf}${report.projectedWithinPeriod ? "" : ", outside this period"})`);
  } else {
    lines.push(`Projected exhaustion: ${report.tokensPerHour === 0 ? "no finite estimate at zero rate" : "unknown"}`);
  }
  if (report.reasons.length) lines.push(`Missing evidence: ${report.reasons.join(", ")}`);
  for (const member of report.members) {
    const span = member.firstAt === null ? "no captures" : `${member.firstAt} to ${member.lastAt}`;
    const reasons = member.reasons.length ? ` (${member.reasons.join(", ")})` : "";
    lines.push(`  ${member.seat}: ${member.samples} samples, ${span}${reasons}`);
  }
  lines.push(report.note);
  return lines.join("\n");
}
