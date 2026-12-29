// Slice-04 S-A (OPR.0.5.0.4, founder re-center amendment A2) — HOST-LEVEL USAGE ROLLUP.
//
// Usage is metered per account and this deployment runs ONE account per host, so a
// usage-limit park is a HOST-level event. This module aggregates the seat-sourced
// signal rows (C3 Claude statusline lane, sealed 5b56a2a4 · C4 Codex reactive lane,
// sealed 6508330d) into ONE honest state row per (host, provider):
//
//   ok | nearing | limited (until resets_at when known) | explicit_unknown
//
// THE THREE BINDING HONESTY CONDITIONS (PM pattern check, verbatim-class):
//   (i)  host==account is a DEPLOYMENT INVARIANT and every row SAYS so in its
//        provenance — it is never presented as source-derived account
//        classification (the C3 Option-A bar stands: the statusline carries no
//        account identity and none is fabricated here). Rollup keys are
//        (host, provider) ONLY; no account id/ref ever appears in a row.
//   (ii) CONFLICTING seat windows on one host falsify the invariant for that
//        host: they surface as a first-class `conflicting_seat_windows` anomaly
//        plus an explicit_unknown host state — never a silent merge, never an
//        averaged/fabricated number. The conflicting facts stay visible.
//        #5537: the host row compares its CURRENT readings only; an old one no
//        longer conflicts. deriveUsageLimitPools still compares all of them.
//   (iii) usage-limit granularity rides ONLY what the C3 rows already carry
//        (window / usedPercent / resetsAt / asOf) — nothing coerced, nothing
//        invented. Codex has NO remaining-meter lane yet (C2 is a later seam),
//        so codex state derives from fresh reactive EXHAUSTION evidence only,
//        and its absence is an explicit unknown — never "ok" by silence.
//
// The single-daemon scope IS the host scope: rows carry host="local" (the
// reserved local host id). Multi-host aggregation is explicitly out of scope
// (the PRD's MH-lane later).

import type { ProviderKind, ProviderSignal, SignalWindow } from "./provider-types.js";
import { isReadablePercent, unreadablePercentReason, unreadableResetReason, USAGE_CLOCK_TOLERANCE_MS, USAGE_FRESH_FOR_MS } from "./usage-reading.js";

/** Nearing = the shipped default advisory threshold on the C3-carried percentage. */
export const NEARING_THRESHOLD_PERCENT = 80;

/** Same-window resets_at spread tolerated as sampling skew before it is a CONFLICT.
 *  Two seats on ONE account can read the same window seconds apart; two different
 *  accounts' reset schedules differ by far more than this. */
export const CONFLICTING_RESETS_EPSILON_MS = 120_000;

export type HostUsageState = "ok" | "nearing" | "limited" | "explicit_unknown";

export interface HostUsageWindowFact {
  window: SignalWindow | "unknown";
  usedPercent?: number;
  resetsAt?: string;
  asOf: string;
  /** The contributing seat (topology identity, never an account identity). */
  seatSession?: string;
}

export interface HostUsageConflictAnomaly {
  kind: "conflicting_seat_windows";
  window: SignalWindow | "unknown";
  seats: string[];
  evidence: string;
  asOf: string;
}

export interface HostUsageRow {
  /** The reserved LOCAL host id — this daemon's own scope (MH aggregation is out of scope). */
  host: "local";
  provider: ProviderKind;
  state: HostUsageState;
  /** For `limited`: when the limit lifts, when the source carried it. Honest absence otherwise. */
  resetsAt?: string;
  /** (iii) exactly the C3-carried granularity — never normalized-away, never invented. */
  windows: HostUsageWindowFact[];
  provenance: {
    basis: "one_account_per_host_deployment_invariant";
    note: string;
  };
  anomalies: HostUsageConflictAnomaly[];
  /** Contributing evidence refs: seat sessions (C3) / labeled reactive events (C4). */
  evidenceSeats: string[];
  unknownReason?: string;
  asOf: string;
}

