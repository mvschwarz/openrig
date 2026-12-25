import { DEFAULT_HEALTH_POLICY, type EffectiveHealthPolicy, type HealthPolicy } from "./health-policy.js";
import type Database from "better-sqlite3";
import {
  adaptContextUsageEvidence,
  boundHealthEvidence,
  canonicalHealthJson,
  deriveHealthSourceFreshness,
  projectHealthRecord,
  type BoundedHealthEvidence,
  type HealthConfidence,
  type HealthEvidenceReference,
  type HealthRecord,
  type PassiveCeremony,
  type HealthScope,
  type HealthSeverity,
  type HealthStatus,
} from "./health-projection.js";
import { hasFullWindowReading, type ContextUsageStore } from "./context-usage-store.js";
import type { RigRepository } from "./rig-repository.js";
import type { SessionRegistry } from "./session-registry.js";
import { ContextSampleMemo } from "./health-context-samples.js";
import { parseSqliteUtcMs } from "./sqlite-time.js";

const CONTEXT_PRESSURE_PERCENT = 95;
const CONTEXT_CRITICAL_PERCENT = 99;
const LIVE_CONTEXT_RETENTION_SECONDS = 86_400;
const LIVE_CONTEXT_FRESHNESS_SECONDS = 600;
export const HEALTH_LIST_SCHEMA = "openrig.health-list/v0alpha1" as const;

interface ObservationBase {
  episodeKey?: string;
  ceremony?: PassiveCeremony;
  conditionCleared?: boolean;
  confidence?: HealthConfidence;
  sourceDescription?: string;
  scope: HealthScope;
  episodeStartedAt: string;
  lastObservedAt: string;
  source: BoundedHealthEvidence;
}

export type HealthDetectorObservation =
  | (ObservationBase & {
      kind: "coordination-lineage";
      lineageId: string;
      coordinationTransitions: number;
      productStateChanges: number | null;
      boundedAuthority: boolean;
      reviewReturns: number;
      candidateChanges: number;
      newRiskClasses: number;
    })
  | (ObservationBase & {
      kind: "wake-lineage";
      lineageId: string;
      wakeCount: number;
      rescueWakeCount: number;
      existingNextAction: boolean;
    })
  | (ObservationBase & {
      kind: "directive";
      directiveId: string;
      declaredPhase: string | null;
      currentPhase: string | null;
      declaredRigor: string | null;
      currentRigor: string | null;
      conflictSourceAddress: string | null;
    })
  | (ObservationBase & {
      kind: "scope-admission";
      sliceId: string;
      missionActive: boolean;
      buildable: boolean;
      requiredAuthority: string | null;
      admissionAuthority: string | null;
      admissionState: "present" | "missing" | "contradictory" | "unavailable";
      authoritySourceAddress: string | null;
    })
  | (ObservationBase & {
      kind: "context-pressure";
      sourceName: string | null;
      continuity: string | null;
      warningPercent?: number;
      criticalPercent?: number;
    })
  | (ObservationBase & {
      kind: "saved-setting";
      setting: "model" | "effort";
      sessionName: string;
      saved: string;
      /** The effort the launch sent (null: no flag), or the model that answered since it. */
      observed: string | null;
    });

/** How much of its input a source actually evaluated on its latest read. Omitted
 * items were not evaluated; their absence from the findings is not a healthy verdict. */
export type HealthSourceCoverage = {
  source: string;
  evaluatedAt: string;
  status: "unavailable";
  partial: true;
  reason: string;
} | {
  status?: "available";
  source: string;
  evaluatedAt: string;
  unit: string;
  limit: number;
  total: number;
  evaluated: number;
  omitted: number;
  partial: boolean;
  /** Items classified cheaply as non-candidates, counted in `evaluated`; `limit` does not apply to them. */
  screened?: number;
  /** Items that can qualify and need deep evaluation; `limit` bounds this many. */
  deepCandidates?: number;
  order: string;
};

