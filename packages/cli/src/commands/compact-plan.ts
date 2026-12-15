import { Command } from "commander";
import { ConfigStore } from "../config-store.js";
import { DaemonClient } from "../client.js";
import { getDaemonStatus, getDaemonUrl, type LifecycleDeps } from "../daemon-lifecycle.js";
import { daemonMayAnswer } from "../daemon-reachability.js";
import { realDeps } from "./daemon.js";

export interface CompactPlanDeps {
  lifecycleDeps: LifecycleDeps;
  clientFactory: (url: string) => DaemonClient;
  /** Config file that holds the automatic compaction setting; defaults to the rig config. */
  configPath?: string;
}

interface RigEntry {
  rigId: string;
  name: string;
}

interface NodeEntry {
  rigId: string;
  rigName: string;
  logicalId: string;
  canonicalSessionName: string | null;
  runtime: string | null;
  sessionStatus: string | null;
  startupStatus: string | null;
  tmuxAttachCommand: string | null;
  resumeCommand: string | null;
  /** The seat's recorded native conversation (for Claude, `claude_id` and its session id). */
  resumeType?: string | null;
  resumeToken?: string | null;
  contextUsage?: {
    usedPercentage: number | null;
    remainingPercentage: number | null;
    contextWindowSize: number | null;
    source: string | null;
    availability: string | null;
    sampledAt: string | null;
    fresh: boolean;
    /** Claude Code 2.1.336+: Claude's own percentage of its auto-compact window, which automatic compaction compares. */
    compactionUsedPercentage?: number | null;
    totalInputTokens?: number | null;
    configuredBudget?: { tokens: number } | null;
    sessionId?: string | null;
    /** The daemon's reason when the reading is unknown. */
    reason?: string | null;
    /** The seat's newest sample, as the daemon refused it; present while it does. */
    rejectedSample?: ContextSampleRejection | null;
  };
}

interface ContextSampleRejection {
  reason: string;
  sampledAt: string | null;
  sampleSessionName: string | null;
  sampleGeneration: string | null;
  currentGeneration: string | null;
}

const shortGeneration = (id: string | null): string => id ? id.slice(0, 8) : "none";

/** Why automatic compaction can't use this seat's reading, in words: the daemon refused the seat's newest sample, or it
 *  holds no usable reading for a reason it named. Null when it gave neither. */
export function contextProblem(usage: NodeEntry["contextUsage"]): string | null {
  const rejected = usage?.rejectedSample;
  if (rejected) {
    const refused = `the daemon refused the seat's newest context sample${rejected.sampledAt ? ` (taken ${rejected.sampledAt})` : ""}`;
    if (rejected.reason === "stale_generation") {
      return `${refused} as stale_generation: it was stamped with occupant generation `
        + `${shortGeneration(rejected.sampleGeneration)}, but the seat's current occupant is ${shortGeneration(rejected.currentGeneration)}. `
        + "Either an earlier occupant's Claude is still writing this seat's samples, or the current Claude's status-line collector "
        + "was given a stale OPENRIG_OCCUPANT_GENERATION: inherited, or from an `env` entry in a Claude settings file, which a "
        + "running Claude keeps until it is relaunched.";
    }
    if (rejected.reason === "session_mismatch") {
      return `${refused} as session_mismatch: it names another session or conversation than the seat's current one.`;
    }
    return `${refused} as ${rejected.reason}: it couldn't be tied to the seat's current occupant.`;
  }
  return usage && usage.availability !== "known" && usage.reason ? `the daemon has no usable reading (${usage.reason}).` : null;
}

/** For one Claude seat: what automatic compaction compares with its threshold, and an estimate of the room that
 *  threshold leaves before Claude compacts on its own. Read only; it changes nothing about when compaction runs. */
