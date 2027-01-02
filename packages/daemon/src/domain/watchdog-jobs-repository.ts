import { contextSampleOwnership } from "./context-sample-ownership.js";
import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { parseDocument, stringify } from "yaml";
import { ulid } from "ulid";
import { readCompactionCondition, type CompactionCondition } from "./compaction-observations.js";
import { readRunnerObservation } from "./agent-activity-store.js";
import { resolveExternalCliNode, resolveGuardTarget } from "./seat-delivery-guard.js";
import { reusedStatement } from "../db/reused-statement.js";
import { physicalSessionName } from "./session-registry.js";
import { LAST_DATE_MS } from "./watchdog-due.js";
import { RIG_DOWN_STOP_REASON } from "./declared-watchdogs.js";
import { retargetedJobSpec, sameValue } from "./yaml-spec-edit.js";
import { pinWatchdogSeatOwner } from "./seat-address-identity.js";

/**
 * Watchdog jobs repository (PL-004 Phase C; extended in Phase D).
 *
 * Owns all reads/writes against `watchdog_jobs`. Pure persistence; no
 * event-bus, no scheduler, no policy dispatch. Composed by the
 * scheduler and policy engine.
 *
 * Accepted policy values include the orch-ratified Phase C set plus
 * daemon-native workflow, idle-gate, and context-usage conditions:
 *   - periodic-reminder (Phase C)
 *   - artifact-pool-ready (Phase C)
 *   - edge-artifact-required (Phase C)
 *   - workflow-keepalive (Phase D)
 *   - idle-gate-qitem
 *   - context-usage-threshold
 *
 * PHASE_C_POLICIES retained as a deprecated alias for callers that
 * still reference it; new code uses PHASE_D_POLICIES.
 */

export const PHASE_D_POLICIES = [
  "periodic-reminder",
  "artifact-pool-ready",
  "edge-artifact-required",
  "workflow-keepalive",
  // OPR.0.4.3.16 — idle-seat gate watchdog. DB-backed (queue_items) + the
  // shared arbitrated SeatActivityService oracle, injected at startup
  // via WatchdogPolicyEngine additionalPolicies (like workflow-keepalive).
  "idle-gate-qitem",
  "context-usage-threshold",
  // OPR.0.5.6.24 F-14 — one rig-level parked-owner consumer: joins claimed
  // open obligations with the ARBITRATED idle verdict into one wake per park
  // episode. Injected via additionalPolicies like idle-gate-qitem.
  "parked-owner-consumer",
  // OPR.0.5.6.1 AM-F1 — the delivery rules engine's two timing legs, on THIS
  // substrate by ruling (no third timer engine): the one-shot away-escalation
  // deferral and the repeating C/D digest window flush. Injected via
  // additionalPolicies like parked-owner-consumer.
  "delivery-deferral",
  "delivery-digest-flush",
  // Quiet hours: one release job per quiet window, posting what was held once quiet is off.
  "quiet-release",
  // A person's mode ends at its scheduled end: one job per application.
  "mode-scheduled-end",
  // Seat pool (#3395): one job per model member with a `pool` block, ensured by the daemon on launch, re-apply and
  // daemon start once the job is armed (see seat-pool-registration.ts).
  "seat-pool",
  // 0.8.7 slice 05: a seat's lead hears once per sustained episode that the seat sits idle with no work. Registered per
  // seat or per rig, off otherwise. Injected via additionalPolicies like parked-owner-consumer.
  "idle-lead-notice",
] as const;

/**
 * Policies daemon start ensures one active-or-stopped row for, keyed by the exact target session
 * (`ensureAutoRegistrationAtStartup`). `idle-gate-qitem` is left out: its key is the seat's whole
 * set of session aliases, and startup only audits it. `seat-pool` is left out too: it is also keyed by
 * aliases, and its own daemon-start loop passes them to `ensureAutoRegistrationAtStartup`; on launch and
 * re-apply its ensure reports duplicates without picking one. So a hand registration never replaces (and
 * so never restarts) a job an operator stopped.
 */
export const AUTO_REGISTERED_POLICIES: readonly string[] = [
  "parked-owner-consumer",
  "delivery-digest-flush",
];

/** @deprecated since Phase D — use PHASE_D_POLICIES. */
export const PHASE_C_POLICIES = PHASE_D_POLICIES;

export type WatchdogPolicyName = (typeof PHASE_D_POLICIES)[number];

export type WatchdogJobState = "active" | "stopped" | "terminal";
export const WATCHDOG_JOB_STATES: readonly WatchdogJobState[] = ["active", "stopped", "terminal"];

/** Issue #1180 — watchdog context samples share the compact-display freshness
 *  window (ContextUsageStore.FRESHNESS_THRESHOLD_MS): a seat only samples on a
 *  turn, so a reading older than this is a frozen estimate, not a trigger. */
export const CONTEXT_SAMPLE_FRESHNESS_MS = 600_000;

export interface WatchdogJob {
  jobId: string;
  policy: WatchdogPolicyName;
  specYaml: string;
  targetSession: string;
  intervalSeconds: number;
  activeWakeIntervalSeconds: number | null;
  scanIntervalSeconds: number | null;
  lastEvaluationAt: string | null;
  lastFireAt: string | null;
  actionable: boolean;
  lastActionableAt: string | null;
  state: WatchdogJobState;
  registeredBySession: string;
  registeredAt: string;
  terminalReason: string | null;
  /** (e/Class-B) atom-B generation of the occupant that armed this job; null = UNKNOWN/pre-063. */
  registeredByGeneration: string | null;
  /** (i-c) opt-in target occupant-generation this wake is bound to; null = ROLE-bound (fire at whoever
   *  occupies the seat name). Only a non-null value opts the job into the fire-time gen-gate. */
  targetGeneration: string | null;
  /** Transcript-byte condition state. Null on every other policy. */
  watchedFilePath: string | null;
  /** Occupant generation that qualified watchedFilePath. */
  watchedFileGeneration: string | null;
  /** Transcript binding for byte thresholds; null when the job does not use one. */
  bindingState: "pending-binding" | "bound" | null;
  thresholdBytes: number | null;
  /** Issue #1180 — per-watchdog token threshold; null = not token-gated. */
  thresholdTokens: number | null;
  /** Issue #1180 — per-watchdog percent-of-seat-window threshold; null = not percent-gated. */
  thresholdPercent: number | null;
  /** Issue #4219 — fire when the current occupant's own-compaction count reaches this; null = not count-gated. */
  thresholdCompactions: number | null;
  /** Issue #4219 — fire when the latest own compaction's tokens after reach (are at or above) this; null = not floor-gated. */
  thresholdFloorTokens: number | null;
  requiresJobId: string | null;
  /** The latest occupant generation for which this threshold fired. */
  lastFiredGeneration: string | null;
  /** The condition this job last told its target about; null when none. */
  lastFiredCondition: string | null;
  /** #4398: set only on a job a rig's `watchdogs:` list declared: the rig's name, the rig that owns it now, and the
   *  declaration's id. Null on every other job. */
  declaredRigName: string | null;
  declaredRigId: string | null;
  declarationId: string | null;
  /** #5132: when an operator paused this job (`rig watchdog pause`); null when it isn't paused. A paused job stays
   *  `active`: the scheduler leaves it out until it is resumed. */
  pausedAt: string | null;
  /** #5132: when the scheduler resumes a paused job on its own (an ISO UTC time); null = no end, resumed by hand. */
  pausedUntil: string | null;
  /** #5132: the operator's note on why the job is paused. */
  pauseReason: string | null;
}

export function isGeneratedContinuityWatch(input: Pick<WatchdogJob, "registeredBySession" | "specYaml">): boolean {
  return input.registeredBySession === "daemon@kernel" &&
    input.specYaml.includes("generated_by: continuity-policy-materializer") &&
    /continuity_mode: (managed-compaction|apprentice-handover)/.test(input.specYaml);
}

export interface RegisterWatchdogJobInput {
  policy: string;
  specYaml: string;
  targetSession: string;
  intervalSeconds: number;
  activeWakeIntervalSeconds?: number | null;
  scanIntervalSeconds?: number | null;
  registeredBySession: string;
  /** (i-c) opt-in: the occupant-generation this wake is bound to. Omit/null = ROLE-bound (the common
   *  case — fires at whoever occupies the seat, unchanged). Non-null opts into the fire-time gen-gate. */
  targetGenerationUuid?: string | null;
  watchedFilePath?: string | null;
  thresholdBytes?: number | null;
  thresholdTokens?: number | null;
  thresholdPercent?: number | null;
  thresholdCompactions?: number | null;
  thresholdFloorTokens?: number | null;
  requiresJobId?: string | null;
  /** #4398: a declared job's identity (all three or none); see WatchdogJob.declarationId. */
  declared?: { rigName: string; rigId: string; declarationId: string } | null;
}

