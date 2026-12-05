import { configuredBudgetLabel, type ConfiguredContextBudget } from "../lib/configured-context-budget.js";
// Token / Context Usage Surface v0 (PL-012) — small ring indicator for
// per-node context-usage tier on the topology graph header.
//
// Composes alongside PL-019's activity dot. Same dot-size + ring shape
// to read as "two parallel signals" rather than competing badges.
//
// Tiers (lockstep with daemon-side computeContextHealthSummary +
// existing RigNode big-number colors):
//   - >= 80% → red    (critical)
//   - >= 60% → amber  (warning)
//   - <  60% → green  (low / ok)
//   - unknown / no data → dotted gray
//
// The thresholds are not configurable at v0; if dogfood reveals
// operator-tunable thresholds are useful, NAMED v0+1 trigger applies.

interface ContextUsageRingProps {
  percent: number | null | undefined;
  configuredBudget?: ConfiguredContextBudget | null;
  /** Claude's percentage of its auto-compact window; sets the tier when present, while the label keeps `percent`. */
  compactionPercent?: number | null;
  fresh?: boolean;
  availability?: string;
  testIdSuffix?: string;
}

export type ContextUsageTier = "critical" | "warning" | "low" | "unknown";

/** `compactionPercent`, Claude's own figure, decides the tier when present: it says how close the seat is to
 *  losing context. */
export function deriveContextTier(
  percent: number | null | undefined,
  availability?: string,
  compactionPercent?: number | null,
): ContextUsageTier {
  const basis = compactionPercent ?? percent;
  if (availability !== "known" || typeof basis !== "number") return "unknown";
  if (basis >= 80) return "critical";
  if (basis >= 60) return "warning";
  return "low";
}

const TIER_BORDER_CLASS: Record<ContextUsageTier, string> = {
  critical: "border-red-500",
  warning: "border-amber-500",
  low: "border-emerald-500",
  unknown: "border-outline border-dotted",
};

const TIER_TEXT_CLASS: Record<ContextUsageTier, string> = {
  critical: "text-red-600",
  warning: "text-amber-600",
  low: "text-green-700",
  unknown: "text-on-surface-variant",
};

export function contextUsageTextClass(
  percent: number | null | undefined,
  fresh?: boolean,
  availability?: string | null,
  compactionPercent?: number | null,
): string {
  const tier = deriveContextTier(percent, availability ?? undefined, compactionPercent);
  return `${TIER_TEXT_CLASS[tier]}${tier !== "unknown" && fresh === false ? " opacity-50" : ""}`;
}

/** Tooltip for a sample with a full-window percent: its freshness, plus Claude's compaction figure when that
 *  differs, since it is what the colour follows. */
export function contextSampleTitle(percent: number, fresh?: boolean, compactionPercent?: number | null): string {
  const sample = fresh === false ? "Context usage (stale sample)" : "Context usage (fresh)";
  return typeof compactionPercent === "number" && compactionPercent !== percent
    ? `${sample}: ${percent}% / ${compactionPercent}% compaction (Claude)`
    : sample;
}

export function ContextUsageRing({ percent, fresh, availability, testIdSuffix, configuredBudget, compactionPercent }: ContextUsageRingProps) {
  const tier = deriveContextTier(percent, availability, compactionPercent);
  const titleParts: string[] = [];
  if (tier === "unknown") {
    titleParts.push("context: unknown");
  } else {
    titleParts.push(`context: ${typeof percent === "number" ? `${percent}%` : "full window unknown"} (${tier})`);
  }
  if (tier !== "unknown" && fresh === false) titleParts.push("stale sample");
  if (typeof compactionPercent === "number") titleParts.push(`${compactionPercent}% compaction (Claude)`);
  if (configuredBudget) titleParts.push(configuredBudgetLabel(configuredBudget));
  const title = titleParts.join(" · ");

  return (
    <span
      data-testid={testIdSuffix ? `context-ring-${testIdSuffix}` : "context-ring"}
      data-context-tier={tier}
      className={`inline-block h-2.5 w-2.5 rounded-full border-2 bg-transparent ${TIER_BORDER_CLASS[tier]}${
        tier !== "unknown" && fresh === false ? " opacity-50" : ""
      }`}
      aria-label={title || "context usage"}
      title={title || "context usage"}
    />
  );
}