interface ThresholdRoomEntry {
  session: string | null;
  rig: string;
  logicalId: string;
  /** Claude's own compaction figure (a percent of its auto-compact window) when the sample has one, else the
   *  full-window percentage. */
  basis: "claude_compaction_figure" | "full_window" | "unknown";
  basisPercentage: number | null;
  /** Claude's `total_input_tokens` in the sample, as observed. */
  observedInputTokens: number | null;
  /** `CLAUDE_CODE_AUTO_COMPACT_WINDOW` as the collector saw it: a configured value, not an observed trigger. */
  configuredWindowTokens: number | null;
  /** The window Claude's figure is a percent of, estimated from this sample: observed input ÷ Claude's figure. */
  estimatedWindowTokens: number | null;
  estimatedThresholdTokens: number | null;
  /** Where Claude is assumed to compact on its own: the estimated window less the assumed buffer. */
  assumedClaudeCompactionTokens: number | null;
  estimatedMarginTokens: number | null;
  room: "may_be_too_small" | "estimated" | "unknown";
  unknownReason: string | null;
  sample: {
    sessionId: string | null;
    sampledAt: string | null;
    freshness: "fresh" | "stale" | "unknown";
    /** The sample's conversation against the seat's recorded one: `verified` when they match, `mismatched` when they
     *  differ (the room is then unknown), `unverified` when either id is missing (the estimate stands, so labelled). */
    conversationBinding: "verified" | "mismatched" | "unverified";
  };
}

interface BasePlanEntry {
  session: string | null;
  rig: string;
  logicalId: string;
  runtime: string;
  usedPercentage: number | null;
  contextWindowSize: number | null;
  estimatedUsedTokens: number | null;
  contextFreshness: "fresh" | "stale" | "unknown";
  /** The daemon's reason code: why it refused the newest sample, else why the reading is unknown. */
  contextReason: string | null;
  /** The same, in words, with what it means for automatic compaction. */
  contextProblem: string | null;
  sessionStatus: string | null;
  startupStatus: string | null;
}

interface CompactPlanThresholds {
  thresholdTokens: number;
  thresholdPercent: number;
}

interface AutomaticCompactionSetting {
  enabled: boolean | null;
  thresholdPercent: number | null;
  /** Where the threshold came from: the environment, the config file, or the built-in default. */
  thresholdSource: "env" | "file" | "default" | null;
  unavailableReason: string | null;
}

interface CompactPlanSeatPolicy {
  oneSeatAtATime: true;
  autoCompactAllowed: false;
  explicitAuthorizationRequired: true;
}

interface NotificationPacket {
  recipient: string | null;
  subject: string;
  text: string;
}

interface CandidateEntry extends BasePlanEntry {
  status: "candidate_with_caveats";
  thresholdReason: string;
  reasons: string[];
  missingEvidence: string[];
  precompactRequirements: string[];
  seatPolicy: CompactPlanSeatPolicy;
  notificationPacket: NotificationPacket;
  nextAction: string;
}

interface BlockedEntry extends BasePlanEntry {
  status: "blocked";
  thresholdReason: string | null;
  reasons: string[];
  missingEvidence: string[];
  precompactRequirements: string[];
  seatPolicy: CompactPlanSeatPolicy;
  notificationPacket: NotificationPacket;
  nextAction: string;
}

interface SkippedEntry extends BasePlanEntry {
  status: "skipped";
  reason: string;
}

interface IncompleteRig {
  rig: string;
  status: number | "invalid_inventory" | "request_failed";
}

interface CompactPlanResult {
  incompleteRigs: IncompleteRig[];
  summary: {
    totalSeats: number;
    claudeSeats: number;
    candidateCount: number;
    blockedCount: number;
    skippedCount: number;
    requiresAuthorization: true;
  };
  policy: {
    mode: "read_only_plan";
    defaultThresholdTokens: number;
    defaultThresholdPercent: number;
    /** The plan's own token threshold; not the automatic compaction setting. */
    thresholdTokens: number;
    /** The plan's own fallback percentage; not the automatic compaction setting. */
    thresholdPercent: number;
    /** Whether `policies.claude_compaction.enabled` is on; null when the config could not be read. */
    automaticCompactionEnabled: boolean | null;
    /** `policies.claude_compaction.threshold_percent`, shown only for comparison; null when the config could not be read. */
    automaticCompactionThresholdPercent: number | null;
    /** Why the automatic compaction setting is unknown; null when it was read. */
    automaticCompactionUnavailableReason: string | null;
    /** `env`, `file` or `default`; null when the config could not be read. */
    automaticCompactionThresholdSource: "env" | "file" | "default" | null;
    /** The assumptions behind each seat's threshold room estimate. */
    thresholdRoomAssumptions: {
      claudeBufferTokens: number;
      preparationAllowanceTokens: number;
      minimumFigureForWindowEstimate: number;
    };
    oneSeatAtATime: true;
    autoCompactAllowed: false;
    explicitAuthorizationRequired: true;
  };
  /** One entry per Claude seat. */
  thresholdRoom: ThresholdRoomEntry[];
  recommendedOrder: string[];
  candidates: CandidateEntry[];
  blocked: BlockedEntry[];
  skipped: SkippedEntry[];
}