export type EnsureAutoRegistrationInput = RegisterWatchdogJobInput;

interface JobRow {
  job_id: string;
  policy: string;
  spec_yaml: string;
  target_session: string;
  interval_seconds: number;
  active_wake_interval_seconds: number | null;
  scan_interval_seconds: number | null;
  last_evaluation_at: string | null;
  last_fire_at: string | null;
  actionable: number;
  last_actionable_at: string | null;
  state: string;
  registered_by_session: string;
  registered_at: string;
  terminal_reason: string | null;
  registered_by_generation_uuid?: string | null;
  target_generation_uuid?: string | null;
  watched_file_path?: string | null;
  watched_file_generation_uuid?: string | null;
  threshold_bytes?: number | null;
  threshold_tokens?: number | null;
  threshold_percent?: number | null;
  threshold_compactions?: number | null;
  threshold_floor_tokens?: number | null;
  requires_job_id?: string | null;
  last_fired_generation_uuid?: string | null;
  last_fired_condition?: string | null;
  declared_rig_name?: string | null;
  declared_rig_id?: string | null;
  declaration_id?: string | null;
  paused_at?: string | null;
  paused_until?: string | null;
  pause_reason?: string | null;
}

export class WatchdogJobsError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "WatchdogJobsError";
  }
}

/** Preserve optional cadence conversion while rejecting an uncomputable scan. */
export function validateCadences(input: Pick<RegisterWatchdogJobInput, "intervalSeconds" | "scanIntervalSeconds">): void {
  if (!Number.isInteger(input.intervalSeconds) || input.intervalSeconds <= 0) {
    throw new WatchdogJobsError("interval_invalid", `interval_seconds must be a positive integer (got ${String(input.intervalSeconds)})`,
      { field: "interval_seconds", intervalSeconds: input.intervalSeconds });
  }
  const scan: unknown = input.scanIntervalSeconds;
  // better-sqlite3 flattens one array level in positional arguments. Preserve
  // successful single-value arrays, but refuse values that cannot bind one cell.
  const boundScan = Array.isArray(scan) ? (scan.length === 1 ? scan[0] : undefined) : scan;
  const bindableBigint = typeof boundScan === "bigint"
    && boundScan >= -(2n ** 63n) && boundScan <= 2n ** 63n - 1n;
  const bindable = boundScan === null || typeof boundScan === "number" || typeof boundScan === "string"
    || bindableBigint || Buffer.isBuffer(boundScan);
  if (scan != null && (!bindable || !Number.isFinite(Number(scan)))) {
    throw new WatchdogJobsError("interval_invalid", `scan_interval_seconds cannot be turned into a cadence (got ${String(scan)})`,
      { field: "scan_interval_seconds", intervalSeconds: scan });
  }
  // An interval whose next run a Date can't hold can't be scheduled or shown: a park with one already fails and rolls back,
  // and an update or registration is refused the same way here, before anything is stored. (A scan interval keeps its
  // native binding range; a reader shows a due time it can't hold as unknown.)
  if (Date.now() + input.intervalSeconds * 1000 > LAST_DATE_MS) {
    throw new WatchdogJobsError("interval_invalid",
      `interval_seconds is too long to schedule (got ${input.intervalSeconds}): its next run would fall after the latest date a timer can hold`,
      { field: "interval_seconds", intervalSeconds: input.intervalSeconds });
  }
}

/** Defensive additive-column detect (mirrors queue-repository's detectQueueColumn): a harness whose
 *  db predates migration 063 lacks the generation columns, so writers degrade instead of throwing. */
function detectWatchdogColumn(db: Database.Database, columnName: string): boolean {
  try {
    return db.prepare("PRAGMA table_info(watchdog_jobs)").all()
      .some((row) => (row as { name?: string }).name === columnName);
  } catch {
    return false;
  }
}

/** A spec's parsed values apart from its recipient, compared with sameValue: key order alone doesn't make two equal
 *  schedules differ, and nothing is written back. */
function scheduleWithoutRecipient(specYaml: string): Record<string, unknown> | null {
  try {
    const document = parseDocument(specYaml);
    if (document.errors.length || !document.contents) return null;
    const value = document.toJSON() as Record<string, unknown> | null;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const target = value.target;
    if (typeof target === "string" || target === undefined || target === null) value.target = null;
    else if (typeof target === "object" && !Array.isArray(target)) {
      const otherTargetFacts = { ...(target as Record<string, unknown>) };
      delete otherTargetFacts.session;
      value.target = Object.keys(otherTargetFacts).length > 0 ? otherTargetFacts : null;
    } else return null;
    return value;
  } catch {
    return null;
  }
}

/** #4420: whether two stored specs are the same apart from the reminder's recipient, as a seat move's retarget leaves
 *  them (retargetForMove). Not when either is missing or doesn't parse. */
export function sameSpecApartFromRecipient(left: string | undefined, right: string | undefined): boolean {
  if (left === undefined || right === undefined) return false;
  const schedule = scheduleWithoutRecipient(left);
  const other = scheduleWithoutRecipient(right);
  return schedule !== null && other !== null && sameValue(schedule, other);
}

export class WatchdogJobsRepository {
  private readonly hasGenColumn: boolean;
  private readonly hasTargetGenColumn: boolean;
  private readonly hasContextUsageColumns: boolean;
  private readonly hasWatchedFileGenerationColumn: boolean;
  private readonly hasThresholdUnitsColumns: boolean;
  private readonly hasCompactionUnitsColumns: boolean;
  private readonly hasDeclaredColumns: boolean;
  private readonly hasPauseColumns: boolean;
  /** Per job, the spec and interval a caller's update replaced, for a delivery still in flight (see updateInPlace). */
  private readonly updatedFrom = new Map<string, Array<{ specYaml: string; intervalSeconds: number }>>();
  /** Per job, the schedule its delivery in flight started under (see deliverySchedule). */
  private readonly inFlight = new Map<string, { specYaml: string; intervalSeconds: number }>();
  constructor(
    private readonly db: Database.Database,
    private readonly now: () => Date = () => new Date(),
    // GHOST-STAGE (e/Class-B): resolve the ARMING occupant's atom-B generation so a job carries the
    // generation that registered it. null/absent ⇒ UNKNOWN → the column stays NULL and the swap-time
    // gen predicate never matches it (never dropped on unknown). Injected in startup (SessionRegistry).
    private readonly resolveOccupantGeneration?: (sessionName: string) => string | null,
  ) {
    this.hasGenColumn = detectWatchdogColumn(db, "registered_by_generation_uuid");
    this.hasTargetGenColumn = detectWatchdogColumn(db, "target_generation_uuid");
    this.hasContextUsageColumns = detectWatchdogColumn(db, "last_fired_generation_uuid");
    this.hasWatchedFileGenerationColumn = detectWatchdogColumn(db, "watched_file_generation_uuid");
    this.hasThresholdUnitsColumns = detectWatchdogColumn(db, "threshold_tokens");
    this.hasCompactionUnitsColumns = detectWatchdogColumn(db, "threshold_compactions");
    this.hasDeclaredColumns = detectWatchdogColumn(db, "declaration_id");
    this.hasPauseColumns = detectWatchdogColumn(db, "paused_at");
  }

  /**
   * Issue #1180 — exactly one threshold unit per context-usage-threshold job:
   * transcript bytes (legacy), sampled tokens, or percent of the seat's window.
   */
  private validateThresholdUnits(input: RegisterWatchdogJobInput): void {
    const hasBytes = input.thresholdBytes != null;
    const hasTokens = input.thresholdTokens != null;
    const hasPercent = input.thresholdPercent != null;
    const hasCompactions = input.thresholdCompactions != null;
    const hasFloor = input.thresholdFloorTokens != null;
    if (Number(hasBytes) + Number(hasTokens) + Number(hasPercent) + Number(hasCompactions) + Number(hasFloor) !== 1) {
      throw new WatchdogJobsError(
        "threshold_invalid",
        "context-usage-threshold requires exactly one of threshold_bytes, threshold_tokens, threshold_percent, threshold_compactions, or threshold_floor_tokens",
        {
          thresholdBytes: input.thresholdBytes ?? null,
          thresholdTokens: input.thresholdTokens ?? null,
          thresholdPercent: input.thresholdPercent ?? null,
          thresholdCompactions: input.thresholdCompactions ?? null,
          thresholdFloorTokens: input.thresholdFloorTokens ?? null,
        },
      );
    }
    for (const [name, has, value] of [["threshold_compactions", hasCompactions, input.thresholdCompactions], ["threshold_floor_tokens", hasFloor, input.thresholdFloorTokens]] as const) {
      if (has && (!Number.isSafeInteger(value) || (value ?? 0) <= 0)) {
        throw new WatchdogJobsError("threshold_invalid", `${name} must be a positive integer (got ${String(value)})`);
      }
    }
    if (hasBytes && (!Number.isInteger(input.thresholdBytes) || (input.thresholdBytes ?? 0) <= 0)) {
      throw new WatchdogJobsError(
        "threshold_invalid",
        `threshold_bytes must be a positive integer (got ${String(input.thresholdBytes)})`,
      );
    }
    if (hasTokens && (!Number.isInteger(input.thresholdTokens) || (input.thresholdTokens ?? 0) <= 0)) {
      throw new WatchdogJobsError(
        "threshold_invalid",
        `threshold_tokens must be a positive integer (got ${String(input.thresholdTokens)})`,
      );
    }
    if (
      hasPercent &&
      (!Number.isFinite(input.thresholdPercent) ||
        (input.thresholdPercent ?? 0) <= 0 ||
        (input.thresholdPercent ?? 0) > 100)
    ) {
      throw new WatchdogJobsError(
        "threshold_invalid",
        `threshold_percent must be a number from 0 (exclusive) to 100 (got ${String(input.thresholdPercent)})`,
      );
    }
  }