export interface HealthObservationSource {
  readonly name?: string;
  /** All detectors this reader can supply. Skip the read when all are disabled. */
  readonly detectors?: readonly string[];
  read(): readonly HealthDetectorObservation[];
  /** Coverage of the latest read(), when the source bounds its input. */
  coverage?(): readonly HealthSourceCoverage[];
}

export interface HealthListQuery {
  limit?: number;
  scopeType?: HealthScope["type"];
  scopeId?: string;
  severity?: HealthSeverity;
  status?: HealthStatus;
}

export interface HealthListProjection {
  schema: typeof HEALTH_LIST_SCHEMA;
  evaluatedAt: string | null;
  total: number;
  limit: number;
  truncated: boolean;
  records: HealthRecord[];
  turnResults?: import("./recent-turn-results.js").HealthTurnResults;
  /** Present when a source bounded its input; see HealthSourceCoverage. */
  coverage?: HealthSourceCoverage[];
}

export function evaluateHealthDetectors(observations: readonly HealthDetectorObservation[], policy: HealthPolicy = DEFAULT_HEALTH_POLICY): HealthRecord[] {
  const records = observations.flatMap((o) => evaluateObservation(o, policy)).filter((r) => !policy.disabledDetectors.includes(r.detector));
  return deduplicateHealthRecords(records);
}

function deduplicateHealthRecords(records: readonly HealthRecord[]): HealthRecord[] {
  const episodes = new Map<string, HealthRecord>();
  for (const record of records) {
    const previous = episodes.get(record.id);
    if (!previous || compareRecordRecency(record, previous) > 0) episodes.set(record.id, record);
  }
  return [...episodes.values()].sort((a, b) =>
    a.detector.localeCompare(b.detector, "en-US") || a.id.localeCompare(b.id, "en-US"));
}

export function canonicalDetectorJson(records: readonly HealthRecord[]): string {
  return canonicalHealthJson(records);
}

export class HealthProjectionService {
  private lastCoverage: HealthSourceCoverage[] = [];

  constructor(private readonly source: HealthObservationSource | readonly HealthObservationSource[], private readonly policy?: () => EffectiveHealthPolicy,
    private readonly operatingPosture?: (record: HealthRecord) => NonNullable<HealthRecord["operatingPosture"]>) {}