const DEFAULT_THRESHOLD_TOKENS = 400_000;
const PERCENT_FALLBACK_THRESHOLD = 80;
const FRESHNESS_THRESHOLD_S = 600;
const PRECOMPACT_REQUIREMENTS = [
  "fresh_context_sample",
  "checkpoint_or_restore_packet_verification",
  "explicit_operator_authorization",
  "one_seat_at_a_time_only",
  "post_compaction_restore_audit",
];
const SEAT_POLICY: CompactPlanSeatPolicy = {
  oneSeatAtATime: true,
  autoCompactAllowed: false,
  explicitAuthorizationRequired: true,
};
/** Claude compacts on its own about this far below its auto-compact window. Claude Code's documentation gives about
 *  367K for a 400K window and about 967K for 1M; other windows assume the same buffer. */
const CLAUDE_BUFFER_TOKENS = 33_000;
/** The room OpenRig's preparation turn needs before Claude's own point: OpenRig's estimate, not a Claude figure. */
const PREPARATION_ALLOWANCE_TOKENS = 40_000;
/** Claude's figure is a whole percent, so a window estimated from a smaller one is too coarse to use. */
const MIN_FIGURE_FOR_WINDOW_ESTIMATE = 10;

function defaultThresholds(): CompactPlanThresholds {
  return {
    thresholdTokens: DEFAULT_THRESHOLD_TOKENS,
    thresholdPercent: PERCENT_FALLBACK_THRESHOLD,
  };
}

function estimateUsedTokens(usedPercentage: number | null, contextWindowSize: number | null): number | null {
  if (usedPercentage == null || contextWindowSize == null) return null;
  return Math.round(contextWindowSize * usedPercentage / 100);
}

function computeFreshness(contextUsage: NodeEntry["contextUsage"]): "fresh" | "stale" | "unknown" {
  if (!contextUsage || contextUsage.usedPercentage == null) return "unknown";
  return sampleFreshness(contextUsage);
}

/** A sample's age by its own timestamp, else its `fresh` flag, whichever figures it carries. */
function sampleFreshness(contextUsage: NodeEntry["contextUsage"]): "fresh" | "stale" | "unknown" {
  if (!contextUsage) return "unknown";
  if (contextUsage.sampledAt) {
    const ageSeconds = (Date.now() - new Date(contextUsage.sampledAt).getTime()) / 1000;
    if (!Number.isFinite(ageSeconds) || ageSeconds < 0) return "unknown";
    return ageSeconds <= FRESHNESS_THRESHOLD_S ? "fresh" : "stale";
  }
  if (contextUsage.fresh) return "fresh";
  return "unknown";
}

function baseEntry(node: NodeEntry): BasePlanEntry {
  const usedPercentage = node.contextUsage?.usedPercentage ?? null;
  const contextWindowSize = node.contextUsage?.contextWindowSize ?? null;
  return {
    session: node.canonicalSessionName,
    rig: node.rigName,
    logicalId: node.logicalId,
    runtime: node.runtime ?? "unknown",
    usedPercentage,
    contextWindowSize,
    estimatedUsedTokens: estimateUsedTokens(usedPercentage, contextWindowSize),
    contextFreshness: computeFreshness(node.contextUsage),
    contextReason: node.contextUsage?.rejectedSample?.reason
      ?? (node.contextUsage && node.contextUsage.availability !== "known" ? node.contextUsage.reason ?? null : null),
    contextProblem: contextProblem(node.contextUsage),
    sessionStatus: node.sessionStatus,
    startupStatus: node.startupStatus,
  };
}

function isClaude(node: NodeEntry): boolean {
  return node.runtime === "claude-code";
}

function isSeatRunningReady(node: NodeEntry): boolean {
  return node.sessionStatus === "running" && node.startupStatus === "ready";
}

function candidateSortScore(candidate: CandidateEntry): number {
  return candidate.estimatedUsedTokens ?? ((candidate.usedPercentage ?? 0) * 1_000);
}