const PROVENANCE_NOTE =
  "host==account is a deployment invariant of this rig (one account per host), declared by the operator — " +
  "it is not source-derived account classification, and no account identity is read or emitted.";

export interface HostUsageRollupInput {
  signals: ProviderSignal[];
  /** Deployment presence for codex (auth profiles on disk) — presence without a meter is an
   *  explicit unknown, never an omitted row (the blindside must be visible). */
  codexProfilesPresent: boolean;
  now: string;
}

export function rollupHostUsage(input: HostUsageRollupInput): HostUsageRow[] {
  const rows: HostUsageRow[] = [];

  const claude = rollupClaude(input);
  if (claude) rows.push(claude);

  const codex = rollupCodex(input);
  if (codex) rows.push(codex);

  return rows;
}

/** A Claude seat's status-line reading of one window that reports a number, whatever the number is. */
export function isStatuslineMeter(s: ProviderSignal): boolean {
  return s.sourceClass === "provider_statusline" && typeof s.usedPercent === "number";
}

/** (ii) conflict detection per window: under host==account, every seat reading the SAME
 *  window must see the SAME reset schedule (within sampling skew). A wider spread means
 *  the seats are watching DIFFERENT accounts — the invariant is falsified for this host.
 *  The caller chooses the readings: the host row passes its current ones, the usage-limit pools all of them. */
export function conflictingSeatWindows(meterRows: ProviderSignal[], now: string): HostUsageConflictAnomaly[] {
  const anomalies: HostUsageConflictAnomaly[] = [];
  const byWindow = new Map<string, ProviderSignal[]>();
  for (const s of meterRows) {
    const key = s.window ?? "unknown";
    byWindow.set(key, [...(byWindow.get(key) ?? []), s]);
  }
  for (const [windowKey, group] of byWindow) {
    const withResets = group.filter((s) => typeof s.resetsAt === "string");
    if (withResets.length < 2) continue;
    const times = withResets.map((s) => Date.parse(s.resetsAt!)).filter(Number.isFinite);
    if (times.length < 2) continue;
    if (Math.max(...times) - Math.min(...times) > CONFLICTING_RESETS_EPSILON_MS) {
      anomalies.push({
        kind: "conflicting_seat_windows",
        window: windowKey as SignalWindow | "unknown",
        seats: [...new Set(withResets.map((s) => s.seatSession).filter((x): x is string => typeof x === "string"))],
        evidence:
          `seats report divergent ${windowKey} reset schedules on one host: ` +
          withResets.map((s) => `${s.seatSession ?? "?"} resets_at=${s.resetsAt}`).join(" vs "),
        asOf: now,
      });
    }
  }
  return anomalies;
}

interface ReadingProblem {
  kind: "unreadable" | "stale";
  reason: string;
  /** its reset is known and still to come */
  resetAhead: boolean;
  /** its reset is known and has passed */
  resetPassed: boolean;
}

/** #5537: why a status-line reading says nothing about the present, or null when it does. It is current until its own
 *  `staleAfter`; without one, for USAGE_FRESH_FOR_MS after it was read. */
function readingProblem(s: ProviderSignal, now: string): ReadingProblem | null {
  const nowMs = Date.parse(now);
  const asOfMs = Date.parse(s.asOf);
  const staleAfterMs = typeof s.staleAfter === "string" ? Date.parse(s.staleAfter) : NaN;
  const resetMs = typeof s.resetsAt === "string" ? Date.parse(s.resetsAt) : null;
  const problem = (kind: ReadingProblem["kind"], reason: string): ReadingProblem => ({
    kind, reason: `${s.seatSession ?? "a seat"}'s ${s.window ?? "unnamed"} window ${reason}`,
    resetAhead: resetMs !== null && resetMs > nowMs, resetPassed: resetMs !== null && resetMs <= nowMs,
  });
  if (!isReadablePercent(s.usedPercent)) return problem("unreadable", unreadablePercentReason(s.usedPercent));
  // A readable 100% is at the limit even when its reset can't be read: then only the lift time is unknown.
  if (resetMs !== null && !Number.isFinite(resetMs) && s.usedPercent < 100) return problem("unreadable", unreadableResetReason(s.resetsAt));
  if (!Number.isFinite(asOfMs) || asOfMs - nowMs > USAGE_CLOCK_TOLERANCE_MS) return problem("unreadable", `has a reading time that can't be used: ${s.asOf}`);
  if (resetMs !== null && resetMs <= nowMs) return problem("stale", `reset at ${s.resetsAt} and was last read at ${s.asOf}`);
  const current = Number.isFinite(staleAfterMs) ? nowMs < staleAfterMs : nowMs - asOfMs <= USAGE_FRESH_FOR_MS;
  return current ? null : problem("stale", `was last read at ${s.asOf}`);
}