  /**
   * Issue #1180 — the latest context-usage sample recorded for a seat under its
   * CURRENT occupant, using the same writer identity as ContextUsageStore. Null = no usable
   * sample; the caller decides between skip and terminal.
   */
  findContextUsageForSession(
    targetSession: string,
    occupantGeneration: string | null,
  ): {
    usedPercentage: number | null;
    contextWindowSize: number | null;
    usedTokens: number | null;
    sampledAt: string | null;
    fresh: boolean;
  } | null {
    if (!occupantGeneration) return null;
    const sessionName = physicalSessionName(this.db, targetSession);
    const seat = this.db.prepare(`SELECT s.node_id AS nodeId, n.runtime AS runtime
      FROM sessions s JOIN nodes n ON n.id = s.node_id
      JOIN occupant_tenures AS tenure ON tenure.node_id = s.node_id AND tenure.generation_uuid = ?
      WHERE s.session_name = ? ORDER BY s.id DESC LIMIT 1`).get(occupantGeneration, sessionName) as
      { nodeId: string; runtime: string | null } | undefined;
    // A runner report that carries only a count cannot answer a percentage question, so it must not
    // pre-empt a stored sample that can: a percentage rule that stops evaluating silently stops
    // the watchdog firing. The runner reading is kept as the fallback for when no stored sample can answer.
    let runnerSample: { usedPercentage: number | null; contextWindowSize: number | null; usedTokens: number | null;
      sampledAt: string | null; fresh: boolean } | null = null;
    if (seat) {
      const read = readRunnerObservation(this.db, new Date(), seat.nodeId, "context",
        { freshnessMs: Number.POSITIVE_INFINITY, ...(seat.runtime ? { runtime: seat.runtime } : {}) });
      if (read.report && contextSampleOwnership(this.db, seat.nodeId,
        { occupantGeneration: read.report.generation }, occupantGeneration) === "current") {
        const context = read.report.observations.context!;
        const contextWindowSize = context.windowTokens ?? null;
        const usedPercentage = context.usedPercentage ?? (context.usedTokens !== undefined && contextWindowSize != null && contextWindowSize > 0
          ? context.usedTokens / contextWindowSize * 100 : null);
        const sampledAt = read.report.occurredAt;
        const sampledMs = Date.parse(sampledAt), now = Date.now();
        runnerSample = { usedPercentage, contextWindowSize,
          usedTokens: context.usedTokens ?? (usedPercentage != null && contextWindowSize != null && contextWindowSize > 0
            ? Math.round(usedPercentage / 100 * contextWindowSize) : null),
          sampledAt,
          fresh: Number.isFinite(sampledMs) && sampledMs <= now && now - sampledMs < CONTEXT_SAMPLE_FRESHNESS_MS };
        if (usedPercentage != null && runnerSample.fresh) return runnerSample;
      }
    }
    const row = this.db
      .prepare(
        `SELECT usage.*
           FROM sessions AS session
           JOIN occupant_tenures AS tenure
             ON tenure.node_id = session.node_id
            AND tenure.generation_uuid = ?
           JOIN context_usage AS usage
             ON usage.node_id = session.node_id
          WHERE session.session_name = ?
            AND usage.session_name = ?
            AND usage.availability = 'known'
            AND COALESCE(usage.source, '') != 'runner_reported'
            AND usage.sampled_at IS NOT NULL
          ORDER BY session.id DESC
          LIMIT 1`,
      )
      .get(occupantGeneration, sessionName, sessionName) as {
      node_id: string;
      session_id: string | null;
      session_name: string | null;
      occupant_generation?: string | null;
      used_percentage: number | null;
      context_window_size: number | null;
      total_input_tokens: number | null;
      total_output_tokens: number | null;
      sampled_at: string | null;
    } | undefined;
    if (!row || contextSampleOwnership(this.db, row.node_id, { sessionId: row.session_id,
      sessionName: row.session_name, occupantGeneration: row.occupant_generation }, occupantGeneration) !== "current") return runnerSample;
    const contextWindowSize = row.context_window_size ?? null;
    const usedPercentage = row.used_percentage ?? null;
    // Token estimate: seat-reported totals when present (Codex token_count),
    // otherwise the reported percentage of the reported window (Claude statusline).
    const sampledTotal = row.total_input_tokens != null && row.total_output_tokens != null
      ? row.total_input_tokens + row.total_output_tokens
      : null;
    const usedTokens = sampledTotal != null
      ? sampledTotal
      : usedPercentage != null && contextWindowSize != null && contextWindowSize > 0
        ? Math.round((usedPercentage / 100) * contextWindowSize)
        : null;
    const sampledAt = row.sampled_at ?? null;
    const sampledMs = sampledAt ? Date.parse(sampledAt) : NaN;
    const fresh = Number.isFinite(sampledMs)
      && Date.now() - sampledMs >= 0
      && Date.now() - sampledMs < CONTEXT_SAMPLE_FRESHNESS_MS;
    return { usedPercentage, contextWindowSize, usedTokens, sampledAt, fresh };
  }