function notificationPacket(node: NodeEntry, status: "candidate_with_caveats" | "blocked", reasons: string[], missingEvidence: string[]): NotificationPacket {
  const recipient = node.canonicalSessionName;
  const subject = status === "candidate_with_caveats"
    ? `Compact-plan marshal check for ${node.logicalId}`
    : `Compact-plan evidence needed for ${node.logicalId}`;
  const session = recipient ?? node.logicalId;
  const problem = contextProblem(node.contextUsage);
  const context = problem ? [`Context: ${problem}`] : [];
  const text = status === "candidate_with_caveats"
    ? [
      `Read-only compact-plan flagged ${session} for one-seat-at-a-time Claude continuity triage.`,
      `Reasons: ${reasons.join(", ")}.`,
      ...context,
      `Before any compaction: verify checkpoint/restore evidence, get explicit operator authorization, compact only this seat, and audit restore after compact-in-place.`,
      `No automatic compaction has been run.`,
    ].join(" ")
    : [
      `Read-only compact-plan cannot safely plan ${session} yet.`,
      `Blockers: ${reasons.join(", ")}.`,
      ...context,
      `Missing evidence: ${missingEvidence.join(", ") || "none"}.`,
      `Resolve these before requesting one-seat-at-a-time compaction authorization.`,
    ].join(" ");
  return { recipient, subject, text };
}

function thresholdReason(base: BasePlanEntry, thresholds: CompactPlanThresholds): string | null {
  if (base.estimatedUsedTokens != null && base.estimatedUsedTokens >= thresholds.thresholdTokens) {
    return "above_token_threshold";
  }
  if (base.estimatedUsedTokens == null && (base.usedPercentage ?? 0) >= thresholds.thresholdPercent) {
    return "above_percent_threshold_missing_window";
  }
  return null;
}

function analyzeNode(node: NodeEntry, thresholds: CompactPlanThresholds): CandidateEntry | BlockedEntry | SkippedEntry {
  const base = baseEntry(node);

  if (!isClaude(node)) {
    return {
      ...base,
      status: "skipped",
      reason: node.runtime === "codex" ? "codex_not_managed_by_claude_compact_in_place" : "non_claude_runtime",
    };
  }

  const blockedReasons: string[] = [];
  const blockedMissingEvidence: string[] = [];
  if (!node.canonicalSessionName) {
    blockedReasons.push("missing_canonical_session");
    blockedMissingEvidence.push("canonical_session_name");
  }
  if (!isSeatRunningReady(node)) {
    blockedReasons.push("seat_not_running_or_ready");
  }
  if (base.usedPercentage == null) {
    blockedReasons.push("context_unknown");
    blockedMissingEvidence.push("context_usage");
  }

  if (blockedReasons.length > 0) {
    return {
      ...base,
      status: "blocked",
      thresholdReason: thresholdReason(base, thresholds),
      reasons: blockedReasons,
      missingEvidence: blockedMissingEvidence,
      precompactRequirements: PRECOMPACT_REQUIREMENTS,
      seatPolicy: SEAT_POLICY,
      notificationPacket: notificationPacket(node, "blocked", blockedReasons, blockedMissingEvidence),
      nextAction: "Resolve blocked seat state and collect fresh context before adding this seat to marshal triage.",
    };
  }

  const reason = thresholdReason(base, thresholds);
  if (!reason) {
    return {
      ...base,
      status: "skipped",
      reason: "below_threshold",
    };
  }

  const reasons = [
    reason,
    "authorization_required",
  ];
  const missingEvidence = ["checkpoint_or_restore_packet_verification"];

  if (base.contextWindowSize == null) {
    missingEvidence.push("context_window_size");
  }
  // The reading is the last one the daemon accepted; automatic compaction can't use it while newer samples are refused.
  if (node.contextUsage?.rejectedSample) {
    reasons.push("context_sample_rejected");
    missingEvidence.push("accepted_context_sample");
  }
  if (base.contextFreshness === "stale") {
    reasons.push("context_stale");
    missingEvidence.push("fresh_context_sample");
  } else if (base.contextFreshness === "unknown") {
    reasons.push("context_freshness_unknown");
    missingEvidence.push("fresh_context_sample");
  }
  if (!node.tmuxAttachCommand && !node.resumeCommand) {
    missingEvidence.push("attach_or_resume_evidence");
  }

  return {
    ...base,
    status: "candidate_with_caveats",
    thresholdReason: reason,
    reasons,
    missingEvidence,
    precompactRequirements: PRECOMPACT_REQUIREMENTS,
    seatPolicy: SEAT_POLICY,
    notificationPacket: notificationPacket(node, "candidate_with_caveats", reasons, missingEvidence),
    nextAction: "Verify checkpoint/restore evidence, get explicit authorization, compact one Claude seat, then audit restore using claude-compaction-restore.",
  };
}