// ——— Claude: seat-keyed statusline readings and typed provider failures ———

function rollupClaude(input: HostUsageRollupInput): HostUsageRow | null {
  const lane = input.signals.filter((s) => s.provider === "claude");
  if (lane.length === 0) return null; // no claude deployment presence → no row
  const freshAtLimit = freshAtLimitSignals(lane, input.now);

  const meterRows = lane.filter(isStatuslineMeter);

  const windows: HostUsageWindowFact[] = meterRows.map((s) => ({
    window: s.window ?? "unknown",
    usedPercent: s.usedPercent,
    resetsAt: s.resetsAt,
    asOf: s.asOf,
    seatSession: s.seatSession,
  }));
  const evidenceSeats = [...new Set(lane.map((s) => s.seatSession).filter((x): x is string => typeof x === "string"))];

  const base: Omit<HostUsageRow, "state"> = {
    host: "local",
    provider: "claude",
    windows,
    provenance: { basis: "one_account_per_host_deployment_invariant", note: PROVENANCE_NOTE },
    anomalies: [],
    evidenceSeats,
    asOf: input.now,
  };

  if (meterRows.length === 0) {
    if (freshAtLimit.length > 0) return { ...base, state: "limited" };
    // Only explicit-unknown seat rows (absent cache / pre-first-response / api-key):
    // the host state is honestly unknown, carrying the lane's own reason.
    const reason = lane.find((s) => s.unknownReason)?.unknownReason ?? "no_usable_claude_usage_rows";
    return { ...base, state: "explicit_unknown", unknownReason: reason };
  }

  // #5537: only current, readable readings decide the state. The others stay visible in `windows`.
  const judged = meterRows.map((signal) => ({ signal, problem: readingProblem(signal, input.now) }));
  const usable = judged.filter((r) => r.problem === null).map((r) => r.signal);
  // One exception: usage can't fall before its reset, and a seat that hit its limit sends no new readings. So an old
  // 100% holds until its reset, unless a current reading of the same window says otherwise.
  const heldAtLimit = judged.filter(({ signal, problem }) => problem?.kind === "stale" && problem.resetAhead && signal.usedPercent === 100
    && !usable.some((u) => u.window === signal.window)).map((r) => r.signal);
  const deciding = [...usable, ...heldAtLimit];
  // The readings of windows that no reading decides: how full those windows are is unknown.
  const undecided = judged.filter(({ signal, problem }) => problem !== null && !deciding.some((d) => d.window === signal.window));
  // Such a window may be exhausted when its reading says 100%, or a percentage that can't be read, and its reset isn't
  // known to have passed. Then nobody knows when the limit lifts.
  const maybeExhausted = undecided.filter(({ signal, problem }) => !problem!.resetPassed
    && (signal.usedPercent === 100 || !isReadablePercent(signal.usedPercent)));
  const unknownFromUndecided = (): HostUsageRow => {
    // An unreadable value is named before an old one: it's the one somebody may have to look into.
    const problems = undecided.map((r) => r.problem!);
    const shown = problems.find((p) => p.kind === "unreadable") ?? problems[0]!;
    return { ...base, state: "explicit_unknown", unknownReason: `${shown.kind}_reading: ${shown.reason}` };
  };

  const anomalies = conflictingSeatWindows(usable, input.now);
  if (anomalies.length > 0) {
    return {
      ...base,
      state: "explicit_unknown",
      anomalies,
      unknownReason:
        "conflicting_seat_windows: divergent reset schedules falsify the one-account-per-host invariant for this host",
    };
  }

  if (deciding.length === 0) {
    if (freshAtLimit.length > 0) return { ...base, state: "limited" };
    return unknownFromUndecided();
  }

  const maxUsed = Math.max(...deciding.map((s) => s.usedPercent!));
  if (maxUsed >= 100) {
    const exhausted = deciding.filter((s) => s.usedPercent! >= 100);
    // Every exhausted window must reset before the provider limit can lift.
    // Preserve source timestamps, compare instants (not lexical offsets), and
    // omit a lift time when any window that blocks, or may block, has no usable reset evidence.
    const resets = exhausted.map((s) => s.resetsAt);
    const knownResets = resets.filter((reset): reset is string =>
      typeof reset === "string" && Number.isFinite(Date.parse(reset)),
    );
    const resetsAt = knownResets.length === resets.length && maybeExhausted.length === 0
      ? knownResets.reduce((latest, reset) => Date.parse(reset) > Date.parse(latest) ? reset : latest)
      : undefined;
    return { ...base, state: "limited", ...(resetsAt !== undefined ? { resetsAt } : {}) };
  }
  // A failure proves interruption even when an earlier meter was below 100%; it does not
  // identify a window or its reset. Preserve conflicting-window handling above this branch.
  if (freshAtLimit.length > 0) return { ...base, state: "limited" };
  if (maxUsed >= NEARING_THRESHOLD_PERCENT) return { ...base, state: "nearing" };
  // Only ok claims room, and nobody can claim it for a window whose usage is unknown.
  if (undecided.length > 0) return unknownFromUndecided();
  return { ...base, state: "ok" };
}