  records(): HealthRecord[] {
    this.lastCoverage = [];
    // Policy failure still fails the query: there is no trustworthy enable/disable decision.
    const policy = this.policy?.();
    const disabled = policy?.policy.disabledDetectors ?? [];
    const sources: readonly HealthObservationSource[] = Array.isArray(this.source) ? this.source : [this.source as HealthObservationSource];
    const records: HealthRecord[] = [];
    for (const source of sources) {
      if (source.detectors?.length && source.detectors.every((detector) => disabled.includes(detector))) continue;
      try {
        const observations = source.read();
        const coverage = source.coverage?.() ?? [];
        const evaluated = evaluateHealthDetectors(observations, policy?.policy).map((record) => ({
          ...record,
          ...(policy ? { policyVersion: policy.version } : {}),
          ...(this.operatingPosture ? { operatingPosture: this.operatingPosture(record) } : {}),
        }));
        records.push(...evaluated);
        this.lastCoverage.push(...coverage);
      } catch (error) {
        // Discard this source's incomplete read and any earlier census. A limit or
        // genuine failure remains named; it is never fabricated as a zero count.
        this.lastCoverage.push({ source: source.name ?? "health-source", evaluatedAt: new Date().toISOString(),
          status: "unavailable", partial: true, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    return deduplicateHealthRecords(records);
  }

  coverage(): HealthSourceCoverage[] {
    return [...this.lastCoverage];
  }

  list(query: HealthListQuery = {}): HealthListProjection {
    const limit = query.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new Error("limit must be an integer from 1 to 200");
    }
    const evaluated = this.records();
    const coverage = this.coverage();
    const filtered = evaluated.filter((record) =>
      (query.scopeType === undefined || record.scope.type === query.scopeType)
      && (query.scopeId === undefined || healthScopeId(record.scope) === query.scopeId)
      && (query.severity === undefined || record.severity === query.severity)
      && (query.status === undefined ? record.status !== "cleared" : record.status === query.status))
      // Reserve visibility for the primary signal before the query cap. A hundred
      // context samples must not hide ceremony from the default CLI/TUI read.
      .sort((a, b) => Number(b.detector === "process.ceremony-amplification") - Number(a.detector === "process.ceremony-amplification"));
    return {
      schema: HEALTH_LIST_SCHEMA,
      evaluatedAt: newestEvaluatedAt(evaluated),
      total: filtered.length,
      limit,
      truncated: filtered.length > limit,
      records: filtered.slice(0, limit),
      ...(coverage.length ? { coverage } : {}),
    };
  }

  get(id: string): HealthRecord | null {
    return this.records().find((record) => record.id === id) ?? null;
  }
}

/** The live v1 adapter intentionally supplies only context observations. The other
 * detectors require structured product-change, directive, or admission facts that
 * current tables cannot express without inference. Replay sources can supply them. */
export class LiveContextHealthSource implements HealthObservationSource {
  readonly name = "live-context";
  readonly detectors = ["context.pressure"];
  constructor(private readonly deps: {
    db: Database.Database;
    rigRepo: RigRepository;
    sessionRegistry: SessionRegistry;
    contextUsageStore: ContextUsageStore;
    resolveContextPressurePolicy?: () => { warningPercent: number; criticalPercent: number };
    now?: () => Date;
  }) {}

  /** Each live seat's 24 h of context samples, kept between reads. It's exact only while usage_samples rows are appended
   *  or deleted, never rewritten in place (health-context-samples.ts, usage-samples-store.ts). */
  private contextSamples: ContextSampleMemo | null = null;

  read(): HealthDetectorObservation[] {
    const evaluatedAt = (this.deps.now ?? (() => new Date()))().toISOString();
    const startedAt = new Date(Date.parse(evaluatedAt) - LIVE_CONTEXT_RETENTION_SECONDS * 1000).toISOString();
    const observations: HealthDetectorObservation[] = [];
    const samples = (this.contextSamples ??= new ContextSampleMemo(this.deps.db));
    samples.startPass();
    const contextPressurePolicy = this.deps.resolveContextPressurePolicy?.() ?? {
      warningPercent: CONTEXT_PRESSURE_PERCENT,
      criticalPercent: CONTEXT_CRITICAL_PERCENT,
    };

    for (const rig of this.deps.rigRepo.listRigs()) {
      const detail = this.deps.rigRepo.getRig(rig.id);
      if (!detail) continue;
      const liveByNode = new Map(
        this.deps.sessionRegistry.getLatestLiveSessions(rig.id).map((session) => [session.nodeId, session]),
      );
      const liveNodes = detail.nodes.filter((node) => liveByNode.has(node.id));
      const usageByNode = this.deps.contextUsageStore.getForNodes(liveNodes.map((node) => ({
        nodeId: node.id,
        currentSessionName: liveByNode.get(node.id)?.sessionName ?? null,
      })));

      for (const node of liveNodes) {
        const usage = usageByNode.get(node.id);
        if (!usage) continue;
        const currentEvidence = adaptContextUsageEvidence(node.id, usage, 0);
        const liveSession = liveByNode.get(node.id)!;
        const tenureStartedAt = this.deps.sessionRegistry.currentOccupantTenure(node.id)?.bootAt ?? startedAt;
        const evidence = usage.availability === "known"
          && usage.usedPercentage !== null
          && usage.sampledAt !== null
          ? selectContextEpisodeEvidence([
              ...samples.read(liveSession.sessionName, startedAt)
                .filter((sample) => sample.nodeId === node.id
                  && sample.sampledAt !== null
                  && Date.parse(sample.sampledAt) >= parseSqliteUtcMs(tenureStartedAt)
                  && Date.parse(sample.sampledAt) <= Date.parse(usage.sampledAt!))
                .map((sample, sourceOrder): HealthEvidenceReference => ({
                  type: "context-usage",
                  sourceOrder,
                  observedAt: sample.sampledAt,
                  nodeId: node.id,
                  sessionId: liveSession.sessionId,
                  usedPercentage: sample.usedPercentage,
                  available: true,
                  fresh: Date.parse(evaluatedAt) - Date.parse(sample.sampledAt!)
                    <= LIVE_CONTEXT_FRESHNESS_SECONDS * 1000,
                })),
              { ...currentEvidence, sourceOrder: Number.MAX_SAFE_INTEGER },
            ], contextPressurePolicy.warningPercent)
          : [currentEvidence];
        const freshness = deriveHealthSourceFreshness({
          evaluatedAt,
          newestSourceAt: usage.sampledAt,
          maxAgeSeconds: LIVE_CONTEXT_FRESHNESS_SECONDS,
          available: hasFullWindowReading(usage),
        });
        observations.push({
          kind: "context-pressure",
          scope: { type: "seat", rigId: rig.id, seatId: node.id },
          episodeStartedAt: usage.sampledAt ?? startedAt,
          lastObservedAt: usage.sampledAt ?? evaluatedAt,
          sourceName: usage.source,
          continuity: node.continuityOutcome ?? "unavailable",
          warningPercent: contextPressurePolicy.warningPercent,
          criticalPercent: contextPressurePolicy.criticalPercent,
          source: boundHealthEvidence(evidence, {
            source: "context-usage",
            startedAt,
            endedAt: evaluatedAt,
            limit: 3,
            retentionSeconds: LIVE_CONTEXT_RETENTION_SECONDS,
          }, freshness),
        });
      }
    }
    samples.endPass();
    return observations;
  }
}

function selectContextEpisodeEvidence(
  evidence: readonly HealthEvidenceReference[],
  warningPercent = CONTEXT_PRESSURE_PERCENT,
): HealthEvidenceReference[] {
  const byTimestamp = new Map<string, Extract<HealthEvidenceReference, { type: "context-usage" }>>();
  for (const item of evidence) {
    if (item.type === "context-usage"
      && item.available
      && item.usedPercentage !== null
      && item.observedAt !== null) byTimestamp.set(item.observedAt, item);
  }
  const samples = [...byTimestamp.values()]
    .sort((a, b) => a.observedAt!.localeCompare(b.observedAt!, "en-US"));
  const latest = samples.at(-1);
  if (!latest || latest.usedPercentage === null) return latest ? [latest] : [];

  let episodeEnd = latest.usedPercentage >= warningPercent ? samples.length - 1 : samples.length - 2;
  while (episodeEnd >= 0 && (samples[episodeEnd]!.usedPercentage ?? -Infinity) < warningPercent) {
    episodeEnd -= 1;
  }
  if (episodeEnd < 0) return [latest];
  let episodeStart = episodeEnd;
  while (episodeStart > 0 && (samples[episodeStart - 1]!.usedPercentage ?? -Infinity) >= warningPercent) {
    episodeStart -= 1;
  }
  let peak = samples[episodeStart]!;
  for (let index = episodeStart + 1; index <= episodeEnd; index += 1) {
    if ((samples[index]!.usedPercentage ?? -Infinity) > (peak.usedPercentage ?? -Infinity)) peak = samples[index]!;
  }
  return [...new Set([samples[episodeStart]!, peak, latest])]
    .sort((a, b) => a.observedAt!.localeCompare(b.observedAt!, "en-US"))
    .map((item, sourceOrder) => ({ ...item, sourceOrder }));
}

export function healthScopeId(scope: HealthScope): string {
  switch (scope.type) {
    case "instance": return scope.instanceId;
    case "rig": return scope.rigId;
    case "seat": return scope.seatId;
    case "mission": return scope.missionId;
    case "slice": return scope.sliceId;
  }
}

function evaluateObservation(observation: HealthDetectorObservation, policy: HealthPolicy): HealthRecord[] {
  switch (observation.kind) {
    case "coordination-lineage": return evaluateCoordination(observation, policy);
    case "wake-lineage": return evaluateWake(observation, policy);
    case "directive": return evaluateDirective(observation);
    case "scope-admission": return evaluateAdmission(observation);
    case "context-pressure": return evaluateContext(observation);
    case "saved-setting": return [evaluateSavedSetting(observation)];
  }
}

function evaluateCoordination(
  observation: Extract<HealthDetectorObservation, { kind: "coordination-lineage" }>,
  policy: HealthPolicy,
): HealthRecord[] {
  if (observation.ceremony) return [evaluatePassiveCeremony(observation, policy)];
  const records: HealthRecord[] = [];
  const ratio = observation.productStateChanges === null ? null
    : observation.coordinationTransitions / Math.max(observation.productStateChanges, 1);
  if (observation.conditionCleared || (!observation.boundedAuthority
    && observation.coordinationTransitions >= policy.thresholds.ceremonyTransitions
    && (ratio === null || ratio >= policy.thresholds.ceremonyRatio))) {
    records.push(record(ratio === null ? { ...observation, conditionCleared: false } : observation, {
      detector: "process.ceremony-amplification",
      category: "process",
      severity: "warning",
      ...(ratio === null ? { status: "indeterminate" as const } : {}),
      summary: ratio === null
        ? `Ceremony proportionality is indeterminate for ${observation.lineageId}.`
        : `Coordination activity is disproportionate for ${observation.lineageId}.`,
      threshold: `coordinationTransitions >= ${policy.thresholds.ceremonyTransitions} AND coordinationTransitions / max(productStateChanges, 1) >= ${policy.thresholds.ceremonyRatio} AND boundedAuthority = false`,
      explanation: ratio === null
        ? `${observation.coordinationTransitions} coordination transitions in one lineage; product-outcome census unavailable, so no ratio is computed.`
        : `${observation.coordinationTransitions} coordination transitions for ${observation.productStateChanges} product-state change${observation.productStateChanges === 1 ? "" : "s"} in one lineage (${ratio.toFixed(1)}:1).`,
      suggestedInspection: `Inspect queue transitions and product checkpoints for ${observation.lineageId}.`,
    }));
  }
  if (observation.reviewReturns >= policy.thresholds.reviewReturns
    && observation.candidateChanges === 0
    && observation.newRiskClasses === 0) {
    records.push(record(observation, {
      detector: "process.review-carousel",
      category: "process",
      severity: "warning",
      summary: `Review repeatedly returned the unchanged ${observation.lineageId} lineage.`,
      threshold: `reviewReturns >= ${policy.thresholds.reviewReturns} AND candidateChanges = 0 AND newRiskClasses = 0`,
      explanation: `${observation.reviewReturns} review returns occurred with no candidate change and no newly recorded risk class.`,
      suggestedInspection: `Inspect the review return sequence for ${observation.lineageId}.`,
    }));
  }
  return records;
}

function evaluatePassiveCeremony(o: Extract<HealthDetectorObservation, { kind: "coordination-lineage" }>, policy: HealthPolicy): HealthRecord {
  const c = structuredClone(o.ceremony!);
  const result = c.assessment?.result;
  const current = o.source.freshness.state === "fresh";
  // Quiet lineages (no activity within freshnessSeconds) may be cleared or assessed but never confirmed: a warning
  // needs recent activity, a clearing needs only a current read of complete, unchanged evidence.
  const recent = current && o.lastObservedAt !== null && Date.parse(o.source.freshness.evaluatedAt) - Date.parse(o.lastObservedAt) <= policy.freshnessSeconds * 1000;
  const complete = c.missingFacts.length === 0 && !result?.missingFacts.length;
  const established = complete && result?.conclusion === "established" && result.boundedAuthority !== null;
  const known = recent && established;
  const ratio = current && established ? o.coordinationTransitions / Math.max(result.outcomes.length, 1) : null;
  const cleared = current && complete && (result?.conclusion === "false-positive" || (established && (result.boundedAuthority || ratio! < policy.thresholds.ceremonyRatio)));
  c.stage = cleared ? "cleared" : known ? "confirmed" : !current || c.assessment || c.missingFacts.length ? "indeterminate" : "needs-diagnosis";
  const count = `${o.coordinationTransitions} coordination transitions in the declared ${o.lineageId} handoff family`;
  const explanation = ratio === null ? `${count}; no ratio is computed. Product progress and the selected SDLC boundary require agent judgment.`
    : `${count} for ${result!.outcomes.length} attributed meaningful product outcomes (${ratio.toFixed(1)}:1). Bounded authority: ${String(result!.boundedAuthority)}.`;
  return record({ ...o, ceremony: c, conditionCleared: cleared }, {
    detector: "process.ceremony-amplification", category: "process", severity: c.stage === "confirmed" ? "warning" : "info",
    status: c.stage === "confirmed" ? "active" : cleared ? "cleared" : "indeterminate", confidence: "medium",
    summary: `${c.stage === "needs-diagnosis" ? "Needs diagnosis: suspected ceremony amplification" : c.stage === "confirmed" ? "Confirmed ceremony signal from attributed progress" : cleared ? "Ceremony suspicion cleared by agent assessment" : "Ceremony assessment is indeterminate"} for ${o.lineageId}.`,
    threshold: `Candidate: coordinationTransitions >= ${policy.thresholds.ceremonyTransitions}; confirmation requires attributed outcomes, ratio >= ${policy.thresholds.ceremonyRatio}, and boundedAuthority = false. Counts alone never confirm.`,
    explanation: `${explanation}${c.assessment ? ` Assessed by ${c.assessment.actor} at ${c.assessment.at}, transition ${c.assessment.transitionId}. Boundary: ${result!.boundary}.` : ""} Missing facts: ${[...c.missingFacts, ...result?.missingFacts ?? [], ...(!current ? [`source freshness is ${o.source.freshness.state}`] : [])].join("; ") || (result ? "none declared by assessor" : "semantic outcome/boundary assessment pending")}.`,
    suggestedInspection: `Read the normal scope/proof/workflow evidence and current authority; extend beyond this packet. Record a progress assessment with the existing diagnosis disposition for ${o.lineageId}.`,
  });
}

function evaluateWake(
  observation: Extract<HealthDetectorObservation, { kind: "wake-lineage" }>,
  policy: HealthPolicy,
): HealthRecord[] {
  const redundant = Math.max(0, observation.wakeCount - observation.rescueWakeCount);
  if (!observation.existingNextAction || redundant < policy.thresholds.redundantWakes) return [];
  return [record(observation, {
    detector: "process.redundant-wake-storm",
    category: "process",
    severity: "warning",
    summary: `Repeated wakes duplicated an existing next action for ${observation.lineageId}.`,
    threshold: `wakeCount - rescueWakeCount >= ${policy.thresholds.redundantWakes} AND existingNextAction = true`,
    explanation: `${observation.wakeCount} wakes minus ${observation.rescueWakeCount} liveness rescues left ${redundant} redundant wakes while a next action was already recorded.`,
    suggestedInspection: `Inspect watchdog and queue wake receipts for ${observation.lineageId}.`,
  })];
}

function evaluateDirective(
  observation: Extract<HealthDetectorObservation, { kind: "directive" }>,
): HealthRecord[] {
  if (!observation.conflictSourceAddress) return [];
  const phaseConflict = observation.declaredPhase !== null
    && observation.currentPhase !== null
    && observation.declaredPhase !== observation.currentPhase;
  const rigorConflict = observation.declaredRigor !== null
    && observation.currentRigor !== null
    && observation.declaredRigor !== observation.currentRigor;
  if (!phaseConflict && !rigorConflict) return [];
  const conflicts = [
    phaseConflict ? `phase ${observation.declaredPhase} != ${observation.currentPhase}` : null,
    rigorConflict ? `rigor ${observation.declaredRigor} != ${observation.currentRigor}` : null,
  ].filter((item): item is string => item !== null);
  return [record(observation, {
    detector: "governance.stale-directive",
    category: "governance",
    severity: "warning",
    summary: `Directive ${observation.directiveId} conflicts with current structured state.`,
    threshold: "a declared phase or rigor differs from newer structured state and both sources are addressable",
    explanation: `${conflicts.join("; ")}; current state is addressed by ${observation.conflictSourceAddress}. Age alone was not used.`,
    suggestedInspection: `Compare directive ${observation.directiveId} with ${observation.conflictSourceAddress}.`,
  })];
}

function evaluateAdmission(
  observation: Extract<HealthDetectorObservation, { kind: "scope-admission" }>,
): HealthRecord[] {
  if (!observation.missionActive
    || !observation.buildable
    || !observation.requiredAuthority
    || !observation.authoritySourceAddress
    || observation.admissionState === "unavailable") return [];
  const authorityMismatch = observation.admissionState === "present"
    && observation.admissionAuthority !== observation.requiredAuthority;
  if (observation.admissionState === "present" && !authorityMismatch) return [];
  return [record(observation, {
    detector: "governance.scope-admission-drift",
    category: "governance",
    severity: "warning",
    summary: `Buildable slice ${observation.sliceId} lacks its mission's required admission.`,
    threshold: "missionActive = true AND buildable = true AND a governing authority rule is available AND admission is missing or contradictory",
    explanation: `The mission requires ${observation.requiredAuthority}; admission is ${observation.admissionState}${observation.admissionAuthority ? ` from ${observation.admissionAuthority}` : ""}.`,
    suggestedInspection: `Inspect ${observation.authoritySourceAddress} and the admission record for ${observation.sliceId}.`,
  })];
}

function evaluateContext(
  observation: Extract<HealthDetectorObservation, { kind: "context-pressure" }>,
): HealthRecord[] {
  const samples = observation.source.evidence
    .filter((item): item is Extract<HealthEvidenceReference, { type: "context-usage" }> => item.type === "context-usage")
    .filter((item) => item.available && item.usedPercentage !== null && item.observedAt !== null)
    .sort((a, b) => a.sourceOrder - b.sourceOrder || a.observedAt!.localeCompare(b.observedAt!, "en-US"));
  if (samples.length === 0) return [];
  const warningPercent = observation.warningPercent ?? CONTEXT_PRESSURE_PERCENT;
  const criticalPercent = observation.criticalPercent ?? CONTEXT_CRITICAL_PERCENT;
  const latest = samples.at(-1)!;
  const active = latest.usedPercentage! >= warningPercent;
  let pressureIndex = active ? samples.length - 1 : samples.length - 2;
  while (pressureIndex >= 0 && samples[pressureIndex]!.usedPercentage! < warningPercent) {
    pressureIndex -= 1;
  }
  if (pressureIndex < 0) return [];
  while (pressureIndex > 0 && samples[pressureIndex - 1]!.usedPercentage! >= warningPercent) {
    pressureIndex -= 1;
  }
  const firstPressure = samples[pressureIndex]!;
  const status: HealthStatus = active ? "active" : "cleared";
  const severity: HealthSeverity = Math.max(...samples.slice(pressureIndex).map((sample) => sample.usedPercentage!)) >= criticalPercent
    ? "critical"
    : "warning";
  return [record({
    ...observation,
    episodeStartedAt: firstPressure.observedAt!,
    lastObservedAt: latest.observedAt!,
  }, {
    detector: "context.pressure",
    category: "context",
    severity,
    status,
    summary: active
      ? `Seat context utilization reached ${latest.usedPercentage}%.`
      : `Seat context pressure cleared naturally at ${latest.usedPercentage}%.`,
    threshold: `fresh context utilization >= ${warningPercent}% (critical at >= ${criticalPercent}%)`,
    explanation: `The latest ${observation.sourceName ?? "unknown"} sample reports ${latest.usedPercentage}% utilization; source freshness is ${observation.source.freshness.state}; continuity is ${observation.continuity ?? "unavailable"}.`,
    suggestedInspection: "Inspect the seat's context source, recency, and continuity state.",
  })];
}

function evaluateSavedSetting(
  observation: Extract<HealthDetectorObservation, { kind: "saved-setting" }>,
): HealthRecord {
  const { setting, sessionName, saved, observed } = observation;
  const ran = setting === "model" ? `answered on model ${observed}`
    : observed === null ? "was launched with no effort flag" : `was launched at effort ${observed}`;
  return record(observation, {
    detector: "seat.saved-setting-mismatch",
    category: "behavioral",
    severity: "warning",
    summary: `${sessionName} ${ran}; its saved ${setting} is ${saved}.`,
    threshold: setting === "model"
      ? "a model recorded since the running process started differs from the model saved before it started"
      : "the running process's effort flag differs from the effort saved before it started",
    explanation: `The running process started at ${observation.episodeStartedAt}, after the saved ${setting} was last set, so this isn't a change waiting for the next launch.`,
    suggestedInspection: setting === "model"
      ? `Read the seat's launch history. If ${observed} is intended, save it with rig seat set-model; otherwise relaunch the seat on ${saved}.`
      : `Run rig seat effort ${sessionName} for the saved, launched and recorded levels, then relaunch the seat or save the level you intend with rig seat set-effort.`,
  });
}

function record(
  observation: ObservationBase,
  fields: {
    detector: string;
    category: "behavioral" | "process" | "governance" | "context";
    severity: HealthSeverity;
    status?: HealthStatus;
    confidence?: HealthConfidence;
    summary: string;
    threshold: string;
    explanation: string;
    suggestedInspection: string;
  },
): HealthRecord {
  return projectHealthRecord({
    episodeKey: observation.episodeKey,
    ceremony: observation.ceremony,
    detector: fields.detector,
    category: fields.category,
    scope: observation.scope,
    severity: fields.severity,
    confidence: fields.confidence ?? observation.confidence ?? "high",
    status: observation.conditionCleared ? "cleared" : fields.status ?? "active",
    startedAt: observation.episodeStartedAt,
    lastObservedAt: observation.lastObservedAt,
    summary: fields.summary,
    threshold: fields.threshold,
    explanation: [fields.explanation, observation.sourceDescription].filter(Boolean).join(" "),
    suggestedInspection: fields.suggestedInspection,
    source: observation.source,
  });
}

function compareRecordRecency(a: HealthRecord, b: HealthRecord): number {
  const time = Date.parse(a.lastObservedAt ?? "") - Date.parse(b.lastObservedAt ?? "");
  if (Number.isFinite(time) && time !== 0) return time;
  return canonicalHealthJson([a]).localeCompare(canonicalHealthJson([b]), "en-US");
}

function newestEvaluatedAt(records: readonly HealthRecord[]): string | null {
  return records.map((record) => record.freshness.evaluatedAt).sort().at(-1) ?? null;
}