/** The room `thresholdPercent` leaves for one Claude seat, from its latest sample. Unknown, with why, whenever the sample
 *  can't support an estimate; never read as zero. */
function thresholdRoom(node: NodeEntry, thresholdPercent: number | null): ThresholdRoomEntry {
  const usage = node.contextUsage;
  const known = usage?.availability === "known";
  const compaction = known ? usage?.compactionUsedPercentage ?? null : null;
  const full = known ? usage?.usedPercentage ?? null : null;
  const input = known ? usage?.totalInputTokens ?? null : null;
  // By the sample's own time: a 2.1.336+ sample can carry Claude's figure without the full-window one.
  const freshness = sampleFreshness(usage);
  const recorded = node.resumeType === "claude_id" ? node.resumeToken?.trim() || null : null;
  const sampled = usage?.sessionId?.trim() || null;
  const conversationBinding = !recorded || !sampled ? "unverified" : recorded === sampled ? "verified" : "mismatched";
  const entry: ThresholdRoomEntry = {
    session: node.canonicalSessionName,
    rig: node.rigName,
    logicalId: node.logicalId,
    basis: compaction != null ? "claude_compaction_figure" : full != null ? "full_window" : "unknown",
    basisPercentage: compaction ?? full,
    observedInputTokens: input,
    configuredWindowTokens: usage?.configuredBudget?.tokens ?? null,
    estimatedWindowTokens: null,
    estimatedThresholdTokens: null,
    assumedClaudeCompactionTokens: null,
    estimatedMarginTokens: null,
    room: "unknown",
    unknownReason: null,
    sample: { sessionId: usage?.sessionId ?? null, sampledAt: usage?.sampledAt ?? null, freshness, conversationBinding },
  };
  const unknown = (reason: string): ThresholdRoomEntry => ({ ...entry, unknownReason: reason });
  if (thresholdPercent == null) return unknown("the automatic compaction threshold couldn't be read");
  const problem = contextProblem(usage);
  if (!known) return unknown(problem ? `there's no usable context sample: ${problem}` : "there's no usable context sample");
  if (usage?.rejectedSample) return unknown(`automatic compaction can't use the last accepted sample: ${problem}`);
  if (conversationBinding === "mismatched") return unknown("the sample is from another conversation than the seat's recorded one");
  if (compaction == null) return unknown("the sample has no Claude compaction figure (Claude Code before 2.1.336), so its window is unknown");
  if (compaction < MIN_FIGURE_FOR_WINDOW_ESTIMATE) return unknown(`Claude's figure is ${compaction}%, too small to estimate its window from`);
  if (input == null || input <= 0) return unknown("the sample has no input token count");
  if (freshness !== "fresh") return unknown(`the sample is ${freshness}`);
  const window = Math.round(input / (compaction / 100));
  const thresholdTokens = Math.round(window * thresholdPercent / 100);
  const claudePoint = window - CLAUDE_BUFFER_TOKENS;
  const margin = claudePoint - thresholdTokens;
  return {
    ...entry,
    estimatedWindowTokens: window,
    estimatedThresholdTokens: thresholdTokens,
    assumedClaudeCompactionTokens: claudePoint,
    estimatedMarginTokens: margin,
    room: margin < PREPARATION_ALLOWANCE_TOKENS ? "may_be_too_small" : "estimated",
  };
}