function freshAtLimitSignals(lane: ProviderSignal[], now: string): ProviderSignal[] {
  const nowMs = Date.parse(now);
  // At-limit exhaustion evidence = a reactive_error event row the C4 tap marked as an
  // actionable switch trigger (at_limit → allow_switch_decision; stream/stop errors are
  // advisory and are NOT usage evidence). Freshness is inclusive-expiry (BR-2 class).
  return lane.filter(
    (s) =>
      s.sourceClass === "provider_event" &&
      s.authority === "reactive_error" &&
      s.automationUse === "allow_switch_decision" &&
      typeof s.staleAfter === "string" &&
      Number.isFinite(Date.parse(s.staleAfter)) &&
      Number.isFinite(nowMs) &&
      nowMs < Date.parse(s.staleAfter),
  );
}

// ——— Codex: the C4 reactive lane (exhaustion evidence only — no meter until C2) ———

function rollupCodex(input: HostUsageRollupInput): HostUsageRow | null {
  const lane = input.signals.filter((s) => s.provider === "codex");
  if (lane.length === 0 && !input.codexProfilesPresent) return null; // no deployment presence
  const freshAtLimit = freshAtLimitSignals(lane, input.now);

  const base: Omit<HostUsageRow, "state"> = {
    host: "local",
    provider: "codex",
    windows: [], // (iii): codex carries no remaining-meter granularity yet — nothing is invented
    provenance: { basis: "one_account_per_host_deployment_invariant", note: PROVENANCE_NOTE },
    anomalies: [],
    evidenceSeats: freshAtLimit.map((s) => `reactive_event asOf=${s.asOf}`),
    asOf: input.now,
  };

  if (freshAtLimit.length > 0) {
    const resets = freshAtLimit
      .map((s) => s.resetsAt)
      .filter((x): x is string => typeof x === "string")
      .sort();
    return { ...base, state: "limited", ...(resets[0] !== undefined ? { resetsAt: resets[0] } : {}) };
  }

  return {
    ...base,
    state: "explicit_unknown",
    unknownReason:
      "no usage meter for codex on this host yet (the app-server read lane is a later seam); no fresh at-limit evidence either way",
  };
}