  register(input: RegisterWatchdogJobInput): WatchdogJob {
    if (!PHASE_D_POLICIES.includes(input.policy as WatchdogPolicyName)) {
      throw new WatchdogJobsError(
        "policy_unknown",
        `unknown watchdog policy '${input.policy}'; Phase D v1 supports: ${PHASE_D_POLICIES.join(", ")}`,
        { policy: input.policy, supported: [...PHASE_D_POLICIES] },
      );
    }
    validateCadences(input);
    if (!input.targetSession || !input.targetSession.includes("@")) {
      throw new WatchdogJobsError(
        "target_session_invalid",
        `target_session must be canonical '<member>@<rig>' (got '${input.targetSession}')`,
        { targetSession: input.targetSession },
      );
    }
    const isContextUsageThreshold = input.policy === "context-usage-threshold";
    if (isContextUsageThreshold && !this.hasContextUsageColumns) {
      throw new WatchdogJobsError(
        "context_usage_schema_missing",
        "context-usage-threshold requires migration 074_context_usage_watchdog",
      );
    }
    if (isContextUsageThreshold) {
      if (
        (input.thresholdTokens != null || input.thresholdPercent != null) &&
        !this.hasThresholdUnitsColumns
      ) {
        throw new WatchdogJobsError(
          "context_usage_schema_missing",
          "context-usage-threshold token/percent units require migration 124_context_usage_watchdog_units",
        );
      }
      if ((input.thresholdCompactions != null || input.thresholdFloorTokens != null) && !this.hasCompactionUnitsColumns) {
        throw new WatchdogJobsError(
          "context_usage_schema_missing",
          "context-usage-threshold compaction units require migration 214_watchdog_compaction_units",
        );
      }
      this.validateThresholdUnits(input);
    }
    // Issue #1180: token/percent jobs measure the seat's sampled context use,
    // not a transcript file — only byte-gated jobs need a watched file.
    const byteGated = isContextUsageThreshold && input.thresholdBytes != null;
    if (byteGated && !input.watchedFilePath && !isGeneratedContinuityWatch(input)) {
      throw new WatchdogJobsError(
        "watched_file_unresolved",
        `no transcript file could be resolved for ${input.targetSession}`,
        { targetSession: input.targetSession },
      );
    }
    if (isContextUsageThreshold && input.requiresJobId && !this.getById(input.requiresJobId)) {
      throw new WatchdogJobsError(
        "requires_job_not_found",
        `required watchdog job ${input.requiresJobId} does not exist`,
        { requiresJobId: input.requiresJobId },
      );
    }
    const jobId = ulid();
    const registeredAt = this.now().toISOString();
    // (e/Class-B): stamp the ARMING occupant's generation so a swap can drop THIS gen's armed jobs
    // (a stale wake firing into the successor's context is the ghost). NULL when unresolved/pre-063.
    const registeredByGeneration = this.hasGenColumn
      ? (this.resolveOccupantGeneration?.(input.registeredBySession) ?? null)
      : null;
    // (i-c) opt-in TARGET generation: caller-supplied (NULL = role-bound). Stored only when the 066
    // column exists; pre-066 dbs silently degrade the opt-in to role-bound. 066 ⟹ 063 (additive order).
    const targetGenerationUuid = this.hasTargetGenColumn ? (input.targetGenerationUuid ?? null) : null;
    const watchedFileGeneration = isContextUsageThreshold && input.watchedFilePath
      ? (this.resolveOccupantGeneration?.(input.targetSession) ?? null)
      : null;
    const columns = [
      "job_id", "policy", "spec_yaml", "target_session", "interval_seconds",
      "active_wake_interval_seconds", "scan_interval_seconds", "state",
      "registered_by_session", "registered_at",
    ];
    const values: unknown[] = [
      jobId, input.policy, input.specYaml, input.targetSession, input.intervalSeconds,
      input.activeWakeIntervalSeconds ?? null, input.scanIntervalSeconds ?? null, "active",
      input.registeredBySession, registeredAt,
    ];
    if (this.hasGenColumn) {
      columns.push("registered_by_generation_uuid");
      values.push(registeredByGeneration);
    }
    if (this.hasTargetGenColumn) {
      columns.push("target_generation_uuid");
      values.push(targetGenerationUuid);
    }
    if (this.hasContextUsageColumns) {
      columns.push(
        "watched_file_path",
        "threshold_bytes",
        "requires_job_id",
        "last_fired_generation_uuid",
      );
      values.push(
        isContextUsageThreshold ? input.watchedFilePath : null,
        isContextUsageThreshold ? input.thresholdBytes : null,
        isContextUsageThreshold ? (input.requiresJobId ?? null) : null,
        null,
      );
    }
    if (this.hasThresholdUnitsColumns) {
      columns.push("threshold_tokens", "threshold_percent");
      values.push(
        isContextUsageThreshold ? (input.thresholdTokens ?? null) : null,
        isContextUsageThreshold ? (input.thresholdPercent ?? null) : null,
      );
    }
    if (this.hasCompactionUnitsColumns) {
      columns.push("threshold_compactions", "threshold_floor_tokens");
      values.push(
        isContextUsageThreshold ? (input.thresholdCompactions ?? null) : null,
        isContextUsageThreshold ? (input.thresholdFloorTokens ?? null) : null,
      );
    }
    if (this.hasWatchedFileGenerationColumn) {
      columns.push("watched_file_generation_uuid");
      values.push(watchedFileGeneration);
    }
    if (input.declared) {
      if (!this.hasDeclaredColumns) {
        throw new WatchdogJobsError("declared_schema_missing", "a rig-declared watchdog requires migration 224_rig_declared_watchdogs");
      }
      columns.push("declared_rig_name", "declared_rig_id", "declaration_id");
      values.push(input.declared.rigName, input.declared.rigId, input.declared.declarationId);
    }
    this.db
      .prepare(
        `INSERT INTO watchdog_jobs (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      )
      .run(...values);
    pinWatchdogSeatOwner(this.db, jobId, input.targetSession);
    return this.getByIdOrThrow(jobId);
  }

  /**
   * Issue #4219 — what a count or floor condition reads for a seat: its current occupant's own compactions since launch,
   * from the cached reader (the one reading path; nothing is counted here). The seat is the node the name addresses (as the
   * target generation resolves it, else the one external-CLI seat of that name), its runtime from the node.
   * Null = the name resolves to no node (the policy treats it as unknown).
   */
  findCompactionConditionForSession(targetSession: string): CompactionCondition | null {
    // The node the name addresses, as the target generation resolves it (never the newest session row by name: an
    // archived rig's seat can hold that), else the one external-CLI seat of that name.
    const nodeId = resolveGuardTarget(this.db, targetSession)?.nodeId ?? resolveExternalCliNode(this.db, targetSession)?.nodeId ?? null;
    if (!nodeId) return null;
    const node = this.db.prepare("SELECT runtime FROM nodes WHERE id = ?").get(nodeId) as { runtime: string | null } | undefined;
    return node ? readCompactionCondition(this.db, nodeId, node.runtime) : null;
  }

  /** Transcript path sampled during the requested seat occupant generation. */
  findTranscriptPath(
    targetSession: string,
    occupantGeneration = this.resolveOccupantGeneration?.(targetSession) ?? null,
  ): string | null {
    if (!occupantGeneration) return null;
    const row = this.db
      .prepare(
        `SELECT usage.node_id, usage.session_id, usage.session_name, usage.occupant_generation, usage.transcript_path
           FROM sessions AS session
           JOIN occupant_tenures AS tenure
             ON tenure.node_id = session.node_id
            AND tenure.generation_uuid = ?
           JOIN context_usage AS usage
             ON usage.node_id = session.node_id
          WHERE session.session_name = ?
            AND usage.session_name = ?
            AND usage.transcript_path IS NOT NULL
            AND usage.transcript_path != ''
            AND usage.sampled_at IS NOT NULL
          ORDER BY session.id DESC
          LIMIT 1`,
      )
      .get(occupantGeneration, targetSession, targetSession) as { node_id: string; session_id: string | null;
        session_name: string | null; occupant_generation: string | null; transcript_path: string } | undefined;
    if (!row || contextSampleOwnership(this.db, row.node_id, { sessionId: row.session_id,
      sessionName: row.session_name, occupantGeneration: row.occupant_generation }, occupantGeneration) !== "current") return null;
    return row.transcript_path;
  }

  recordWatchedFileBinding(jobId: string, watchedFilePath: string, occupantGeneration: string): void {
    if (!this.hasWatchedFileGenerationColumn) {
      throw new WatchdogJobsError(
        "context_usage_generation_schema_missing",
        "context-usage-threshold generation binding requires migration 075_context_usage_watchdog_generation",
      );
    }
    this.db
      .prepare(
        `UPDATE watchdog_jobs
            SET watched_file_path = ?, watched_file_generation_uuid = ?
          WHERE job_id = ?`,
      )
      .run(watchedFilePath, occupantGeneration, jobId);
  }

  recordThresholdFire(jobId: string, occupantGeneration: string, firedAt: string): void {
    if (!this.hasContextUsageColumns) {
      throw new WatchdogJobsError(
        "context_usage_schema_missing",
        "context-usage-threshold requires migration 074_context_usage_watchdog",
      );
    }
    this.db
      .prepare(
        `UPDATE watchdog_jobs
         SET last_fired_generation_uuid = ?, last_evaluation_at = ?, last_fire_at = ?
         WHERE job_id = ?`,
      )
      .run(occupantGeneration, firedAt, firedAt, jobId);
  }

  /**
   * Ensure the daemon-owned, role-bound auto-registration tuple has exactly
   * one nonterminal row. Stopped is an operator opt-out and is therefore as
   * durable as active; terminal-only history is replaced. The table has no
   * uniqueness constraint, so every matching row must be inspected.
   */
  ensureAutoRegistration(
    input: EnsureAutoRegistrationInput,
    historicalTargetSessions: string[] = [input.targetSession],
  ): WatchdogJob {
    validateCadences(input);
    const existing = this.findAutoRegistration(
      input.policy,
      input.targetSession,
      input.targetGenerationUuid ?? null,
      historicalTargetSessions,
    );
    if (existing) {
      this.db.prepare(
        `UPDATE watchdog_jobs
            SET spec_yaml = ?, target_session = ?, interval_seconds = ?,
                active_wake_interval_seconds = ?, scan_interval_seconds = ?
          WHERE job_id = ?`,
      ).run(
        input.specYaml,
        input.targetSession,
        input.intervalSeconds,
        input.activeWakeIntervalSeconds ?? null,
        input.scanIntervalSeconds ?? null,
        existing.jobId,
      );
      pinWatchdogSeatOwner(this.db, existing.jobId, input.targetSession);
      return this.getByIdOrThrow(existing.jobId);
    }
    return this.register(input);
  }

  /**
   * `ensureAutoRegistration` for daemon start (#3437): when the tuple already holds more than one
   * active/stopped row, keep one (a stopped row wins, as an operator opt-out; otherwise the newest),
   * retire the rest as terminal, warn with every job id, and ensure again. Startup never aborts on it.
   * `historicalTargetSessions` are the target's other names, as `ensureAutoRegistration` takes them: the rows under
   * any of them count as one tuple (by default only the target's own name, as before).
   */
  ensureAutoRegistrationResolvingDuplicates(
    input: EnsureAutoRegistrationInput,
    warn: (message: string) => void,
    historicalTargetSessions: string[] = [input.targetSession],
  ): WatchdogJob {
    try {
      return this.ensureAutoRegistration(input, historicalTargetSessions);
    } catch (error) {
      if (!(error instanceof WatchdogJobsError) || error.code !== "auto_registration_ambiguous") throw error;
    }
    const targetGenerationUuid = input.targetGenerationUuid ?? null;
    const rows = this.listAliasTuples(input.policy, historicalTargetSessions, targetGenerationUuid)
      .filter((row) => row.state === "active" || row.state === "stopped");
    const kept = [...rows].reverse().find((row) => row.state === "stopped") ?? rows[rows.length - 1]!;
    const retired = rows.filter((row) => row.jobId !== kept.jobId);
    this.db.transaction(() => {
      for (const row of retired) {
        this.markTerminal(
          row.jobId,
          `superseded: duplicate of ${kept.jobId}, retired at daemon start (auto_registration_ambiguous); was ${row.state}`,
        );
      }
    })();
    warn(
      `[watchdog] ${input.policy}/${input.targetSession} had ${rows.length} active/stopped jobs; ` +
      `kept ${kept.jobId} (${kept.state}) and retired ${retired.map((row) => `${row.jobId} (${row.state})`).join(", ")} as terminal. ` +
      (kept.state !== "stopped"
        ? `No action needed.`
        : AUTO_REGISTERED_POLICIES.includes(input.policy)
          ? `To turn it back on, run 'rig watchdog register' for the same policy and target; it now replaces the stopped job.`
          : `It stays stopped: the daemon never restarts a job an operator stopped.`),
    );
    return this.ensureAutoRegistration(input, historicalTargetSessions);
  }

  /**
   * Daemon start, one target at a time (#3437): `ensureAutoRegistrationResolvingDuplicates`, but any
   * other failure for this target (e.g. `auto_registration_state_invalid` from a row in an unknown
   * state) is warned with its error and startup moves on to the next target, so one bad target
   * never stops the daemon from starting. The failure may come after duplicates were already
   * retired, so the warning makes no claim that this target's jobs are unchanged.
   */
  ensureAutoRegistrationAtStartup(
    input: EnsureAutoRegistrationInput,
    warn: (message: string) => void,
    historicalTargetSessions: string[] = [input.targetSession],
  ): WatchdogJob | null {
    try {
      return this.ensureAutoRegistrationResolvingDuplicates(input, warn, historicalTargetSessions);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const details = error instanceof WatchdogJobsError && error.details !== undefined
        ? `; details=${JSON.stringify(error.details)}`
        : "";
      warn(
        `[watchdog] startup could not finish ensuring ${input.policy}/${input.targetSession} and continued: ` +
        `${message}${details}`,
      );
      return null;
    }
  }

  /**
   * Register a job. For an auto-registered policy, an existing active/stopped row for the same
   * policy and target is replaced (marked terminal) in the same transaction, so stop-then-register
   * never leaves two rows for the daemon's next `ensureAutoRegistration` to refuse (#3437).
   */
  registerReplacing(input: RegisterWatchdogJobInput): {
    job: WatchdogJob;
    replaced: Array<{ jobId: string; state: WatchdogJobState }>;
  } {
    if (!AUTO_REGISTERED_POLICIES.includes(input.policy)) return { job: this.register(input), replaced: [] };
    return this.db.transaction(() => {
      const prior = this.listExactTuple(input.policy, input.targetSession, input.targetGenerationUuid ?? null)
        .filter((row) => row.state === "active" || row.state === "stopped");
      const job = this.register(input);
      for (const row of prior) {
        this.markTerminal(row.jobId, `replaced by ${job.jobId} (watchdog register); was ${row.state}`);
      }
      return { job, replaced: prior.map((row) => ({ jobId: row.jobId, state: row.state })) };
    })();
  }

  /**
   * Resolve the one active/stopped role-bound row across every historical
   * session alias for a node. Persisted states are intentionally closed:
   * unknown values are neither runnable jobs nor operator opt-outs.
   */
  findAutoRegistration(
    policy: string,
    targetSession: string,
    targetGenerationUuid: string | null,
    historicalTargetSessions: string[] = [targetSession],
  ): WatchdogJob | null {
    const rows = this.listAliasTuples(policy, historicalTargetSessions, targetGenerationUuid);
    const invalid = rows.filter((row) =>
      row.state !== "active" && row.state !== "stopped" && row.state !== "terminal"
    );
    if (invalid.length > 0) {
      throw new WatchdogJobsError(
        "auto_registration_state_invalid",
        `auto_registration_state_invalid: auto-registration has invalid persisted state for ${policy}/${targetSession}`,
        {
          policy,
          targetSession,
          targetGenerationUuid,
          rows: invalid.map((row) => ({ jobId: row.jobId, state: row.state })),
        },
      );
    }
    const nonterminal = rows.filter((row) => row.state === "active" || row.state === "stopped");
    if (nonterminal.length > 1) {
      throw new WatchdogJobsError(
        "auto_registration_ambiguous",
        `auto-registration is ambiguous for ${policy}/${targetSession}: ${nonterminal.length} nonterminal rows`,
        {
          policy,
          targetSession,
          targetGenerationUuid,
          rows: nonterminal.map((row) => ({ jobId: row.jobId, state: row.state })),
        },
      );
    }
    return nonterminal[0] ?? null;
  }

  /** All rows for the exact policy/seat/generation tuple, including history. */
  listExactTuple(
    policy: string,
    targetSession: string,
    targetGenerationUuid: string | null,
  ): WatchdogJob[] {
    const targetClause = this.hasTargetGenColumn
      ? "target_generation_uuid IS ?"
      : targetGenerationUuid === null
        ? "1 = 1"
        : "0 = 1";
    const params = this.hasTargetGenColumn
      ? [policy, targetSession, targetGenerationUuid]
      : [policy, targetSession];
    const rows = this.db.prepare(
      `SELECT * FROM watchdog_jobs
       WHERE policy = ? AND target_session = ? AND ${targetClause}
       ORDER BY registered_at ASC, job_id ASC`,
    ).all(...params) as JobRow[];
    return rows.map(rowToJob);
  }

  private listAliasTuples(
    policy: string,
    targetSessions: string[],
    targetGenerationUuid: string | null,
  ): WatchdogJob[] {
    const aliases = [...new Set(targetSessions)];
    if (aliases.length === 0) return [];
    const targetClause = this.hasTargetGenColumn
      ? "target_generation_uuid IS ?"
      : targetGenerationUuid === null
        ? "1 = 1"
        : "0 = 1";
    const placeholders = aliases.map(() => "?").join(", ");
    const params = this.hasTargetGenColumn
      ? [policy, ...aliases, targetGenerationUuid]
      : [policy, ...aliases];
    const rows = this.db.prepare(
      `SELECT * FROM watchdog_jobs
       WHERE policy = ? AND target_session IN (${placeholders}) AND ${targetClause}
       ORDER BY registered_at ASC, job_id ASC`,
    ).all(...params) as JobRow[];
    return rows.map(rowToJob);
  }

  getById(jobId: string): WatchdogJob | null {
    const row = this.db
      .prepare(`SELECT * FROM watchdog_jobs WHERE job_id = ?`)
      .get(jobId) as JobRow | undefined;
    return row ? rowToJob(row) : null;
  }

  getByIdOrThrow(jobId: string): WatchdogJob {
    const job = this.getById(jobId);
    if (!job) {
      throw new WatchdogJobsError(
        "job_not_found",
        `watchdog job ${jobId} not found`,
        { jobId },
      );
    }
    return job;
  }

  listAll(): WatchdogJob[] {
    const rows = this.db
      .prepare(`SELECT * FROM watchdog_jobs ORDER BY registered_at ASC`)
      .all() as JobRow[];
    return rows.map(rowToJob);
  }

  /** Filters by state, target, rig (target OR registrant) and policy in SQL and orders by registration time, then job id.
   * `after` continues after that job; `nextAfter` is the last returned id if more jobs match, otherwise null. */
  listPage(opts: { states?: readonly WatchdogJobState[]; target?: string; rig?: string; policy?: string; limit?: number; after?: string }): { jobs: WatchdogJob[]; nextAfter: string | null } {
    const where: string[] = [];
    const args: unknown[] = [];
    if (opts.states && opts.states.length > 0) {
      where.push(`state IN (${opts.states.map(() => "?").join(", ")})`);
      args.push(...opts.states);
    }
    if (opts.target !== undefined) {
      where.push("target_session = ?");
      args.push(opts.target);
    }
    if (opts.rig !== undefined) {
      // Compare the literal rig leg, with no LIKE wildcards or case folding.
      where.push("((instr(target_session, '@') > 0 AND substr(target_session, instr(target_session, '@') + 1) = ?) OR (instr(registered_by_session, '@') > 0 AND substr(registered_by_session, instr(registered_by_session, '@') + 1) = ?))");
      args.push(opts.rig, opts.rig);
    }
    if (opts.policy !== undefined) {
      where.push("policy = ?");
      args.push(opts.policy);
    }
    if (opts.after !== undefined) {
      const cursor = this.db.prepare(`SELECT registered_at FROM watchdog_jobs WHERE job_id = ?`).get(opts.after) as { registered_at: string } | undefined;
      if (!cursor) throw new WatchdogJobsError("job_not_found", `watchdog job not found: ${opts.after} (the page to continue after)`, { jobId: opts.after });
      where.push("(registered_at > ? OR (registered_at = ? AND job_id > ?))");
      args.push(cursor.registered_at, cursor.registered_at, opts.after);
    }
    const limit = opts.limit;
    const rows = this.db
      .prepare(`SELECT * FROM watchdog_jobs${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY registered_at ASC, job_id ASC${limit !== undefined ? " LIMIT ?" : ""}`)
      .all(...args, ...(limit !== undefined ? [limit + 1] : [])) as JobRow[];
    const more = limit !== undefined && rows.length > limit;
    const page = more ? rows.slice(0, limit) : rows;
    return { jobs: page.map(rowToJob), nextAfter: more ? page[page.length - 1]!.job_id : null };
  }

  listActive(): WatchdogJob[] {
    const rows = this.db
      .prepare(`SELECT * FROM watchdog_jobs WHERE state = 'active' ORDER BY registered_at ASC`)
      .all() as JobRow[];
    return rows.map(rowToJob);
  }

  /** The active jobs whose stored spec contains `text` (an exact substring, not a pattern), in listActive's order. A
   *  reader that keys on one value loads only those, instead of every active job. */
  listActiveContaining(text: string): WatchdogJob[] {
    const rows = this.db
      .prepare(`SELECT * FROM watchdog_jobs WHERE state = 'active' AND instr(spec_yaml, ?) > 0 ORDER BY registered_at ASC`)
      .all(text) as JobRow[];
    return rows.map(rowToJob);
  }

  /** #4420: move an eligible recipient-only job without replacing its identity or history. The expected hash is the
   *  accepted manifest's spec identity; the SQL predicate also compares the exact bytes read so a concurrent edit
   *  cannot be overwritten between verification and the conditional update. */
  retargetForMove(input: { jobId: string; expectedTargetSession: string; expectedSpecHash: string; destinationSession: string }): boolean {
    if (!this.hasTargetGenColumn) return false;
    const row = this.db.prepare(
      "SELECT spec_yaml, interval_seconds FROM watchdog_jobs WHERE job_id = ? AND state = 'active' AND target_session = ?",
    ).get(input.jobId, input.expectedTargetSession) as { spec_yaml: string; interval_seconds: number } | undefined;
    if (!row || createHash("sha256").update(row.spec_yaml).digest("hex") !== input.expectedSpecHash) return false;
    // The recipient is edited in the stored YAML, so its comments and formatting stay. A spec that edit can't change
    // without changing another value (retargetedJobSpec) is written from its resolved values, as before.
    let specYaml = retargetedJobSpec(row.spec_yaml, input.destinationSession);
    if (specYaml === null) {
      try {
        const document = parseDocument(row.spec_yaml);
        if (document.errors.length || !document.contents) return false;
        // Resolve aliases to independent values before changing the recipient: a target scalar/map may also
        // be aliased by an artifact-pool path, which must keep its original value.
        const value = document.toJSON() as Record<string, unknown> | null;
        if (!value || typeof value !== "object" || Array.isArray(value)) return false;
        const target = value.target;
        if (typeof target === "string") value.target = input.destinationSession;
        else if (target === undefined || target === null) value.target = { session: input.destinationSession };
        else if (typeof target === "object" && !Array.isArray(target)) {
          value.target = { ...(target as Record<string, unknown>), session: input.destinationSession };
        } else return false;
        specYaml = stringify(value);
      } catch {
        return false;
      }
    }
    const result = this.db.prepare(
      `UPDATE watchdog_jobs
          SET target_session = ?, spec_yaml = ?, target_generation_uuid = NULL
        WHERE job_id = ? AND state = 'active' AND target_session = ? AND spec_yaml = ?`,
    ).run(input.destinationSession, specYaml, input.jobId, input.expectedTargetSession, row.spec_yaml);
    if (result.changes !== 1) return false;
    pinWatchdogSeatOwner(this.db, input.jobId, input.destinationSession);
    const started = this.inFlight.get(input.jobId);
    if (started?.specYaml === row.spec_yaml && started.intervalSeconds === row.interval_seconds
      && sameSpecApartFromRecipient(row.spec_yaml, specYaml)) {
      const replaced = [...(this.updatedFrom.get(input.jobId) ?? []), { specYaml: row.spec_yaml, intervalSeconds: row.interval_seconds }];
      this.updatedFrom.set(input.jobId, replaced.slice(-8));
    }
    return true;
  }

  /** Rename keeps the same recipient identity and generation, unlike move-work, which gives work to another seat.
   * A stopped job follows too: it can resume later. Terminal job/history records stay untouched. */
  carrySeatIdentity(jobId: string, nodeId: string, destination: string): void {
    const job = this.getByIdOrThrow(jobId);
    if (job.state === "terminal") throw new Error("seat rename job changed");
    const spec = retargetedJobSpec(job.specYaml, destination);
    if (spec === null) throw new Error(`seat rename cannot preserve watchdog ${jobId}'s spec`);
    this.db.prepare("UPDATE watchdog_jobs SET target_session=?,spec_yaml=? WHERE job_id=?")
      .run(destination, spec, jobId);
    this.db.prepare(`INSERT INTO watchdog_seat_owners(job_id,target_node_id) VALUES (?,?)
      ON CONFLICT(job_id) DO UPDATE SET target_node_id=excluded.target_node_id`).run(jobId, nodeId);
  }

  /** Record the evaluation and attempted fire. A delivery's schedule snapshot
   * advances the due boundary only while the active schedule still matches. */
  recordEvaluation(jobId: string, evaluatedAt: string, fired: boolean,
    schedule?: Pick<WatchdogJob, "specYaml" | "intervalSeconds" | "lastEvaluationAt">, scheduleAnchor?: string): void {
    if (fired) {
      if (schedule) {
        // A delivery may yield while its owner reschedules the next wake. The
        // fire still happened, but must not replace that newer due boundary.
        // A caller's update of the job in place is not such a reschedule.
        const current = this.getById(jobId);
        const unchanged = current?.state === "active" && current.lastEvaluationAt === schedule.lastEvaluationAt
          && this.scheduleUnchanged(current, schedule);
        // An occurrence that finished late counts from its own due time, so the next one keeps the schedule.
        const evaluation = scheduleAnchor && Date.parse(scheduleAnchor) < Date.parse(evaluatedAt) ? scheduleAnchor : evaluatedAt;
        this.db.prepare(`UPDATE watchdog_jobs SET last_fire_at = ?${unchanged ? ", last_evaluation_at = ?" : ""} WHERE job_id = ?`)
          .run(...(unchanged ? [evaluatedAt, evaluation, jobId] : [evaluatedAt, jobId]));
        return;
      }
      this.db
        .prepare(
          `UPDATE watchdog_jobs SET last_evaluation_at = ?, last_fire_at = ? WHERE job_id = ?`,
        )
        .run(evaluatedAt, evaluatedAt, jobId);
    } else {
      this.updatedFrom.delete(jobId);
      this.db
        .prepare(`UPDATE watchdog_jobs SET last_evaluation_at = ? WHERE job_id = ?`)
        .run(evaluatedAt, jobId);
    }
  }

  /** Preserve job identity while its owner adjusts a durable reminder schedule. */
  updateSchedule(jobId: string, specYaml: string, intervalSeconds: number, lastEvaluationAt: string | null): void {
    // A rewrite that stores what is already there reschedules nothing, so it keeps what an update replaced.
    const current = this.getById(jobId);
    if (!current || current.specYaml !== specYaml || current.intervalSeconds !== intervalSeconds
      || current.lastEvaluationAt !== lastEvaluationAt) this.updatedFrom.delete(jobId);
    this.writeSchedule(jobId, specYaml, intervalSeconds, lastEvaluationAt);
  }

  /**
   * A caller's update of an active job in place (`rig watchdog update`). It writes through the same schedule
   * writer, and remembers the spec and interval it replaced: a delivery that began under them and finishes after
   * the update is the same wake, not a rescheduled one, so its receipt still counts (see `scheduleUnchanged`).
   * Any other reschedule of the job that changes something forgets them.
   */
  updateInPlace(jobId: string, specYaml: string, intervalSeconds: number, lastEvaluationAt: string | null): void {
    const before = this.getByIdOrThrow(jobId);
    this.writeSchedule(jobId, specYaml, intervalSeconds, lastEvaluationAt);
    // Bounded: only deliveries in flight at the time of an update can match, and a job's next evaluation clears it.
    const replaced = [...(this.updatedFrom.get(jobId) ?? []), { specYaml: before.specYaml, intervalSeconds: before.intervalSeconds }];
    const kept = replaced.slice(-8);
    // However many updates land, the schedule the delivery in flight started under stays until that delivery is
    // accounted for. A real reschedule still forgets it, because it clears this record.
    const started = this.inFlight.get(jobId);
    const isStarted = (s: { specYaml: string; intervalSeconds: number }) =>
      s.specYaml === started?.specYaml && s.intervalSeconds === started.intervalSeconds;
    if (started && replaced.some(isStarted) && !kept.some(isStarted)) kept.unshift(started);
    this.updatedFrom.set(jobId, kept);
  }

  /** A job's schedule read as its delivery starts; scheduleUnchanged keeps matching it until deliveryAccounted. */
  deliverySchedule(jobId: string): WatchdogJob {
    const job = this.getByIdOrThrow(jobId);
    this.inFlight.set(jobId, { specYaml: job.specYaml, intervalSeconds: job.intervalSeconds });
    return job;
  }

  deliveryAccounted(jobId: string): void {
    this.inFlight.delete(jobId);
    // Its schedule matches are done, and the next delivery starts under the job's current schedule.
    this.updatedFrom.delete(jobId);
  }

  /** A job that stopped running keeps no replaced schedules, unless a delivery in flight still needs them
   *  (its deliveryAccounted releases them). */
  private releaseStoppedSchedules(jobIds: readonly string[]): void {
    for (const jobId of jobIds) if (!this.inFlight.has(jobId)) this.updatedFrom.delete(jobId);
  }

  /** True when `snapshot`, read before a delivery, is still the job's schedule or one only an update replaced. */
  scheduleUnchanged(
    current: Pick<WatchdogJob, "jobId" | "specYaml" | "intervalSeconds">,
    snapshot: Pick<WatchdogJob, "specYaml" | "intervalSeconds">,
  ): boolean {
    if (current.specYaml === snapshot.specYaml && current.intervalSeconds === snapshot.intervalSeconds) return true;
    if ((this.updatedFrom.get(current.jobId) ?? []).some((replaced) =>
      replaced.specYaml === snapshot.specYaml && replaced.intervalSeconds === snapshot.intervalSeconds)) return true;
    return false;
  }

  private writeSchedule(jobId: string, specYaml: string, intervalSeconds: number, lastEvaluationAt: string | null): void {
    this.db.prepare(`UPDATE watchdog_jobs SET spec_yaml = ?, interval_seconds = ?, last_evaluation_at = ?
      WHERE job_id = ? AND state = 'active'`).run(specYaml, intervalSeconds, lastEvaluationAt, jobId);
  }

  /**
   * R1 fix: write the actionable-state machine columns. Mirrors POC
   * engine's `state.actionable` + `state.last_actionable_at`. Called
   * by the policy engine after every meaningful evaluation:
   *   - newActionable=false (skip): clears actionable + last_actionable_at.
   *   - newActionable=true with no preserveLastActionableAt: stamps
   *     last_actionable_at to evaluatedAt (newly actionable).
   *   - newActionable=true with preserveLastActionableAt set: keeps the
   *     existing first-actionable timestamp (continued actionable window).
   */
  setActionable(
    jobId: string,
    newActionable: boolean,
    evaluatedAt: string,
    preserveLastActionableAt: string | null = null,
  ): void {
    if (!newActionable) {
      this.db
        .prepare(
          `UPDATE watchdog_jobs SET actionable = 0, last_actionable_at = NULL WHERE job_id = ?`,
        )
        .run(jobId);
      return;
    }
    const stamp = preserveLastActionableAt ?? evaluatedAt;
    this.db
      .prepare(
        `UPDATE watchdog_jobs SET actionable = 1, last_actionable_at = ? WHERE job_id = ?`,
      )
      .run(stamp, jobId);
  }

  /**
   * OPR.0.5.8.1 S2 — record the CONDITION a job last successfully woke about.
   *
   * Called by the engine only after a delivery that returned `ok`. A policy that
   * suppresses on "already told them" needs its receipt tied to evidence the
   * telling happened; recording it on the ATTEMPT turns one transport failure
   * into indefinite silence. One overwritten value per job, never appended to.
   */
  recordConditionReceipt(jobId: string, receipt: string): void {
    this.db
      .prepare(`UPDATE watchdog_jobs SET last_fired_condition = ? WHERE job_id = ?`)
      .run(receipt, jobId);
  }

  /**
   * #3634: when the tuple has no active or stopped row and its newest row is terminal with one of `reasons` (a
   * retirement the caller made and may undo), put that row back to active, keeping its id and history. Returns it,
   * or null when there is nothing to put back (an ensure then registers as before).
   */
  reviveRetired(policy: string, targetSession: string, reasons: readonly string[]): WatchdogJob | null {
    const rows = this.listExactTuple(policy, targetSession, null);
    if (rows.some((row) => row.state === "active" || row.state === "stopped")) return null;
    const newest = rows[rows.length - 1];
    if (!newest || newest.state !== "terminal" || !reasons.includes(newest.terminalReason ?? "")) return null;
    this.db
      .prepare(`UPDATE watchdog_jobs SET state = 'active', terminal_reason = NULL WHERE job_id = ? AND state = 'terminal'`)
      .run(newest.jobId);
    return this.getByIdOrThrow(newest.jobId);
  }

  /** #4398: every job a rig of this name declared, history included, oldest first. */
  listDeclared(rigName: string): WatchdogJob[] {
    if (!this.hasDeclaredColumns) return [];
    const rows = this.db.prepare(
      `SELECT * FROM watchdog_jobs WHERE declared_rig_name = ? AND declaration_id IS NOT NULL
       ORDER BY registered_at ASC, job_id ASC`,
    ).all(rigName) as JobRow[];
    return rows.map(rowToJob);
  }

  /** #4398: the active or stopped jobs the rig with this id owns now. */
  listDeclaredOwnedBy(rigId: string): WatchdogJob[] {
    if (!this.hasDeclaredColumns) return [];
    const rows = this.db.prepare(
      `SELECT * FROM watchdog_jobs WHERE declared_rig_id = ? AND declaration_id IS NOT NULL AND state IN ('active', 'stopped')
       ORDER BY registered_at ASC, job_id ASC`,
    ).all(rigId) as JobRow[];
    return rows.map(rowToJob);
  }

  /** #4398: move a declared job to the rig that owns it now (a later generation of the same rig name). */
  setDeclaredOwner(jobId: string, rigId: string): void {
    this.db.prepare(`UPDATE watchdog_jobs SET declared_rig_id = ? WHERE job_id = ? AND declaration_id IS NOT NULL`).run(rigId, jobId);
  }

  /**
   * #4398: a declared job's new interval and spec, in any state other than terminal, keeping its id, history and last
   * evaluation. An active job goes through `updateInPlace`, as `rig watchdog update` does; a stopped one stays stopped.
   */
  rewriteDeclared(jobId: string, specYaml: string, intervalSeconds: number): void {
    const job = this.getByIdOrThrow(jobId);
    if (job.specYaml === specYaml && job.intervalSeconds === intervalSeconds) return;
    if (job.state === "active") {
      this.updateInPlace(jobId, specYaml, intervalSeconds, job.lastEvaluationAt);
      return;
    }
    this.db.prepare(`UPDATE watchdog_jobs SET spec_yaml = ?, interval_seconds = ? WHERE job_id = ? AND state = 'stopped'`)
      .run(specYaml, intervalSeconds, jobId);
  }

  /** Put a stopped job back to active, only while its recorded stop reason is still `reason`. Returns whether it did. */
  resumeStopped(jobId: string, reason: string): boolean {
    return this.db.prepare(
      `UPDATE watchdog_jobs SET state = 'active', terminal_reason = NULL WHERE job_id = ? AND state = 'stopped' AND terminal_reason = ?`,
    ).run(jobId, reason).changes > 0;
  }

  /** Put a terminal job back to active (same id and history), only while its terminal reason is still `reason`. */
  reviveTerminal(jobId: string, reason: string): boolean {
    return this.db.prepare(
      `UPDATE watchdog_jobs SET state = 'active', terminal_reason = NULL WHERE job_id = ? AND state = 'terminal' AND terminal_reason = ?`,
    ).run(jobId, reason).changes > 0;
  }

  /** Undo a `markTerminal(jobId, reason)`: put back the state and reason the job had, only while `reason` is still its own. */
  restoreTerminal(jobId: string, reason: string, state: WatchdogJobState, terminalReason: string | null): boolean {
    return this.db.prepare(
      `UPDATE watchdog_jobs SET state = ?, terminal_reason = ? WHERE job_id = ? AND state = 'terminal' AND terminal_reason = ?`,
    ).run(state, terminalReason, jobId, reason).changes > 0;
  }

  markTerminal(jobId: string, reason: string): void {
    this.db
      .prepare(
        `UPDATE watchdog_jobs SET state = 'terminal', terminal_reason = ? WHERE job_id = ?`,
      )
      .run(reason, jobId);
    this.releaseStoppedSchedules([jobId]);
  }

  stop(jobId: string, reason = "operator_stopped"): WatchdogJob {
    const existing = this.getByIdOrThrow(jobId);
    if (existing.state === "terminal") {
      throw new WatchdogJobsError(
        "job_terminal",
        `cannot stop watchdog job ${jobId}: state is terminal`,
        { jobId, state: existing.state },
      );
    }
    if (existing.state === "stopped") {
      // #4398: a stop after `rig down` replaces its reason, so the target's next start doesn't resume the job.
      if (existing.terminalReason !== RIG_DOWN_STOP_REASON || reason === RIG_DOWN_STOP_REASON) return existing;
      this.db.prepare(`UPDATE watchdog_jobs SET terminal_reason = ? WHERE job_id = ? AND state = 'stopped'`).run(reason, jobId);
      return this.getByIdOrThrow(jobId);
    }
    this.db
      .prepare(`UPDATE watchdog_jobs SET state = 'stopped', terminal_reason = ? WHERE job_id = ?`)
      .run(reason, jobId);
    const stopped = this.getByIdOrThrow(jobId);
    this.releaseStoppedSchedules([jobId]);
    return stopped;
  }

  /**
   * #5132: pause an active job (`rig watchdog pause`). The job stays `active`, with its id, history, target and queue
   * attachments; the scheduler leaves it out until it is resumed. Pausing a paused job replaces its end time and note and
   * keeps the time its pause began.
   */
  pause(jobId: string, pausedAt: string, pausedUntil: string | null, reason: string | null): { job: WatchdogJob; alreadyPaused: boolean } {
    if (!this.hasPauseColumns) {
      throw new WatchdogJobsError("pause_schema_missing", "this database predates watchdog pause; restart the daemon to migrate it", { jobId });
    }
    const existing = this.getByIdOrThrow(jobId);
    if (existing.state === "terminal") {
      throw new WatchdogJobsError("job_terminal", `cannot pause watchdog job ${jobId}: state is terminal`, { jobId, state: existing.state });
    }
    if (existing.state === "stopped") {
      throw new WatchdogJobsError("job_stopped",
        `cannot pause watchdog job ${jobId}: it is stopped, so it doesn't run; there is nothing to pause`, { jobId, state: existing.state });
    }
    this.db.prepare(
      `UPDATE watchdog_jobs SET paused_at = COALESCE(paused_at, ?), paused_until = ?, pause_reason = ? WHERE job_id = ? AND state = 'active'`,
    ).run(pausedAt, pausedUntil, reason, jobId);
    return { job: this.getByIdOrThrow(jobId), alreadyPaused: existing.pausedAt !== null };
  }

  /**
   * #5132: lift a pause. The schedule is measured from `resumedAt`, written as the job's last evaluation (the due boundary
   * the scheduler reads, as a park's re-arm does), so the runs it missed while paused are not replayed. Its fire record and
   * history are unchanged. A wake-now marker set during the pause (the epoch, #860: a blocker change or custody move) is
   * kept, so the owner is woken once on resume: one wake, not a catch-up burst. Returns whether the job was paused.
   */
  resume(jobId: string, resumedAt: string): boolean {
    if (!this.hasPauseColumns) return false;
    const changed = this.db.prepare(
      `UPDATE watchdog_jobs SET paused_at = NULL, paused_until = NULL, pause_reason = NULL,
         last_evaluation_at = CASE WHEN last_evaluation_at = ? THEN last_evaluation_at ELSE ? END
       WHERE job_id = ? AND state = 'active' AND paused_at IS NOT NULL`,
    ).run(new Date(0).toISOString(), resumedAt, jobId).changes > 0;
    if (changed) this.updatedFrom.delete(jobId);
    return changed;
  }

  /** #5132: resume every active job whose pause has reached its end time, measured from `now`. Returns the jobs it resumed. */
  resumeDuePauses(now: Date): WatchdogJob[] {
    if (!this.hasPauseColumns) return [];
    const at = now.toISOString();
    const ids = reusedStatement(this.db,
      "SELECT job_id FROM watchdog_jobs WHERE paused_until IS NOT NULL AND paused_until <= ? AND state = 'active' ORDER BY paused_until ASC, job_id ASC",
    ).all(at) as Array<{ job_id: string }>;
    const resumed: WatchdogJob[] = [];
    for (const { job_id } of ids) {
      if (!this.resume(job_id, at)) continue;
      const job = this.getById(job_id);
      if (job) resumed.push(job);
    }
    return resumed;
  }

  /**
   * GHOST-STAGE (e/Class-B): at a seat swap, stop every ARMED (state='active') job registered by the
   * RETIRING generation that wakes the retiring seat itself (`wakesRetiringSeat`, which the caller
   * decides from the job's delivery target) — a stale wake firing into the successor's context is the
   * specimen; the successor re-arms its own. A job it registered for another seat wakes that seat, never
   * the successor, so it keeps running (#1775). Gen-scoped, NEVER name-scoped alone (the successor shares
   * the seat name, so a name-scoped stop would kill the successor's own jobs). A NULL/empty generation
   * never matches (UNKNOWN ≠ retired — note-2). Returns the count stopped. Auditable (terminal_reason),
   * not a hard delete — the row stays for forensics. Pre-063 dbs no-op. `keepJobIds` are left running:
   * the queue's current park timers wake the seat that owns a still-blocked row, which the successor
   * inherits.
   */
  dropArmedByRegisteringGeneration(
    generationUuid: string,
    wakesRetiringSeat: (job: WatchdogJob) => boolean,
    keepJobIds: readonly string[] = [],
  ): number {
    if (!this.hasGenColumn || !generationUuid) return 0;
    const keep = new Set(keepJobIds);
    const ids = (this.db
      .prepare(`SELECT * FROM watchdog_jobs WHERE state = 'active' AND registered_by_generation_uuid = ?`)
      .all(generationUuid) as JobRow[])
      .map(rowToJob)
      .filter((job) => !keep.has(job.jobId) && wakesRetiringSeat(job))
      .map((job) => job.jobId);
    if (ids.length === 0) return 0;
    const res = this.db
      .prepare(
        `UPDATE watchdog_jobs SET state = 'stopped', terminal_reason = 'registering generation retired (seat handover)'
         WHERE state = 'active' AND job_id IN (${ids.map(() => "?").join(", ")})`,
      )
      .run(...ids);
    if (res.changes > 0) this.releaseStoppedSchedules(ids);
    return res.changes;
  }
}

function rowToJob(row: JobRow): WatchdogJob {
  return {
    jobId: row.job_id,
    policy: row.policy as WatchdogPolicyName,
    specYaml: row.spec_yaml,
    targetSession: row.target_session,
    intervalSeconds: row.interval_seconds,
    activeWakeIntervalSeconds: row.active_wake_interval_seconds,
    scanIntervalSeconds: row.scan_interval_seconds,
    lastEvaluationAt: row.last_evaluation_at,
    lastFireAt: row.last_fire_at,
    actionable: row.actionable !== 0,
    lastActionableAt: row.last_actionable_at,
    state: row.state as WatchdogJobState,
    registeredBySession: row.registered_by_session,
    registeredAt: row.registered_at,
    terminalReason: row.terminal_reason,
    registeredByGeneration: row.registered_by_generation_uuid ?? null,
    targetGeneration: row.target_generation_uuid ?? null,
    watchedFilePath: row.watched_file_path ?? null,
    watchedFileGeneration: row.watched_file_generation_uuid ?? null,
    bindingState: row.policy === "context-usage-threshold" && row.threshold_bytes != null
      ? (row.watched_file_path && row.watched_file_generation_uuid ? "bound" : "pending-binding")
      : null,
    thresholdBytes: row.threshold_bytes ?? null,
    thresholdTokens: row.threshold_tokens ?? null,
    thresholdPercent: row.threshold_percent ?? null,
    thresholdCompactions: row.threshold_compactions ?? null,
    thresholdFloorTokens: row.threshold_floor_tokens ?? null,
    requiresJobId: row.requires_job_id ?? null,
    lastFiredGeneration: row.last_fired_generation_uuid ?? null,
    lastFiredCondition: row.last_fired_condition ?? null,
    declaredRigName: row.declared_rig_name ?? null,
    declaredRigId: row.declared_rig_id ?? null,
    declarationId: row.declaration_id ?? null,
    pausedAt: row.paused_at ?? null,
    pausedUntil: row.paused_until ?? null,
    pauseReason: row.pause_reason ?? null,
  };
}