function buildPlan(
  nodes: NodeEntry[],
  thresholds: CompactPlanThresholds,
  incompleteRigs: IncompleteRig[],
  automaticCompaction: AutomaticCompactionSetting,
): CompactPlanResult {
  const candidates: CandidateEntry[] = [];
  const blocked: BlockedEntry[] = [];
  const skipped: SkippedEntry[] = [];

  for (const node of nodes) {
    const entry = analyzeNode(node, thresholds);
    if (entry.status === "candidate_with_caveats") candidates.push(entry);
    else if (entry.status === "blocked") blocked.push(entry);
    else skipped.push(entry);
  }

  candidates.sort((a, b) => {
    const score = candidateSortScore(b) - candidateSortScore(a);
    if (score !== 0) return score;
    return (a.session ?? a.logicalId).localeCompare(b.session ?? b.logicalId);
  });

  return {
    incompleteRigs,
    summary: {
      totalSeats: nodes.length,
      claudeSeats: nodes.filter(isClaude).length,
      candidateCount: candidates.length,
      blockedCount: blocked.length,
      skippedCount: skipped.length,
      requiresAuthorization: true,
    },
    policy: {
      mode: "read_only_plan",
      defaultThresholdTokens: DEFAULT_THRESHOLD_TOKENS,
      defaultThresholdPercent: PERCENT_FALLBACK_THRESHOLD,
      thresholdTokens: thresholds.thresholdTokens,
      thresholdPercent: thresholds.thresholdPercent,
      automaticCompactionEnabled: automaticCompaction.enabled,
      automaticCompactionThresholdPercent: automaticCompaction.thresholdPercent,
      automaticCompactionUnavailableReason: automaticCompaction.unavailableReason,
      automaticCompactionThresholdSource: automaticCompaction.thresholdSource,
      thresholdRoomAssumptions: {
        claudeBufferTokens: CLAUDE_BUFFER_TOKENS,
        preparationAllowanceTokens: PREPARATION_ALLOWANCE_TOKENS,
        minimumFigureForWindowEstimate: MIN_FIGURE_FOR_WINDOW_ESTIMATE,
      },
      oneSeatAtATime: true,
      autoCompactAllowed: false,
      explicitAuthorizationRequired: true,
    },
    thresholdRoom: nodes.filter(isClaude).map((node) => thresholdRoom(node, automaticCompaction.thresholdPercent)),
    recommendedOrder: candidates
      .map((candidate) => candidate.session)
      .filter((session): session is string => Boolean(session)),
    candidates,
    blocked,
    skipped,
  };
}

function automaticCompactionSummary(policy: CompactPlanResult["policy"]): string {
  const enabled = policy.automaticCompactionEnabled;
  const thresholdPercent = policy.automaticCompactionThresholdPercent;
  if (enabled == null || thresholdPercent == null) {
    const reason = policy.automaticCompactionUnavailableReason;
    return `Automatic compaction: couldn't be read${reason ? `: ${reason}` : ""}; run \`rig config\` to check it.`;
  }
  if (enabled) {
    return `Automatic compaction: on, at ${thresholdPercent}% (policies.claude_compaction.threshold_percent).`;
  }
  return `Automatic compaction: off (its threshold setting policies.claude_compaction.threshold_percent is ${thresholdPercent}%).`;
}

const tokens = (n: number): string => n.toLocaleString("en-US");

/** One summary line, then a line for each seat whose estimated room may be too small. */
function thresholdRoomLines(plan: CompactPlanResult): string[] {
  const { thresholdRoom: rooms, policy } = plan;
  if (rooms.length === 0 || policy.automaticCompactionThresholdPercent == null) return [];
  const source = { env: "set by the environment", file: "set in the config file", default: "the default" }[policy.automaticCompactionThresholdSource ?? "default"];
  const estimated = rooms.filter((room) => room.room !== "unknown");
  const tight = rooms.filter((room) => room.room === "may_be_too_small");
  const unverified = estimated.filter((room) => room.sample.conversationBinding === "unverified").length;
  const lines = [`Threshold room at ${policy.automaticCompactionThresholdPercent}% (${source}${policy.automaticCompactionEnabled ? "" : "; automatic compaction is off"}): `
    + `estimated for ${estimated.length} of ${rooms.length} Claude seats${unverified ? ` (${unverified} not matched to the seat's recorded conversation)` : ""}, `
    + `${tight.length} may be too small; `
    + `${rooms.length - estimated.length} unknown (--json says why).`];
  for (const room of tight) {
    lines.push(`  - ${room.session ?? room.logicalId}: about ${tokens(room.estimatedMarginTokens!)} tokens between the threshold `
      + `(${tokens(room.estimatedThresholdTokens!)} of an estimated ${tokens(room.estimatedWindowTokens!)}-token window) and where Claude `
      + `is assumed to compact on its own (${tokens(room.assumedClaudeCompactionTokens!)}). OpenRig's preparation turn needs about `
      + `${tokens(policy.thresholdRoomAssumptions.preparationAllowanceTokens)}.`
      + (room.sample.conversationBinding === "unverified" ? " (The sample couldn't be matched to the seat's recorded conversation.)" : ""));
  }
  if (estimated.length > 0) {
    lines.push(`  Estimates assume Claude compacts about ${tokens(policy.thresholdRoomAssumptions.claudeBufferTokens)} tokens below its `
      + "auto-compact window (its documentation gives about 367K for 400K and 967K for 1M); the preparation allowance is "
      + "OpenRig's estimate. To compact later, raise Claude's autoCompactWindow. Nothing here changes when compaction runs.");
  }
  return lines;
}

function printHuman(plan: CompactPlanResult): void {
  console.log("READ-ONLY PLAN - does not compact");
  if (plan.incompleteRigs.length > 0) {
    console.error(`Warning: partial plan; incomplete rigs: ${plan.incompleteRigs.map(({ rig, status }) => `${rig} (${typeof status === "number" ? `HTTP ${status}` : status})`).join(", ")}`);
  }
  console.log("Policy: read_only_plan; one-seat-at-a-time marshal triage; autoCompactAllowed=false; explicit authorization required.");
  console.log(`Plan thresholds (this plan's own, not the automatic compaction setting): ${plan.policy.thresholdTokens} estimated tokens; ${plan.policy.thresholdPercent}% when context window size is missing.`);
  console.log(automaticCompactionSummary(plan.policy));
  for (const line of thresholdRoomLines(plan)) console.log(line);
  console.log(`Summary: ${plan.summary.candidateCount} candidates | ${plan.summary.blockedCount} blocked | ${plan.summary.skippedCount} skipped`);
  console.log();

  if (plan.recommendedOrder.length > 0) {
    console.log("One-seat-at-a-time recommended marshal triage order:");
    for (const [index, session] of plan.recommendedOrder.entries()) {
      console.log(`  ${index + 1}. ${session}`);
    }
  } else {
    console.log("One-seat-at-a-time recommended marshal triage order: none");
  }

  if (plan.candidates.length > 0) {
    console.log();
    console.log("Candidates with caveats:");
    for (const candidate of plan.candidates) {
      const estimate = candidate.estimatedUsedTokens == null ? "unknown tokens" : `${candidate.estimatedUsedTokens} estimated tokens`;
      console.log(`  - ${candidate.session}: ${estimate}; threshold=${candidate.thresholdReason}; reasons=${candidate.reasons.join(", ")}; missing=${candidate.missingEvidence.join(", ")}`);
      console.log(`    Notify: ${candidate.notificationPacket.text}`);
    }
  }

  if (plan.blocked.length > 0) {
    console.log();
    console.log("Blocked / not safely plannable:");
    for (const blocked of plan.blocked) {
      console.log(`  - ${blocked.session ?? blocked.logicalId}: reasons=${blocked.reasons.join(", ")}; missing=${blocked.missingEvidence.join(", ") || "none"}`);
      console.log(`    Notify: ${blocked.notificationPacket.text}`);
    }
  }

  console.log();
  console.log("Next action: verify checkpoint/restore evidence, get explicit authorization, compact one Claude seat only, then audit restore with claude-compaction-restore.");
}

export function compactPlanCommand(depsOverride?: CompactPlanDeps): Command {
  const cmd = new Command("compact-plan")
    .description("Plan Claude compact-in-place candidates without compacting anything")
    .addHelpText("after", `
Examples:
  rig compact-plan                    Show a read-only Claude compaction triage plan
  rig compact-plan --rig openrig-pm   Plan one rig only
  rig compact-plan --refresh          Re-sample context before planning
  rig compact-plan --json             JSON output for agents`);

  const getDepsF = () => depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };

  cmd
    .option("--json", "JSON output for agents")
    .option("--rig <name>", "Plan one rig only")
    .option("--refresh", "Re-sample context usage before planning")
    .option("--threshold-tokens <n>", "Estimated used-token threshold for Claude compact-plan candidates")
    .option("--threshold-percent <0-100>", "Used-percent threshold when context window size is missing")
    .action(async (opts: { json?: boolean; rig?: string; refresh?: boolean; thresholdTokens?: string; thresholdPercent?: string }) => {
      const deps = getDepsF();
      const thresholds = parseThresholdOptions(opts);
      if (!thresholds.ok) {
        console.error(thresholds.error);
        process.exitCode = 1;
        return;
      }

      let automaticCompaction: AutomaticCompactionSetting;
      try {
        const store = new ConfigStore(deps.configPath);
        const config = store.resolve();
        automaticCompaction = {
          enabled: config.policies.claudeCompaction.enabled,
          thresholdPercent: config.policies.claudeCompaction.thresholdPercent,
          thresholdSource: store.resolveWithSource("policies.claude_compaction.threshold_percent").source as AutomaticCompactionSetting["thresholdSource"],
          unavailableReason: null,
        };
      } catch (err) {
        // The plan is still useful without the setting; report it as unknown rather than
        // showing a default the person may not have configured, and keep the plan.
        automaticCompaction = {
          enabled: null,
          thresholdPercent: null,
          thresholdSource: null,
          unavailableReason: err instanceof Error ? err.message : String(err),
        };
      }

      const status = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonMayAnswer(status)) {
        console.error("Daemon is not running. Start it with: rig daemon start");
        console.error("Cannot build compact-plan without current read-only rig inventory.");
        process.exitCode = 1;
        return;
      }

      const client = deps.clientFactory(getDaemonUrl(status));

      try {
        const psResult = await client.get<RigEntry[]>("/api/ps");
        if (psResult.status !== 200) {
          throw new Error(`Rig inventory returned HTTP ${psResult.status}`);
        }
        if (!Array.isArray(psResult.data)) {
          throw new Error("Rig inventory is not an array");
        }
        const rigs = psResult.data;
        const targetRigs = opts.rig ? rigs.filter((rig) => rig.name === opts.rig) : rigs;

        if (opts.rig && targetRigs.length === 0) {
          console.error(`Rig "${opts.rig}" not found. List rigs with: rig ps`);
          process.exitCode = 1;
          return;
        }

        if (opts.refresh && targetRigs.length > 0) {
          const firstRig = targetRigs[0]!;
          try {
            const refreshResult = await client.get(`/api/rigs/${firstRig.rigId}/nodes?refresh=true`);
            if (refreshResult.status >= 400) {
              console.error("Compact-plan refresh failed. Data may be stale.");
              console.error(`Detail: ${JSON.stringify(refreshResult.data)}`);
              console.error("Fix: retry without --refresh to see stale data, or check daemon logs.");
              process.exitCode = 2;
              return;
            }
          } catch (refreshErr) {
            console.error("Compact-plan refresh failed. Data may be stale.");
            console.error(`Detail: ${refreshErr instanceof Error ? refreshErr.message : String(refreshErr)}`);
            console.error("Fix: retry without --refresh to see stale data, or check daemon logs.");
            process.exitCode = 2;
            return;
          }
        }

        const allNodes: NodeEntry[] = [];
        const incompleteRigs: IncompleteRig[] = [];
        for (const rig of targetRigs) {
          let failureStatus: IncompleteRig["status"] = "request_failed";
          try {
            const nodesResult = await client.get<NodeEntry[]>(`/api/rigs/${rig.rigId}/nodes`);
            failureStatus = nodesResult.status;
            if (nodesResult.status !== 200) {
              throw new Error(`Node inventory for rig "${rig.name}" returned HTTP ${nodesResult.status}`);
            }
            failureStatus = "invalid_inventory";
            if (!Array.isArray(nodesResult.data)) {
              throw new Error(`Node inventory for rig "${rig.name}" is not an array`);
            }
            allNodes.push(...nodesResult.data);
          } catch (err) {
            // An explicitly selected rig has no useful partial inventory. For
            // fleet plans, keep healthy seats while making every omission visible.
            if (opts.rig) throw err;
            incompleteRigs.push({ rig: rig.name, status: failureStatus });
          }
        }

        const plan = buildPlan(allNodes, thresholds.value, incompleteRigs, automaticCompaction);
        if (opts.json) {
          console.log(JSON.stringify(plan, null, 2));
        } else {
          printHuman(plan);
        }
        if (incompleteRigs.length > 0) process.exitCode = 1;
      } catch (err) {
        console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
        console.error("Fix: check daemon status with: rig daemon status");
        process.exitCode = 2;
      }
    });

  return cmd;
}

function parseThresholdOptions(opts: { thresholdTokens?: string; thresholdPercent?: string }): { ok: true; value: CompactPlanThresholds } | { ok: false; error: string } {
  const thresholds = defaultThresholds();

  if (opts.thresholdTokens != null) {
    const value = Number(opts.thresholdTokens);
    if (!Number.isInteger(value) || value <= 0) {
      return { ok: false, error: "--threshold-tokens must be a positive integer" };
    }
    thresholds.thresholdTokens = value;
  }

  if (opts.thresholdPercent != null) {
    const value = Number(opts.thresholdPercent);
    if (!Number.isFinite(value) || value < 0 || value > 100) {
      return { ok: false, error: "--threshold-percent must be a number from 0 to 100" };
    }
    thresholds.thresholdPercent = value;
  }

  return { ok: true, value: thresholds };
}
