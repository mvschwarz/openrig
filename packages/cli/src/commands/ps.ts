import { modelObservation, formatModelObservation, type ModelObservation } from "../lib/model-observation.js";
import { adoptedExitedText, exitedRecoveryText } from "../lib/exited-recovery.js";
import { turnResultLine } from "../lib/turn-results.js";
import type { RecentTurnResults } from "@openrig/daemon/health-detectors";
import { formatCheckIn } from "../lib/check-in.js";
import { fitCell } from "../lib/terminal-cell.js";
import { Command } from "commander";
import stringWidth from "string-width";
import { resolveEffectiveHost } from "../host-selection.js";
import { sessionRigOf } from "../session-name.js";
import { DaemonClient, remoteDaemonClient, type DaemonResponse } from "../client.js";
import { getDaemonStatus, getDaemonUrl, resolveOriginSelfHostId, type LifecycleDeps, type DaemonStatus, daemonStatusGuard, terminalsDegradedLine } from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { loadHostRegistry, resolveHost, selectableHostEntries, reverseViaLocalDaemon, hostDisplayTarget, hostRequestHeaders, classifyHttpFailedStep, classifyHttpError, type HttpHostEntry } from "../host-registry.js";
import { runCrossHostCommand, shellQuote, VIA_HOST_ENV, type RunCrossHostCommandOpts } from "../cross-host-executor.js";
import { emitCrossHostError, emitCrossHostFailure } from "../cross-host-cli-helpers.js";
import { readOpenRigEnv } from "../openrig-compat.js";
import { formatSeatActivity as formatActivity, usageLimitResetState, withUsageLimitReset, type UsageLimitFields } from "../lib/seat-activity.js";
import type { AggregatedPayload, PerHostStatus } from "../lib/hosts/fanout-contract.js";
import { isSeatRigState, seatRigLine, type SeatRigState } from "../lib/seat-rig-cli.js";

interface PsEntry {
  rigId: string;
  name: string;
  /** L3-followup: alias of `name`. Always populated and equal to `name`. */
  rigName?: string;
  nodeCount: number;
  runningCount: number;
  /** Slice 15 — subset of nodes producing tmux output within the silence
   *  window. Sourced from the daemon's SeatActivityService; NEVER derived
   *  from queue/assignment state. */
  activeCount?: number;
  /** #99: running seats held at their usage limit, and how many of `activeCount` they are. */
  usageLimitCount?: number;
  activeAtUsageLimitCount?: number;
  /** Slice 17 — subset of nodes with at least one pending, in-progress,
   *  or blocked qitem assigned. Sourced from queue_items; NEVER derived
   *  from tmux output. */
  hasWorkCount?: number;
  /** `not_answering`: a seat's tmux server doesn't answer (shown as "not answering"). */
  status: "running" | "partial" | "stopped" | "not_answering";
  /** OPR.0.4.4.21 — additive: seats needing attention (lifecycle/startup
   *  attention, needs_input, held, startup error) folded daemon-side. */
  attentionCount?: number;
  lifecycleState?: "running" | "recoverable" | "stopped" | "degraded" | "attention_required" | "not_answering";
  uptime: string | null;
  latestSnapshot: string | null;
  /** OPR.0.3.3.19 - ISO timestamp when archived, or null if active. Present
   *  only when the daemon supports archive; optional for back-compat. */
  archivedAt?: string | null;
  /** OPR.0.3.3.19 - convenience flag; true iff the rig is archived. */
  isArchived?: boolean;
}

export interface NodeEntry {
  nodeId?: string;
  /** Served daemon attention, never re-derived here. Missing on an older daemon. */
  needsAttention?: boolean;
  arbitratedNeedsInput?: boolean | null;
  needsInputEvidence?: { rung: string; observedAt: string } | null;
  rigId: string;
  rigName: string;
  logicalId: string;
  podId: string | null;
  podNamespace?: string | null;
  /** Slice 13 fix 2 — the serving daemon's boot-reconciled self-id, stamped per row at the source
   *  (null before the daemon reconciles). Distinct from the -A fan-out's `hostId`, which is the
   *  CALLER'S registry alias for the host it queried. */
  hostSelfId?: string | null;
  canonicalSessionName: string | null;
  nodeKind: "agent" | "infrastructure";
  runtime: string | null;
  configuredAccount?: string | null;
  model: string | null;
  modelObservation?: ModelObservation;
  turnResults?: RecentTurnResults;
  /** #3513: the Remote Control session the seat's own hooks last reported (null sessionId: seen absent); null or absent
   *  when no observation applies. A last-seen observation, not proof of a live connection. */
  remoteControl?: { sessionId: string | null; observedAt: string } | null;
  sessionStatus: string | null;
  intentionallyStopped?: boolean;
  standbyStopped?: true;
  onDemand?: true;
  wakeState?: "waking" | "waiting_for_capacity" | "wake_failed";
  wakeReason?: string;
  wakeStartedAt?: string;
  lastWokeAt?: string;
  keepAlive?: boolean;
  keepAliveIncident?: { attempts: number; exhausted: boolean; lastError: string | null; lastAttemptAt: string | null };
  startupStatus: "pending" | "ready" | "attention_required" | "failed" | null;
  restoreOutcome: string;
  /** The conversation outcome restore or handover recorded for the current occupant: `resumed` when a restore's resume
   *  launch, or a strict operator-recovered proof, brought back this occupant's conversation. */
  continuityOutcome?: string | null;
  /** The stage of this session's own startup failure while startup needs attention (`harness_not_started`: no harness). */
  latestErrorStage?: string | null;
  // OPR.0.4.3.06 — challenge-verified orientation, distinct from startupStatus.
  oriented?: string;
  lifecycleState?: "running" | "detached" | "recoverable" | "attention_required" | "unknown" | "not_answering";
  tmuxAttachCommand: string | null;
  resumeCommand: string | null;
  resumeCommandLabel?: string | null;
  latestError: string | null;
  /** Slice 15 — `terminal-active` primitive. true=producing output,
   *  false=silent past threshold, null=no signal. NEVER derived from
   *  hasAssignedWork (non-inference contract). */
  terminalActive?: boolean | null;
  /** S19 — the served taxonomy state (display pre-derived by the daemon's one bridge). */
  activityState?: {
    activity: string;
    display: string;
    needsInput: { count: number; reason: string | null };
    decidedBy: string | null;
    /** #99: the usage limit the activity oracle holds, its stated reset and where that reset stands. */
    usageLimit?: (UsageLimitFields & { rung?: string }) | null;
  } | null;
  identityVerdict?: { verdict?: string; reason?: string | null; observedAt?: string | null; evidence?: { observedCommand?: string | null } | null } | null;
  /** The daemon's reading beside the lifecycle: the current identity check saw a shell in the foreground and didn't verify
   *  the seat's agent. Absent otherwise. */
  agentLiveness?: { state: "not_verified"; reason: "shell_foreground"; command: string; observedAt: string }
    | { state: "exited"; reason: "agent_exited_to_shell"; command: string; observedAt: string; adopted?: true };
  /** #4443: startup reads ready from the pane, while the conversation it was asked to resume isn't proven. */
  conversationUnverified?: { since: string; detail: string };
  /** A running agent seat's rig command against the daemon's (stale, broken, current or unknown). Missing on an older
   *  daemon and for a seat that isn't a running agent. */
  seatRig?: SeatRigState;
  /** The registry's recorded session status, kept when the served sessionStatus is corrected. */
  storedSessionStatus?: string | null;
  /** A community harness's seat: its label, maintainer and declared limits. */
  communityHarness?: { harness: string; maintainer: string | null; limits: string[]; identity: string; needsInput: string; presetError?: string;
    activityHooks?: string[] };
  /** Configured literal argv prefix wrapping local built-in Pi/Codex launches; omitted when absent. */
  launchWrapper?: string[];
  /** Slice 15 — `has-work-to-do` primitive. Derived from queue_items;
   *  NEVER derived from terminalActive. */
  hasAssignedWork?: boolean;
  /** Total active assignments (pending + in-progress + blocked). */
  assignedWorkCount?: number;
  /** Slice 15 — pending qitem count for this seat (cheap aggregate). */
  pendingWorkCount?: number;
  inProgressWorkCount?: number;
  blockedWorkCount?: number;
  /** OPR.0.3.4.11 — held reason from node.held event. */
  heldReason?: string | null;
  /** #2456: the required startup files this occupant's handover started it without. */
  startedWithoutRequired?: string[];
  /** OpenRig's own paste standing unsubmitted in the seat's input ("input holds OpenRig's unsubmitted message <id> since <T>"). */
  inputHolds?: string;
  agentActivity?: {
    state: "running" | "needs_input" | "idle" | "unknown";
    reason: string;
    evidenceSource: string;
    sampledAt: string;
    evidence: string | null;
    rawEvent?: string | null;
    rawSubtype?: string | null;
    stale?: boolean;
    fallback?: boolean;
  };
  /** A Claude seat's newest finished turn that no later sign-in failure followed (#5275); kept while the seat idles. Missing on
   *  an older daemon and for other runtimes. */
  finishedTurnAt?: string | null;
  statusLineDecision?: { decision: "kept_custom"; layer?: "user" | "project" | "local" | "--settings"; collectorAdded: false }
    | { decision: "collector_added"; collectorAdded: true }
    | { decision: "unknown"; reason: string; collectorAdded: false };
  // PL-012: context-usage block surfaced from the daemon's
  // /api/rigs/:id/nodes route (already populated). Optional because
  // older daemons may not emit it.
  contextUsage?: {
    source?: string | null;
    reporter?: "harness" | null;
    availability: "known" | "unknown";
    usedPercentage: number | null;
    configuredBudget?: { tokens: number; usedPercentage: number | null; source: string } | null;
    /** Claude Code 2.1.336+: Claude's percentage of its auto-compact window; `usedPercentage` is of the full window. */
    compactionUsedPercentage?: number | null;
    fresh: boolean;
    state?: "critical" | "warning" | "low" | "unknown";
    sampledAt: string | null;
  };
  /** OPR.0.4.0.34 — resume summary from the daemon node-inventory. resumeToken
   *  is the SECRET: surfaced as a present-boolean in compact, value only in --full. */
  resumeType?: string | null;
  resumeToken?: string | null;
  /** OPR.0.4.0.34 — startup-completion timestamp; the compact `lastActivity`
   *  fallback when no agentActivity sample exists. */
  startupCompletedAt?: string | null;
  [key: string]: unknown;
}

// L3-followup: human-output budgets bound default terminal output for hosts
// with realistic agent counts. `--full` opts out. JSON output remains
// unbounded by default for back-compat (Decision C hybrid).
function extractRigName(sessionName: string): string | undefined {
  // OPR.0.4.6.MH1 FR-8: the shared parse contract (greedy first-@ rig).
  return sessionRigOf(sessionName);
}

/** The ONE active-rig predicate (LEG-7 extraction, fold-wave qitem 79159e6f): a rig is active unless
 *  its lifecycle status is exactly "stopped". Shared by the bare-default table projection and the
 *  rigsOnHost scope count so the "1 of N" label and the shown rows can never diverge (the
 *  derived-label-must-carry-liveness class the LEG-2 QA flagged). */
export function isActiveRig(entry: { status?: string | null }): boolean {
  return entry.status !== "stopped";
}

const HUMAN_RIG_BUDGET = 50;
const HUMAN_NODE_BUDGET = 100;

// L3-followup: --filter accepts only this allow-list. Unknown keys produce a
// clear error with the supported list (Guard Review Checklist: filter-parser
// security).
//
// PL-019 item 1: extends the allow-list with the nested key `agentActivity.state`.
// This is the only nested filter key v0 supports; the parser checks for the
// dotted form explicitly. Bare `agentActivity` is intentionally NOT a filter
// key — it's an object, not a scalar; project it via --fields if you need it.
const ALLOWED_FILTER_KEYS = new Set([
  "status",
  "lifecycleState",
  "name-prefix",
  "name",
  "agentActivity.state",
  // PL-012: context-usage filters. percent is numeric (>=, >, <=, <, =);
  // state is enum (critical / warning / low / unknown — lockstep with
  // computeContextHealthSummary tier vocabulary).
  "contextUsage.percent",
  "contextUsage.state",
]);

// PL-019 item 1: when filter key is `agentActivity.state`, the value is
// validated against the AgentActivityState enum. Invalid values produce a
// three-part error (what failed / what's allowed / what to do).
const ALLOWED_AGENT_ACTIVITY_STATES = new Set(["running", "needs_input", "idle", "unknown"]);

// PL-012: ALLOWED_CONTEXT_USAGE_STATES — must stay lockstep with the
// daemon's computeContextHealthSummary urgency vocab.
const ALLOWED_CONTEXT_USAGE_STATES = new Set(["critical", "warning", "low", "unknown"]);

const NUMERIC_FILTER_KEYS = new Set(["contextUsage.percent"]);
type NumericComparator = ">=" | ">" | "<=" | "<" | "=";
const NUMERIC_OPERATORS: NumericComparator[] = [">=", "<=", ">", "<", "="];

// C9a: --fields accepts a per-level allow-list. Unknown keys produce a clear
// error with the supported list, mirroring the --filter rejection pattern.
// Per-level because rig and node entries have different schemas (PsEntry
// rig-level vs NodeEntry node-level).
//
// Source of truth: PsEntry / NodeEntry interfaces above. `name` exists at
// rig-level only; `rigName` is the alias and exists at both levels (per the
// closed `rig ps trust and scale-safety` slice at openrig 0a9fb43).
const ALLOWED_RIG_FIELDS = new Set([
  "attentionCount",
  "rigId",
  "name",
  "rigName",
  "nodeCount",
  "runningCount",
  "activeCount",
  "usageLimitCount",
  "activeAtUsageLimitCount",
  "hasWorkCount",
  "status",
  "lifecycleState",
  "uptime",
  "latestSnapshot",
]);
const ALLOWED_NODE_FIELDS = new Set([
  "rigId",
  "rigName",
  "logicalId",
  "podId",
  "podNamespace",
  "hostSelfId",
  "canonicalSessionName",
  "nodeKind",
  "runtime",
  "configuredAccount",
  "communityHarness",
  "launchWrapper",
  "model",
  "modelObservation",
  "turnResults",
  "remoteControl",
  "sessionStatus",
  "intentionallyStopped",
  "standbyStopped",
  "onDemand",
  "wakeState",
  "wakeReason",
  "wakeStartedAt",
  "lastWokeAt",
  "keepAlive",
  "keepAliveIncident",
  "startupStatus",
  "restoreOutcome",
  "oriented",
  "lifecycleState",
  "tmuxAttachCommand",
  "resumeCommand",
  "resumeCommandLabel",
  "latestError",
  "terminalActive",
  "hasAssignedWork",
  "assignedWorkCount",
  "pendingWorkCount",
  "inProgressWorkCount",
  "blockedWorkCount",
  "agentActivity",
  "activityState",
  "needsAttention",
  "arbitratedNeedsInput",
  "needsInputEvidence",
  "contextUsage",
  "statusLineDecision",
  "heldReason",
  "startedWithoutRequired",
  "inputHolds",
  "storedSessionStatus",
  "identityVerdict",
  "agentSummary",
  "label",
  "seatRig",
]);

interface PsCliOptions {
  json?: boolean;
  cleanup?: boolean;
  resources?: boolean;
  nodes?: boolean;
  full?: boolean;
  verbose?: boolean;
  limit?: string;
  fields?: string;
  summary?: boolean;
  filter?: string;
  host?: string;
  allHosts?: boolean;
  hosts?: string;
  active?: boolean;
  running?: boolean;
  allRigs?: boolean;
  rig?: string;
  session?: string;
  /** OPR.0.3.3.19 - include archived rigs (default excludes them). Parity
   *  with `rig stream list --include-archived`. */
  includeArchived?: boolean;
}

export interface PsDeps extends StatusDeps {
  /**
   * Cross-host hooks. Both default to the production loaders/executors; tests
   * inject in-package mocks so no real ssh / no real ~/.ssh / no real network
   * is touched. Mirrors the SendDeps/CaptureDeps shape from the closed
   * cross-host-rig-commands slice (cdce3a6).
   */
  hostRegistryLoader?: () => ReturnType<typeof loadHostRegistry>;
  crossHostRun?: (
    host: Parameters<typeof runCrossHostCommand>[0],
    argv: readonly string[],
    opts?: RunCrossHostCommandOpts,
  ) => ReturnType<typeof runCrossHostCommand>;
}

interface ParsedFilter {
  key: string;
  value: string;
  /** PL-012: numeric comparator for keys in NUMERIC_FILTER_KEYS;
   *  defaults to "=" (equality) for all other keys. */
  op: NumericComparator;
  /** PL-012: parsed numeric value when op is a numeric comparator. */
  numericValue?: number;
}

function parseFilter(filter: string): ParsedFilter | { error: string } {
  // PL-012: pre-detect numeric comparators (>=, <=, >, <, =) so callers
  // can write `contextUsage.percent>=80`. Order matters: check >= and
  // <= before > and < so the longer prefix wins.
  let op: NumericComparator = "=";
  let opIdx = -1;
  for (const candidate of NUMERIC_OPERATORS) {
    const i = filter.indexOf(candidate);
    if (i !== -1) {
      // Prefer the leftmost match; on tie, prefer the longest comparator.
      if (opIdx === -1 || i < opIdx || (i === opIdx && candidate.length > op.length)) {
        opIdx = i;
        op = candidate;
      }
    }
  }
  if (opIdx === -1) {
    return { error: `--filter must be key<op>value (op = ${NUMERIC_OPERATORS.join(", ")}); got: '${filter}'` };
  }
  const key = filter.slice(0, opIdx);
  const value = filter.slice(opIdx + op.length);
  if (!ALLOWED_FILTER_KEYS.has(key)) {
    return {
      error: `Unknown --filter key '${key}'. Supported: ${[...ALLOWED_FILTER_KEYS].sort().join(", ")}`,
    };
  }
  if (!value) {
    return { error: `--filter value is empty for key '${key}'` };
  }

  // PL-012: numeric-keyed filters validate the value parses as a finite
  // number. Three-part error per the existing convention.
  if (NUMERIC_FILTER_KEYS.has(key)) {
    const numericValue = Number(value);
    if (!Number.isFinite(numericValue)) {
      return {
        error: `--filter ${key}${op}'${value}' is not a numeric value. ` +
          `Allowed: a finite number (e.g., ${key}>=80). ` +
          `Use 'rig ps --nodes --fields contextUsage --json' to see what daemon is reporting.`,
      };
    }
    return { key, value, op, numericValue };
  }

  // PL-012: contextUsage.state enum guard — same shape as agentActivity.state.
  if (key === "contextUsage.state" && !ALLOWED_CONTEXT_USAGE_STATES.has(value)) {
    return {
      error: `--filter contextUsage.state='${value}' is not a valid context state. ` +
        `Allowed: ${[...ALLOWED_CONTEXT_USAGE_STATES].sort().join(", ")}. ` +
        `Use 'rig ps --nodes --fields contextUsage --json' to see what daemon is reporting.`,
    };
  }

  // PL-019 item 1: agentActivity.state is enum-valued; reject invalid values
  // up-front so operators don't get a silent empty result on a typo. Three-part
  // shape per `feedback_smart_agents_no_bureaucracy.md`: what failed / what's
  // allowed / what to do.
  if (key === "agentActivity.state" && !ALLOWED_AGENT_ACTIVITY_STATES.has(value)) {
    return {
      error: `--filter agentActivity.state='${value}' is not a valid activity state. ` +
        `Allowed: ${[...ALLOWED_AGENT_ACTIVITY_STATES].sort().join(", ")}. ` +
        `Use 'rig ps --nodes --fields agentActivity --json' to see what daemon is reporting.`,
    };
  }

  // Non-numeric keys must use op = "=".
  if (op !== "=") {
    return {
      error: `--filter ${key}${op}... uses a numeric comparator on a non-numeric key. ` +
        `Allowed numeric keys: ${[...NUMERIC_FILTER_KEYS].sort().join(", ")}. ` +
        `Use ${key}=<value> for equality.`,
    };
  }
  return { key, value, op };
}

// PL-012: derive a context-usage tier from a numeric percent: Claude's
// compaction figure where a sample has one, else the full-window percent.
// Lockstep with daemon-side computeContextHealthSummary thresholds.
function deriveContextUsageState(percent: number | null | undefined): "critical" | "warning" | "low" | "unknown" {
  if (typeof percent !== "number") return "unknown";
  if (percent >= 80) return "critical";
  if (percent >= 60) return "warning";
  return "low";
}

// C9a: validate --fields against a per-level allow-list. Mirrors parseFilter's
// shape: rejects with a sorted-supported-list error message including the
// unknown key(s) quoted. The level-aware "Hint" fires when an operator types
// `--fields name` against a node query (the most likely confusion case
// preserved by the rigName/name aliasing at rig-level only).
function parseFields(input: string, allowed: Set<string>, level: "rig" | "nodes"): string[] | { error: string } {
  const fields = input.split(",").map((f) => f.trim()).filter((f) => f.length > 0);
  if (fields.length === 0) {
    return { error: `--fields cannot be empty` };
  }
  const unknown = fields.filter((f) => !allowed.has(f));
  if (unknown.length > 0) {
    const sorted = [...allowed].sort().join(", ");
    const hint = level === "nodes" && unknown.includes("name")
      ? ` Hint: 'name' is a rig-level field; use 'rigName' for node entries.`
      : "";
    const keyWord = unknown.length > 1 ? "keys" : "key";
    return {
      error: `Unknown --fields ${keyWord} ${unknown.map((u) => `'${u}'`).join(", ")}. Supported: ${sorted}.${hint}`,
    };
  }
  return fields;
}

interface ParsedPsControls {
  parsedFilter: ParsedFilter | null;
  limit: number | null;
  fields: string[] | null;
  useEnvelope: boolean;
  nodeOnlyFilterNotice?: string;
}

function parsePsControls(opts: PsCliOptions): ParsedPsControls | { error: string } {
  let effectiveFilter = opts.filter;
  if (opts.active) {
    // Slice 15 (finding 5): agent activity is a per-NODE signal; the LOCAL
    // rig-summary tier carries only an activeCount aggregate and cannot honestly
    // filter on it. A bare local `rig ps --active` used to be a silent no-op that
    // looked like it worked — fail loudly and state the node-only scope. Remote
    // paths (--host/--all-hosts/--hosts) FORWARD --active to the remote, which
    // applies (and re-validates) it there, so they are exempt from the local gate.
    const isRemote = !!(opts.host || opts.allHosts || opts.hosts);
    if (!opts.nodes && !isRemote) {
      return {
        error:
          `--active/--running filters agentActivity.state, a per-node signal available only at the node tier. ` +
          `Add --nodes (rig-summary rows carry no per-node activity) — nothing was filtered.`,
      };
    }
    if (effectiveFilter) {
      return {
        error:
          `--active and --filter cannot be combined. ` +
          `--active is sugar for --filter agentActivity.state=running. ` +
          `Pick one form, or compose by upgrading to --filter directly.`,
      };
    }
    effectiveFilter = "agentActivity.state=running";
  }

  let parsedFilter: ParsedFilter | null = null;
  if (effectiveFilter) {
    const result = parseFilter(effectiveFilter);
    if ("error" in result) return result;
    parsedFilter = result;
  }

  // Context usage and agent activity are per-node signals. Remote --active is forwarded.
  // Preserve the rig-tier output contract, but make the unsupported scope
  // visible instead of silently implying that the filter was applied.
  const nodeOnlyFilterNotice = parsedFilter &&
    (parsedFilter.key === "contextUsage.percent" || parsedFilter.key === "contextUsage.state" ||
      (parsedFilter.key === "agentActivity.state" && !opts.active)) &&
    !opts.nodes
    ? `Notice: --filter ${parsedFilter.key} is node-level and was not applied at the rig tier; use --nodes to apply it.`
    : undefined;

  const limit = opts.limit !== undefined ? Number(opts.limit) : null;
  if (limit !== null && (opts.limit?.trim() === "" || !Number.isInteger(limit) || limit < 0)) {
    return { error: `--limit must be a non-negative integer; got '${opts.limit}'` };
  }

  let fields: string[] | null = null;
  if (opts.fields !== undefined) {
    const fieldsLevel: "rig" | "nodes" = opts.nodes ? "nodes" : "rig";
    const fieldsAllowed = fieldsLevel === "nodes" ? ALLOWED_NODE_FIELDS : ALLOWED_RIG_FIELDS;
    const fieldsResult = parseFields(opts.fields, fieldsAllowed, fieldsLevel);
    if ("error" in fieldsResult) return fieldsResult;
    fields = fieldsResult;
  }

  return {
    parsedFilter,
    limit,
    fields,
    useEnvelope: parsedFilter !== null || limit !== null || fields !== null || opts.summary === true,
    nodeOnlyFilterNotice,
  };
}

function applyRigFilter(entries: PsEntry[], filter: ParsedFilter): PsEntry[] {
  return entries.filter((e) => {
    if (filter.key === "status") return e.status === filter.value;
    if (filter.key === "lifecycleState") return e.lifecycleState === filter.value;
    if (filter.key === "name-prefix") return (e.rigName ?? e.name).startsWith(filter.value);
    if (filter.key === "name") return (e.rigName ?? e.name) === filter.value;
    // PL-019 item 1: agentActivity.state is node-level only; at the rig
    // level it has no meaning, so the filter passes everything through and
    // the user gets all rigs (the operator can `--nodes` to scope it).
    if (filter.key === "agentActivity.state") return true;
    // PL-012: contextUsage.* is node-level only. The caller emits a notice
    // at the rig tier, while retaining the existing output for compatibility.
    if (filter.key === "contextUsage.percent" || filter.key === "contextUsage.state") return true;
    return true;
  });
}

function applyNodeFilter(entries: NodeEntry[], filter: ParsedFilter): NodeEntry[] {
  return entries.filter((n) => {
    // status maps to sessionStatus for nodes; lifecycleState applies directly.
    if (filter.key === "status") return n.sessionStatus === filter.value;
    if (filter.key === "lifecycleState") return n.lifecycleState === filter.value;
    if (filter.key === "name-prefix") return n.rigName.startsWith(filter.value);
    if (filter.key === "name") return n.rigName === filter.value;
    // PL-019 item 1: nested-key traversal for agentActivity.state. Nodes
    // without an agentActivity attachment never match a non-unknown filter
    // value (the daemon reports `unknown` when it has no signal — explicit).
    if (filter.key === "agentActivity.state") return n.agentActivity?.state === filter.value;
    // PL-012: contextUsage.percent — numeric comparison. Nodes with no
    // sample fail every comparator (operator can filter on
    // contextUsage.state=unknown to find them).
    if (filter.key === "contextUsage.percent") {
      const pct = n.contextUsage?.usedPercentage;
      if (typeof pct !== "number" || filter.numericValue === undefined) return false;
      switch (filter.op) {
        case ">=": return pct >= filter.numericValue;
        case ">":  return pct >  filter.numericValue;
        case "<=": return pct <= filter.numericValue;
        case "<":  return pct <  filter.numericValue;
        case "=":  return pct === filter.numericValue;
      }
    }
    if (filter.key === "contextUsage.state") {
      const derived = n.contextUsage?.state
        ?? deriveContextUsageState(n.contextUsage?.compactionUsedPercentage ?? n.contextUsage?.usedPercentage ?? null);
      return derived === filter.value;
    }
    return true;
  });
}

// OPR.0.3.3.19 - build the /api/ps path, opting archived rigs back in when
// --include-archived is set. Default (no flag) leaves the daemon's
// archived-excluding default in force.
function fanOutNodesError(): string {
  return [
    "rig ps --all-hosts/--hosts --nodes: per-node fan-out requires the FULL explicit ladder.",
    "  rig ps --all-hosts --nodes -A             (fleet nodes per host, projected rows)",
    "  rig ps --all-hosts --nodes -A --full      (complete per-node records — the last rung)",
    "One rig's seats on one host: rig ps --host <id> --nodes --rig <name>.",
  ].join("\n");
}

/**
 * OPR.0.4.4.21 FR-2/FR-3 — THE centralized disclosure-ladder validator.
 * Runs BEFORE the local/HTTP-host/SSH/fan-out dispatch split so every path
 * obeys one grammar (qa1 plan-review: remote mode bypassed the session-rig
 * injection and fanned wide). Principle (arch-ratified): IMPLICIT SCOPE
 * DEFAULTS DON'T CROSS HOST BOUNDARIES — the session-rig default has no
 * stable referent on a remote host (a same-named rig there would silently
 * misresolve), so remote per-node views are explicit-or-error.
 * Returns the teaching error text, or null when the invocation is valid.
 */
export function validatePsLadder(opts: PsCliOptions, callerRig: string | undefined): string | null {
  const isFanOut = !!(opts.allHosts || opts.hosts);
  const isSingleRemote = !!opts.host;

  // SWEEP-b (shape f2576102) — `--session` is a --nodes filter; on the rig tier it was
  // accepted-and-dropped (silent all-rigs listing). Reject with the valid form taught.
  if (opts.session !== undefined && !opts.nodes) {
    return [
      "rig ps --session: '--session' filters NODES, so it needs the --nodes tier.",
      "Valid form: rig ps --nodes --session <member@rig> (add --rig/-A for scope).",
    ].join("\n");
  }

  // FR-3: -A/--all-rigs has exactly ONE meaning — the --nodes fleet widener.
  if (opts.allRigs && !opts.nodes) {
    return [
      "rig ps -A: '-A/--all-rigs' now has exactly one meaning — the --nodes fleet widener.",
      "The consolidated all-rigs view IS the default: just run 'rig ps'.",
      "Fleet nodes: rig ps --nodes -A (add --full for complete per-node records).",
      "Archived history: rig ps --include-archived.",
    ].join("\n");
  }

  // FR-5: multi-host fan-out is rollup-only UNLESS the full explicit
  // ladder is requested — `--nodes -A` per host (`--full` for complete
  // records), exactly as the PRD writes it. Anything less explicit under
  // --nodes errors; never silent rig-tier data under a --nodes flag.
  if (opts.nodes && isFanOut && !opts.allRigs) {
    return fanOutNodesError();
  }

  // FR-2: --nodes always names its scope — session default locally,
  // explicit --rig / -A everywhere else. Never an implicit fan-out.
  if (opts.nodes && !opts.rig && !opts.allRigs) {
    if (isFanOut) {
      return fanOutNodesError();
    }
    if (isSingleRemote) {
      return [
        `rig ps --host ${opts.host} --nodes: no target — the local session's rig is not a remote scope`,
        "(implicit scope defaults don't cross host boundaries; a same-named remote rig would silently misresolve).",
        `Name one: rig ps --host ${opts.host} --nodes --rig <name>, or that host's fleet explicitly: rig ps --host ${opts.host} --nodes -A.`,
      ].join("\n");
    }
    if (!callerRig) {
      return [
        "rig ps --nodes: no target — outside a managed session there is no current rig to default to.",
        "Name one: rig ps --nodes --rig <name>, or go fleet-wide explicitly: rig ps --nodes -A.",
      ].join("\n");
    }
  }

  return null;
}

function psApiPath(opts: PsCliOptions): string {
  return opts.includeArchived ? "/api/ps?includeArchived=true" : "/api/ps";
}

function selectFields<T extends Record<string, unknown>>(entries: T[], fields: string[]): Array<Record<string, unknown>> {
  return entries.map((e) => {
    const out: Record<string, unknown> = {};
    for (const f of fields) out[f] = e[f];
    return out;
  });
}

function selectFanOutFields(entries: Array<Record<string, unknown>>, fields: string[]): Array<Record<string, unknown>> {
  return entries.map((e) => {
    const [selected] = selectFields([e], fields);
    return { ...selected, hostId: e.hostId };
  });
}

/** The full table's notes: its selected diagnostic, with a served held limit's reset after it. */
function fullNotesWithLimit(n: NodeEntry, notes: string): string {
  return n.activityState?.usageLimit ? withUsageLimitReset(notes, n.activityState.usageLimit) : notes;
}

function hasCurrentUsageLimit(node: NodeEntry): boolean {
  // The oracle's held limit (any runtime, Claude's included), else Codex's current at_limit hook as before.
  if (node.activityState?.usageLimit) return true;
  const activity = node.agentActivity;
  return activity?.state === "unknown" && activity.reason === "usage_limit"
    && activity.rawEvent === "at_limit" && activity.evidenceSource === "runtime_hook"
    && activity.stale === false && !activity.fallback;
}

/** One line per community harness seat: what OpenRig knows about it, and what it doesn't. */
export function formatCommunityHarnessLine(seat: string, app: NonNullable<NodeEntry["communityHarness"]>): string {
  if (app.presetError) return `Community harness (${seat}): ${app.harness}: ${app.presetError}.`;
  const limits = app.limits.length ? `; declared limits: ${app.limits.join("; ")}` : "";
  return `Community harness (${seat}): ${app.harness}, maintained by ${app.maintainer}, not tested by OpenRig. Identity ${app.identity}; needs-input ${app.needsInput}${limits}.`;
}

function missingSessionGuidance(node: NodeEntry): string | null {
  return node.identityVerdict?.reason === "session_missing_tmux_unavailable"
    ? "tmux session last observed missing; latest tmux reading unavailable; restore or relaunch the seat"
    : node.identityVerdict?.reason === "session_missing" ? "tmux session missing; restore or relaunch the seat" : null;
}

/** A recorded-running seat whose tmux server doesn't answer (the daemon's `not_answering` lifecycle): nothing can be
 *  typed into it or read from it until it answers. Not known stopped. */
function terminalNotAnswering(node: NodeEntry): boolean {
  return !node.intentionallyStopped && (node.lifecycleState === "not_answering"
    || (node.sessionStatus === "running" && node.identityVerdict?.reason === "tmux_not_answering"));
}

/** What a node cell narrower than "not answering" shows for such a seat. */
const NOT_ANSWERING_CELL = "no answer";

function notAnsweringLine(seat: string, node: NodeEntry): string {
  return `Terminal (${seat}): not answering: recorded running, but its tmux server gave no answer at the last check (${node.identityVerdict?.observedAt ?? "time unknown"}). Nothing can be typed into it until it answers.`;
}

/** A recorded-running seat whose applicable identity check could not reach tmux: its liveness is
 *  unconfirmed, not known dead. Codex's mismatch verdict keeps its own attention path. */
function livenessUnconfirmed(node: NodeEntry): boolean {
  return node.sessionStatus === "running" && !node.intentionallyStopped
    && node.identityVerdict?.verdict === "tmux_unavailable" && !terminalNotAnswering(node);
}

function livenessLine(seat: string, node: NodeEntry): string {
  return `Liveness (${seat}): recorded running, not confirmed: tmux was unavailable at the last observation (${node.identityVerdict?.observedAt ?? "time unknown"}).`;
}

/** A recorded-running seat whose current identity check saw a shell in the pane's foreground and didn't verify its agent
 *  (the daemon's agentLiveness), a stored shell observation; delivery checks the target again and applies its runtime's own
 *  policy. Not known stopped: the agent can run behind a wrapper. */
function agentNotVerified(node: NodeEntry): boolean {
  return node.agentLiveness?.state === "not_verified" || node.agentLiveness?.state === "exited";
}

function agentLivenessLine(seat: string, node: NodeEntry, remoteHost?: string): string {
  const liveness = node.agentLiveness!;
  const { command, observedAt } = liveness;
  if (liveness.state === "exited") {
    // An adopted seat (origin=claimed) refuses rig seat stop, so it gets rig unclaim, as rig seat status gives it.
    return `Liveness (${seat}): recorded running, agent exited: the pane holds an idle ${command} with nothing running in it (identity `
      + `check at ${observedAt}). ${liveness.adopted ? adoptedExitedText(seat, remoteHost)
        : exitedRecoveryText({ seat, rig: node.rigName, logicalId: node.logicalId, host: remoteHost })}`;
  }
  return `Liveness (${seat}): recorded running, agent not verified: the pane's foreground is ${command}, not a verified `
    + `${node.runtime ?? "agent"} agent (identity check at ${observedAt}). It may have exited to its shell, or run behind a `
    + `wrapper; rig capture ${seat} shows the pane.`;
}

/** The registered host a nodes read comes from, when it isn't this machine's daemon: this machine's id for it, and how this
 *  machine reaches it. Only through an SSH entry can `rig seat restart --host` run a restart there (run-on-host.ts). */
export interface NodesHost { id: string; transport: "ssh" | "http" }

/** A remote seat's restart step, made right for running on this machine, once, before every view (the table's lines,
 *  --json, --full, --fields seatRig and --all-hosts). Read through an SSH entry, it gains `--host <id>`, so it reaches
 *  that host's daemon rather than this machine's. Read through any other entry, which `rig seat restart --host` can't use,
 *  it names the host to run it on. A step that isn't a restart command, and every seat read from this machine's daemon,
 *  is kept as served. */
export function withSeatRigHost(nodes: NodeEntry[], host?: NodesHost): NodeEntry[] {
  if (!host) return nodes;
  return nodes.map((n) => {
    const rig = n.seatRig;
    if (!isSeatRigState(rig) || (rig.state !== "stale" && rig.state !== "broken") || !rig.nextStep.startsWith("rig seat restart ")) return n;
    const nextStep = host.transport === "ssh" ? `${rig.nextStep} --host ${shellQuote(host.id)}` : `On host ${host.id}, run: ${rig.nextStep}`;
    return { ...n, seatRig: { ...rig, nextStep } };
  });
}

/** The lines under the nodes table for running seats whose rig command isn't the daemon's: one per stale or broken seat
 *  (its rig and the daemon's, with versions and paths, and the next step), and, only beside those (an upgrade is under
 *  way), one counting the seats whose rig command the daemon couldn't tell from their launch records. The JSON keeps every
 *  unknown seat's state. A seat the daemon serves no `seatRig` for gets no line. Each step is printed as given: a remote
 *  seat's was made right for this machine before every view (withSeatRigHost). `hostId`: the registered host the nodes
 *  were read from, when it isn't this machine's daemon; the unknown line then names it, as rig doctor reads its own
 *  machine's seats. */
export function seatRigLines(nodes: NodeEntry[], hostId?: string): string[] {
  const lines: string[] = [];
  let unknown = 0;
  for (const n of nodes) {
    if (!isSeatRigState(n.seatRig)) continue;
    if (n.seatRig.state === "unknown") { unknown += 1; continue; }
    const line = seatRigLine(n.canonicalSessionName ?? n.logicalId, n.seatRig);
    if (line) lines.push(line);
  }
  if (unknown > 0 && lines.length > 0) {
    lines.push(`Rig command: unknown for ${unknown} running seat${unknown === 1 ? "" : "s"} (rig ps reads only what a seat's launch recorded); rig doctor${hostId ? ` on host ${hostId}` : ""} reads ${unknown === 1 ? "it" : "them"} live.`);
  }
  return lines;
}

/** #4443: the seat runs, while the conversation it was asked to resume isn't proven. */
function conversationUnverifiedPsLine(seat: string, unverified: { since: string; detail: string }): string {
  return `Conversation (${seat}): unverified since ${unverified.since}: the seat is running, but the conversation it was `
    + `asked to resume isn't proven. A later proof of that conversation marks it verified.${unverified.detail ? ` Startup said: ${unverified.detail}` : ""}`;
}

// OPR.0.4.0.34 — the compact orch field set (PRD FR-4). Carries the
// source-available identity + state + resume-summary fields an orchestrator
// needs at a glance, WITHOUT leaking the resume token value or resumeCommand
// (security). recoveryGuidance/currentUsage stay on the node detail (slice 26).

// 0.5.1 rig ps telemetry (founder-directed): render the DECLARED model.
//
// A blank here must NOT join the em-dash family every other empty cell uses.
// 13 of 15 claude-code seats carry no declared model, and a reader seeing "—"
// would reasonably conclude the seat HAS no model rather than that none was
// declared. "not-declared" is the honest word for an absent declaration.
//
// SCOPE, stated because the column invites a wider reading: this is the
// SPEC-DECLARED model (nodes.model), NOT the model the seat is running. The
// last observed native model is reported separately, with its provenance and time.
/** One line per seat, except that a runtime's seats with no model reader share one line (#1680). It keeps every
 *  configured model with its count. Each seat's own configured model stays in `--full`'s MODEL(DECLARED) column and in
 *  `--json`; the lines themselves collapse in every human view. */
export function modelLines(nodes: NodeEntry[]): string[] {
  const lines: string[] = [];
  const unsupported = new Map<string, NodeEntry[]>();
  const observed = new Map<NodeEntry, ModelObservation>();
  for (const n of nodes) {
    const observation = modelObservation(n.modelObservation, n.sessionStatus === "running");
    observed.set(n, observation);
    if (observation.status === "unknown" && observation.reason === "unsupported-runtime") {
      const runtime = n.runtime ?? "unknown";
      unsupported.set(runtime, [...(unsupported.get(runtime) ?? []), n]);
    }
  }
  const summarized = new Set<string>();
  for (const n of nodes) {
    const runtime = n.runtime ?? "unknown";
    const group = unsupported.get(runtime);
    if (group && group.length > 1 && group.includes(n)) {
      if (summarized.has(runtime)) continue;
      summarized.add(runtime);
      const configured = new Map<string, number>();
      for (const seat of group) configured.set(formatDeclaredModel(seat.model), (configured.get(formatDeclaredModel(seat.model)) ?? 0) + 1);
      lines.push(`Model (${group.length} ${runtime} seats): last observed UNKNOWN (unsupported-runtime: no model reader for ${runtime}); configured ${
        [...configured].map(([model, count]) => count > 1 ? `${model} ×${count}` : model).join(", ")}`);
      continue;
    }
    lines.push(`Model (${n.canonicalSessionName ?? n.logicalId}): configured ${formatDeclaredModel(n.model)}; last observed ${formatModelObservation(observed.get(n)!)}`);
  }
  return lines;
}

export function formatDeclaredModel(model: string | null | undefined): string {
  const m = (model ?? "").trim();
  return m.length > 0 ? m : "not-declared";
}

/** #2456: the attention reason for an occupant started without a required startup file. */
function startedWithoutLine(files: string[]): string {
  return `missing required ${files.map((file) => file.split("/").pop()).join(", ")}`;
}

/** #3571: a current Claude authentication or billing failure the daemon serves as the seat's activity, with Claude's
 *  own error value when it is a plain identifier. Null for anything else, a generic provider error included. */
export function providerFailureReason(n: NodeEntry): string | null {
  const activity = n.agentActivity;
  if (activity?.rawEvent !== "StopFailure" || activity.stale === true
    || (activity.reason !== "provider_auth_error" && activity.reason !== "provider_billing_error")) return null;
  const raw = activity.rawSubtype;
  return raw && /^[a-z0-9_]{1,64}$/.test(raw) ? `${activity.reason} (${raw})` : activity.reason;
}

/** Why a seat that needs attention does, from what the daemon recorded: a missing session, a startup error, a held
 *  message, a missing required file, the served needs-input reason, or a provider authentication or billing failure.
 *  Otherwise "reason unavailable". */
export function attentionReason(n: NodeEntry): string {
  return missingSessionGuidance(n) ?? n.latestError ?? (n.heldReason ? `held: ${n.heldReason}` : null)
    ?? (n.startedWithoutRequired?.length ? startedWithoutLine(n.startedWithoutRequired) : null)
    ?? questionReason(n) ?? providerFailureReason(n) ?? "reason unavailable";
}

/** Whether the daemon serves a live question for the seat, with its own precedence: the arbitrated needs-input answer,
 *  and the hook only when there's none. A served "no" beats a stale hook. */
export function servesQuestion(n: NodeEntry): boolean {
  return n.arbitratedNeedsInput ?? (n.agentActivity?.state === "needs_input");
}

/** The served question's reason, with the daemon's precedence: the arbitrated answer, and the hook only without one. */
export function questionReason(n: NodeEntry): string | null {
  return n.arbitratedNeedsInput === true ? n.activityState?.needsInput.reason ?? null
    : n.arbitratedNeedsInput == null && n.agentActivity?.state === "needs_input" ? n.agentActivity.reason : null;
}

export function compactNodeProjection(nodes: NodeEntry[]): Array<Record<string, unknown>> {
  return nodes.map((n) => {
    const keepDiagnostics = n.needsAttention !== false;
    const observation = n.modelObservation == null ? null : modelObservation(n.modelObservation, n.sessionStatus === "running");
    const compact: Record<string, unknown> = {
      // identity (rigId/rigName + logicalId + session) — disambiguates under -A.
      rigId: n.rigId,
      rigName: n.rigName,
      logicalId: n.logicalId,
      canonicalSessionName: n.canonicalSessionName,
      // Slice 13 fix 2 — host attribution rides the compact projection too; a
      // projected roster must stay attributable or partial reads as authoritative.
      hostSelfId: n.hostSelfId ?? null,
      // 0.5.1 founder-directed telemetry: runtime + DECLARED model.
      // node-inventory carries both; this projection dropped them, which is why
      // an orchestrator could not tell a rate-limited seat from a stalled one.
      // runtime is complete fleet-wide; model is a DECLARATION, absent on 13 of
      // 15 claude-code seats — see formatDeclaredModel for the render rule.
      runtime: n.runtime ?? null,
      ...(n.statusLineDecision ? { statusLineDecision: n.statusLineDecision,
        contextUsage: { sampledAt: n.contextUsage?.sampledAt ?? null, fresh: n.contextUsage?.fresh ?? false } } : {}),
      ...(n.communityHarness ? { communityHarness: n.communityHarness } : {}),
      ...(n.launchWrapper?.length ? { launchWrapper: n.launchWrapper } : {}),
      model: n.model ?? null,
      // Compact tuple: [literal model, evidence source, native record time].
      // Full JSON / --fields retain the complete labelled object and occupant generation.
      modelObservation: !observation ? null : observation.status === "observed"
        ? [observation.model, observation.source, observation.observedAt]
        : { status: "unknown", reason: observation.reason },
      ...(n.turnResults ? { turnResults: n.turnResults } : {}),
      // Provenance remains on --full / --fields; the compact read keeps the served flag.
      ...(n.needsAttention === undefined ? {} : { needsAttention: n.needsAttention }),
      // lifecycle + session/startup state.
      sessionStatus: n.sessionStatus,
      startupStatus: n.startupStatus,
      // OPR.0.4.3.06 — challenge-verified orientation, distinct from ready.
      oriented: n.oriented ?? "n-a",
      lifecycleState: n.lifecycleState,
      // Keep the current usage limit visible without classifying it as human attention.
      // The decided activity word, as the table shows it (the oracle's, with the screen fallback where it applies);
      // agentActivity below is the older hook-and-screen reading.
      activity: formatActivity(n),
      agentActivity: keepDiagnostics || hasCurrentUsageLimit(n)
        ? { state: n.agentActivity?.state ?? "unknown", reason: n.agentActivity?.reason }
        : { state: n.agentActivity?.state ?? "unknown" },
      // #99: the held usage limit, when seen and its stated reset, as the activity word says it.
      ...(n.activityState?.usageLimit ? { usageLimit: {
        observedAt: n.activityState.usageLimit.observedAt,
        resetsAt: n.activityState.usageLimit.resetsAt,
        reset: usageLimitResetState(n.activityState.usageLimit),
      } } : {}),
      // Work counts. Compact keeps the base pending-only key plus the active
      // total needed for honest rendering; exact state siblings remain on
      // --full and explicit --fields.
      hasAssignedWork: n.hasAssignedWork,
      assignedWorkCount: n.assignedWorkCount,
      pendingWorkCount: n.pendingWorkCount,
      // resume summary — type + PRESENT boolean only (never the token value).
      resumeType: n.resumeType ?? null,
      resumeTokenPresent: Boolean(n.resumeToken),
      // updated/age proxy. The node-list emits no dedicated `updatedAt`; the
      // freshest signal is agentActivity.sampledAt, then startupCompletedAt,
      // else null (documented FR-4 fallback — not a fabricated timestamp).
      lastActivity: n.agentActivity?.sampledAt ?? n.startupCompletedAt ?? null,
    };
    if (n.intentionallyStopped !== undefined) compact.intentionallyStopped = n.intentionallyStopped;
    if (n.standbyStopped) compact.standbyStopped = true;
    if (n.onDemand) compact.onDemand = true;
    for (const key of ["wakeState", "wakeReason", "wakeStartedAt", "lastWokeAt"] as const) if (n[key]) compact[key] = n[key];
    if (n.keepAlive !== undefined) compact.keepAlive = n.keepAlive;
    if (n.keepAliveIncident) {
      const { attempts, exhausted, lastAttemptAt } = n.keepAliveIncident;
      // Full/selected JSON retains the daemon error; compact output avoids adding diagnostic text.
      compact.keepAliveIncident = { attempts, exhausted, lastAttemptAt };
    }
    // #3513: only a served observation; its time says when it was last seen.
    if (n.remoteControl) compact.remoteControl = { sessionId: n.remoteControl.sessionId, observedAt: n.remoteControl.observedAt };
    // The served identity evidence (verdict, reason, observation time) and the registry's recorded
    // status, without the raw evidence; recorded running is not a check that the process is alive.
    if (n.storedSessionStatus !== undefined) compact.storedSessionStatus = n.storedSessionStatus;
    if (n.identityVerdict) {
      const { verdict, reason, observedAt } = n.identityVerdict;
      // Only what was served: an absent time stays absent, never filled in.
      compact.identityVerdict = { ...(verdict ? { verdict } : {}), ...(reason ? { reason } : {}), ...(observedAt ? { observedAt } : {}) };
    }
    if (n.agentLiveness) compact.agentLiveness = n.agentLiveness;
    // #4443: the unproven conversation and its receipt, beside a ready startup.
    if (n.conversationUnverified) compact.conversationUnverified = n.conversationUnverified;
    // A seat whose rig command is stale, broken or unknown, as served (a remote seat's restart step made right for this
    // machine: withSeatRigHost); a current one stays on --full and --fields seatRig.
    if (n.seatRig && n.seatRig.state !== "current") compact.seatRig = n.seatRig;
    // held/attention reason (short) when present.
    if (n.heldReason) compact.heldReason = n.heldReason;
    if (n.startedWithoutRequired?.length) compact.startedWithoutRequired = n.startedWithoutRequired;
    if (n.inputHolds) compact.inputHolds = n.inputHolds;
    if (keepDiagnostics && n.latestError) {
      compact.latestError = n.latestError;
    }
    return compact;
  });
}

function summarizeRigs(entries: PsEntry[]): {
  totalRigs: number;
  totalRunning: number;
  byLifecycle: Record<string, number>;
  byStatus: Record<string, number>;
} {
  const byLifecycle: Record<string, number> = {};
  const byStatus: Record<string, number> = {};
  let totalRunning = 0;
  for (const e of entries) {
    const ls = e.lifecycleState ?? "unknown";
    byLifecycle[ls] = (byLifecycle[ls] ?? 0) + 1;
    byStatus[e.status] = (byStatus[e.status] ?? 0) + 1;
    if (e.status === "running") totalRunning++;
  }
  return { totalRigs: entries.length, totalRunning, byLifecycle, byStatus };
}

/** A roll call of agent seats, read from facts the daemon already reports: no probe, no wait. Each bucket says what it
 *  counts, so a person can tell which conversations came back and which seats didn't start. The running counts above
 *  are unchanged. */
export const ROLL_CALL_EVIDENCE = {
  originalConversation: "a runtime hook reports the agent, and its original conversation is recorded as resumed for this occupant, "
    + "with no failed identity proof. An ambiguous or unavailable identity check doesn't outweigh the hook",
  agentRunningConversationUnproven: "a runtime hook reports the agent, but its original conversation isn't proven for this occupant: "
    + "no resume is recorded, or the identity proof for its process failed or couldn't be retained. "
    + "An ambiguous or unavailable identity check doesn't outweigh the hook",
  bareShell: "the pane holds a shell, not the agent: restore's harness-not-started marker, or the current identity check saw a shell",
  sessionMissing: "no running session, or tmux reports the session missing",
  unknown: "a running session with no current runtime hook report of an agent in it, or whose current identity check sees the "
    + "other runtime's agent in the seat's pane, which conflicts with any hook report",
} as const;
export type RollCallBucket = keyof typeof ROLL_CALL_EVIDENCE;

// The shells the daemon's identity check reads as "no agent" (seat-identity-reconciler.ts, SHELL_COMMANDS).
const IDENTITY_SHELLS = new Set(["bash", "zsh", "fish", "sh", "dash", "tcsh", "csh", "-bash", "-zsh", "-fish", "-sh", "-dash", "-tcsh", "-csh"]);

/** How the served identity verdict (the daemon serves only one that applies to the current session and pane) contradicts
 *  the seat: a shell where its agent should be, the other runtime's agent, or a failed proof of the seat's own agent's
 *  process (restore writes the same reason when the proved process isn't the joined one, or its session metadata conflicts
 *  or couldn't be retained). An ambiguous or unavailable check contradicts nothing: it's missing evidence. */
function identityContradiction(n: NodeEntry): "shell" | "otherRuntime" | "proofFailed" | null {
  const verdict = n.identityVerdict;
  const command = verdict?.evidence?.observedCommand?.trim().toLowerCase();
  if (verdict?.verdict !== "mismatch" || (verdict.reason !== "process_identity_mismatch" && verdict.reason !== "agent_exited_to_shell") || !command) return null;
  if (IDENTITY_SHELLS.has(command)) return "shell";
  // The identity check's own order: the seat's runtime matches first, then the other runtime contradicts it.
  if (n.runtime === "claude-code" && !command.includes("claude") && command.includes("codex")) return "otherRuntime";
  if (n.runtime === "codex" && !command.includes("codex") && command.includes("claude")) return "otherRuntime";
  return "proofFailed";
}

export function rollCallBucket(n: NodeEntry): RollCallBucket {
  // The daemon serves an applicable session_missing check as a detached session.
  if (n.sessionStatus !== "running") return "sessionMissing";
  if (n.startupStatus === "attention_required" && n.latestErrorStage === "harness_not_started") return "bareShell";
  const contradiction = identityContradiction(n);
  // A positive shell outranks a hook report, which may predate the agent's exit.
  if (contradiction === "shell") return "bareShell";
  // The other runtime's agent in the pane conflicts with any hook report, and conflicting evidence reads unknown.
  if (contradiction === "otherRuntime") return "unknown";
  const a = n.agentActivity;
  if (!a || a.evidenceSource !== "runtime_hook" || a.state === "unknown" || a.stale || a.fallback) return "unknown";
  // A recorded resume whose process proof failed doesn't prove the conversation.
  return n.continuityOutcome === "resumed" && contradiction !== "proofFailed" ? "originalConversation" : "agentRunningConversationUnproven";
}

export function rollCall(entries: NodeEntry[]): { agentSeats: number } & Record<RollCallBucket, { count: number; seats: string[]; evidence: string }> {
  const buckets = Object.fromEntries((Object.keys(ROLL_CALL_EVIDENCE) as RollCallBucket[])
    .map((bucket) => [bucket, { count: 0, seats: [] as string[], evidence: ROLL_CALL_EVIDENCE[bucket] }])) as Record<RollCallBucket, { count: number; seats: string[]; evidence: string }>;
  const agents = entries.filter((n) => n.nodeKind === "agent");
  for (const n of agents) {
    const bucket = buckets[rollCallBucket(n)];
    bucket.count += 1;
    bucket.seats.push(n.canonicalSessionName ?? n.logicalId);
  }
  return { agentSeats: agents.length, ...buckets };
}

function summarizeNodes(entries: NodeEntry[]): {
  totalNodes: number;
  byLifecycle: Record<string, number>;
  bySessionStatus: Record<string, number>;
  rollCall: ReturnType<typeof rollCall>;
} {
  const byLifecycle: Record<string, number> = {};
  const bySessionStatus: Record<string, number> = {};
  for (const n of entries) {
    const ls = n.lifecycleState ?? "unknown";
    byLifecycle[ls] = (byLifecycle[ls] ?? 0) + 1;
    const ss = n.sessionStatus ?? "unknown";
    bySessionStatus[ss] = (bySessionStatus[ss] ?? 0) + 1;
  }
  return { totalNodes: entries.length, byLifecycle, bySessionStatus, rollCall: rollCall(entries) };
}

// Compact rig-level lifecycle codes for the rig table header (3-char fixed width).
function abbrevRigLifecycle(state: PsEntry["lifecycleState"] | undefined): string {
  if (!state) return "—";
  if (state === "running") return "run";
  if (state === "recoverable") return "rec";
  if (state === "stopped") return "stp";
  if (state === "degraded") return "deg";
  if (state === "attention_required") return "att";
  if (state === "not_answering") return "not answering";
  return "—";
}

/** A seat the daemon put to sleep (the idle reaper, or an on_demand seat after its work) reads asleep, not detached or
 *  recoverable: new work wakes it into the same conversation. Anything else keeps its lifecycle code; unknown stays unknown. */
function nodeLifecycleCell(n: NodeEntry): string {
  if (n.standbyStopped && n.sessionStatus !== "running") return "asleep";
  return abbrevNodeLifecycle(n.lifecycleState);
}

// Compact per-node lifecycle codes for the nodes table.
function abbrevNodeLifecycle(state: NodeEntry["lifecycleState"] | undefined): string {
  if (!state) return "—";
  if (state === "running") return "run";
  if (state === "recoverable") return "rec";
  if (state === "detached") return "det";
  if (state === "attention_required") return "att";
  // A seat attached from an outside program (rig attach): OpenRig can't see whether it runs.
  if (state === "unknown") return "unk";
  if (state === "not_answering") return NOT_ANSWERING_CELL;
  return "—";
}

/**
 * `rig ps` — the consolidated fleet map + explicit disclosure ladder.
 *
 * OPR.0.4.4.21: the default is ALL active rigs, one compact O(rigs) row each
 * (the current-rig-only default is retired). The token-safety invariant: no
 * invocation returns per-node detail across all rigs unless explicitly
 * flagged (--nodes -A), and even then rows are projected unless --full.
 * Default `rig ps --json` keeps the bare-array shape for back-compat; the
 * truncation/envelope shape only applies when at least one of
 * `--limit`/`--summary`/`--fields`/`--filter` is specified.
 */
export function psCommand(depsOverride?: PsDeps): Command {
  const cmd = new Command("ps")
    .description("List rigs and their status")
    .addHelpText("after", `
Default (OPR.0.4.4.21): ALL active rigs, ONE compact row each — O(rigs), never
a fleet node fan-out — plus the host rollup line ("N rigs · M seats · K need
attention"), the archived/stopped count line, and the drill-ladder footer.
STATED contract: default --json is a bare array of ALL non-archived rigs
INCLUDING stopped ones (existing keys preserved; additive attentionCount);
only the HUMAN table folds stopped rigs into the count line.

The disclosure ladder (each heavier view is an explicit step):
  rig ps                      the consolidated map (this default)
  rig ps --rig <name>         one rig's detail
  rig ps --nodes              per-node, CURRENT rig (session default, local only)
  rig ps --nodes --rig <name> per-node, named rig
  rig ps --nodes -A           fleet nodes, projected rows
  rig ps --nodes -A --full    complete per-node records (the only full fan-out)

-A/--all-rigs has exactly ONE meaning: the --nodes fleet widener. Bare -A
errors (all-rigs IS the default; archived history stays behind
--include-archived). The session-rig default never crosses host boundaries:
remote --nodes requires an explicit --rig or -A.

Compact defaults: 'rig ps --nodes' shows a compact summary per node
(rig, session, lifecycle, activity state, reason when attention, queue counts,
resume type + present indicator). Resume token values and resumeCommand are
excluded from compact output (security); use --full to see them.

Use '--full' (or '--verbose') for the uncompacted per-node payload (contextUsage
scalars, resume commands/tokens, agent references). Note (OPR.0.4.0.26): the
node-list payload carries recoveryGuidance: null and contextUsage.currentUsage:
null even with --full; fetch the full recovery guidance + currentUsage from the
single-node detail (/api/rigs/:rigId/nodes/:logicalId) or 'rig whoami'.

Examples:
  rig ps                                          All active rigs, one row each + rollup
  rig ps --rig <name>                             One rig's detail
  rig ps --full                                   All rigs, no table truncation
  rig ps --json                                   All non-archived rigs, bare JSON array
  rig ps --json --limit 20                        Bounded JSON envelope
  rig ps --json --summary                         Aggregate-only JSON
  rig ps --json --fields rigName,status,lifecycleState
                                                  Project JSON to named fields
  rig ps --filter lifecycleState=attention_required
                                                  Show only rigs needing attention
  rig ps --filter status=running                  Show only running rigs
  rig ps --filter name-prefix=demo                Filter by rig-name prefix
  rig ps --nodes                                  Current rig per-node compact summary
  rig ps --nodes -A                               All rigs per-node compact summary
  rig ps --nodes --json                           Current rig per-node compact JSON
  rig ps --nodes --json --full                    Complete per-node LIST payload (guidance/currentUsage relocated to node detail)
  rig ps --nodes --json --rig openrig-build       Compact nodes for a specific rig
  rig ps --nodes --json --session dev1-impl@myrig Filter to a single session (within current rig; use -A for cross-rig)
  rig ps --nodes --json --limit 50                Bounded per-node JSON envelope
  rig ps --nodes --active                         Only nodes with agentActivity.state=running
  rig ps --nodes --running                        Same as --active
  rig ps --nodes --filter agentActivity.state=running
                                                  Same as --active (the explicit form)
  rig ps --host vm-1 --nodes --rig <name> --json  Remote host per-node (explicit target required)
  rig ps --all-hosts                              Per-host O(rigs) rollups (AggregatedPayload JSON)
  rig ps --include-archived                       Include archived rigs (marked with *); hidden by default

--rig <name> scopes to one rig. -A/--all-rigs is ONLY the --nodes fleet widener.
--session <name> filters within the effective rig scope; use --nodes -A if the
target session is in a different rig.
Multi-host fan-out (--all-hosts/--hosts) is rollup-only by default; the full
explicit ladder (--all-hosts --nodes -A, --full for complete records) fans out
per-node with hostId-stamped projected rows.

--active/--running narrow to agentActivity.state=running. NODE-TIER ONLY: requires --nodes
(rig-summary rows carry no per-node activity). Cannot combine with --filter.
A seat held at its usage limit reads unknown (usage_limit), never running, so --active leaves it
out. The rig-level activeCount counts seats producing terminal output; activeAtUsageLimitCount says
how many of those are held at their limit (the ACTIVE column shows "(N at limit)").

--filter accepts: status, lifecycleState, name-prefix, name, agentActivity.state,
contextUsage.percent, contextUsage.state (with --nodes). Other keys are rejected.

--fields accepts (rig-level): rigId, name, rigName, nodeCount, runningCount,
activeCount, usageLimitCount, activeAtUsageLimitCount, hasWorkCount, attentionCount, status, lifecycleState, uptime,
latestSnapshot.
--fields accepts (node-level, with --nodes): rigId, rigName, logicalId, podId,
podNamespace, hostSelfId, canonicalSessionName, nodeKind, runtime,
configuredAccount, communityHarness, launchWrapper, model, modelObservation,
turnResults, remoteControl, sessionStatus, intentionallyStopped, standbyStopped,
onDemand, wakeState, wakeReason, wakeStartedAt, lastWokeAt, keepAlive,
keepAliveIncident, startupStatus, restoreOutcome, oriented, lifecycleState,
tmuxAttachCommand, resumeCommand, resumeCommandLabel, latestError,
terminalActive, hasAssignedWork, assignedWorkCount, pendingWorkCount,
inProgressWorkCount, blockedWorkCount, agentActivity, activityState,
needsAttention, arbitratedNeedsInput, needsInputEvidence, contextUsage,
statusLineDecision, heldReason, startedWithoutRequired, inputHolds,
storedSessionStatus, identityVerdict, agentSummary, label, seatRig.

--host runs on a remote host declared in ~/.openrig/hosts.yaml (no current-rig
default applied; the remote host's rigs are shown).

Exit codes:
  0  Success
  1  Local daemon not running (with --json, one coded error on stdout:
     {"ok":false,"error":{...}}), --rig names no rig (human output; --json keeps
     its empty result), invalid --filter / --limit / --fields, or a --host
     request that failed (with --json, its error on stdout), apart from the
     case under 2
  2  Failed to fetch the rig list from the daemon (the local one, or --nodes
     through an HTTP --host), or the --resources measurements
  3  A partial result; the rest still prints.
     --nodes: a rig's seats couldn't be read, here or through --host. A warning
     on stderr names it, and with --json the output is the envelope, whose
     skippedRigs lists it.
     --all-hosts / --hosts: a host failed. With --json, its entry in the hosts
     list says why; otherwise it prints [host=<id>] FAILED (<step>): <error>`);
  const getDepsF = (): PsDeps => depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };

  cmd
    .option("--json", "JSON output for agents")
    .option("--no-cleanup", "Preserve stale daemon state files during observation")
    .option("--resources", "Show this host’s CPU, memory and storage, its load, transcript capture cost and seat poll cadence (also supports --host)")
    .option("--nodes", "Show per-node detail (current rig; -A for all rigs)")
    .option("--full", "Show all rig rows without cell truncation, or all node-list fields with --nodes (recoveryGuidance/currentUsage live on node detail)")
    .option("--verbose", "Alias for --full")
    .option("--limit <n>", "Limit number of entries (rigs or nodes)")
    .option("--fields <list>", "Comma-separated field list to project (JSON only)")
    .option("--summary", "Emit aggregate-only output (counts by status/lifecycle). With --nodes, also a roll call of agent seats: original conversation back, agent running with its conversation unproven, bare shell, session missing, unknown, each with what it counts")
    .option("--filter <key=value>", "Filter entries; supported keys: status, lifecycleState, name-prefix, name, agentActivity.state, contextUsage.percent, contextUsage.state")
    .option("--active", "Shortcut for --filter agentActivity.state=running (PL-019)")
    .option("--running", "Alias for --active")
    .option("-A, --all-rigs", "Show all rigs (default is current rig only)")
    .option("--rig <name>", "Show only nodes belonging to the named rig")
    .option("--session <name>", "Show only the node matching this canonical session name")
    .option("--include-archived", "Include archived rigs (default hides them); parity with 'rig stream list --include-archived'")
    .option("--host <id>", "Run on a remote host declared in ~/.openrig/hosts.yaml")
    .option("--all-hosts", "Fan out to all registered HTTP hosts (observation-only)")
    .option("--hosts <ids>", "Fan out to specific hosts (comma-separated)")
    .action(async (opts: PsCliOptions) => {
      // OPR.0.4.6.MH1 FR-2: selected-host routing — explicit --host wins;
      // else the persisted selection feeds the SHIPPED --host path; no
      // selection = today exactly. Fan-out
      // flags are their OWN explicit scope — never mixed with selection.
      if (!opts.allHosts && !opts.hosts) opts.host = resolveEffectiveHost(opts.host);
      if (opts.verbose) opts.full = true;
      if (opts.running) opts.active = true;
      const isRemote = !!(opts.host || opts.allHosts || opts.hosts);
      // OPR.0.4.4.21 FR-1: the rig tier is consolidated ALL-ACTIVE-RIGS by
      // default (the current-rig-only default is RETIRED — it hid running
      // rigs from the operator's field of view). The session-rig default
      // now applies ONLY to the node tier (FR-2's scoped --nodes), and
      // ONLY locally (the ladder validator enforces explicit-or-error on
      // every remote path).
      const sessionName = readOpenRigEnv("OPENRIG_SESSION_NAME", "RIGGED_SESSION_NAME");
      const callerRig = sessionName ? extractRigName(sessionName) : undefined;
      if (opts.resources && (opts.nodes || opts.allRigs || opts.rig || opts.session || opts.allHosts || opts.hosts || opts.limit || opts.fields || opts.filter || opts.summary || opts.active || opts.includeArchived || opts.full || opts.verbose)) {
        console.error("rig ps --resources supports --json and one --host; rig/node filters and fan-out do not apply to host measurements.");
        process.exitCode = 1;
        return;
      }
      const ladderError = validatePsLadder(opts, callerRig);
      if (ladderError) {
        console.error(ladderError);
        process.exitCode = 1;
        return;
      }
      // OPR.0.5.0 scope-honesty: capture WHEN --nodes defaulted to the session rig, so the
      // (correct) current-rig-only scope is DECLARED in the output — silent completeness is
      // silent loss (a restoring agent must not read a scoped list as the whole host).
      let scopedToSessionRig = false;
      if (opts.nodes && !opts.allRigs && !opts.rig && !isRemote && callerRig) {
        opts.rig = callerRig;
        scopedToSessionRig = true;
      }
      const deps = getDepsF();

      // OPR.0.4.4.21 rev1-r2 fixback: the shared shaping controls
      // (--active/--filter/--limit/--fields/--summary) parse + validate
      // BEFORE any dispatch — local, single-host, or fan-out — so every
      // path honors the same composition contract and rejections stay
      // pre-HTTP on remote paths too.
      // Parse shared composition controls once up front so local, single-host,
      // and fan-out paths reject malformed --filter/--limit/--fields before
      // any HTTP call and apply the same shaping semantics.
      const controls = parsePsControls(opts);
      if ("error" in controls) {
        console.error(controls.error);
        process.exitCode = 1;
        return;
      }
      const { parsedFilter, limit, fields, useEnvelope, nodeOnlyFilterNotice } = controls;
      // Local and fan-out paths render the notice here. A single-host path
      // emits it in its transport-specific runner so SSH can let the remote
      // command report it without duplicating the local notice.
      if (nodeOnlyFilterNotice && !opts.host) console.error(nodeOnlyFilterNotice);

      if (opts.allHosts || opts.hosts) {
        // AggregatedPayload is the closed fan-out contract (items + hosts).
        // Do not add an ad-hoc summary member here; teach the per-host form.
        if (opts.summary) {
          console.error(
            "rig ps --all-hosts/--hosts --summary: summary does not compose with the merged fan-out payload.\n" +
            "Summarize one host: rig ps --host <id> --summary; or drop --summary for the merged AggregatedPayload.",
          );
          process.exitCode = 1;
          return;
        }
        await runFanOutPs(opts, deps, { parsedFilter, limit, fields });
        return;
      }

      if (opts.host) {
        await runCrossHostPs(opts.host, opts, deps);
        return;
      }

      const status = await getDaemonStatus(deps.lifecycleDeps, { cleanupStaleState: opts.cleanup });
      if (!daemonStatusGuard(status, { json: opts.json })) return;
      // #3315: a seat listed as running sits on a tmux server the daemon cannot reach. Said once, on stderr, so the
      // listing (and its JSON on stdout) is unchanged and the reader still learns the seats can't be reached.
      const terminalsLine = terminalsDegradedLine(status.terminals);
      if (terminalsLine) console.error(terminalsLine);

      const client = deps.clientFactory(getDaemonUrl(status));

      if (opts.resources) {
        await handleResources(client, opts.json);
        return;
      }
      if (opts.nodes) {
        // Run over SSH for `rig ps --nodes --host <id>` on another machine, it names that caller's id for this one, an SSH entry.
        const viaHost = readOpenRigEnv(VIA_HOST_ENV);
        await handleNodes(client, opts, parsedFilter, limit, fields, useEnvelope, undefined, scopedToSessionRig, status.backgroundWork,
          viaHost ? { id: viaHost, transport: "ssh" } : undefined);
        return;
      }

      // OPR.0.4.4.21 FR-1: the count line needs the archived count. #3636: the daemon sends it beside the default
      // (active-only) list as a header, so the archived rigs aren't folded just to be counted. A daemon without the
      // header gets the earlier single fetch, archived included; visibility is split client-side below either way
      // (JSON keeps today's default of excluding archived — parity).
      let res = await client.get<PsEntry[]>(opts.includeArchived ? "/api/ps?includeArchived=true" : "/api/ps");
      const countHeader = opts.includeArchived ? null : res.headers?.get("x-openrig-archived-count") ?? null;
      const headerCount = countHeader !== null && /^\d+$/.test(countHeader) ? Number(countHeader) : null;
      if (!opts.includeArchived && res.status < 400 && headerCount === null) res = await client.get<PsEntry[]>("/api/ps?includeArchived=true");

      if (res.status >= 400) {
        const reason = (res.data as unknown as { error?: unknown } | null)?.error;
        if (typeof reason === "string" && reason) console.error(reason);
        console.error(`Failed to fetch rig list from daemon (HTTP ${res.status}). Check daemon status with: rig status`);
        process.exitCode = 2;
        return;
      }

      const all = res.data;

      // OPR.0.4.4.21 — archived visibility parity: the daemon call above
      // always includes archived (for the count line); without
      // --include-archived they are dropped from BOTH renders here, exactly
      // as the daemon default used to do. archivedCount feeds the FR-1
      // count line only.
      const archivedCount = headerCount ?? all.filter((e) => e.isArchived === true).length;
      const visible = opts.includeArchived ? all : all.filter((e) => e.isArchived !== true);

      const rigScoped = opts.rig
        ? visible.filter((e) => (e.rigName ?? e.name) === opts.rig)
        : visible;

      // A --rig that names no rig is a lookup that missed, not an empty fleet: say so (as rig chatroom,
      // env and parked do) instead of "No rigs" or a zero summary. --json keeps its empty result.
      if (!opts.json && opts.rig && rigScoped.length === 0) {
        const named = (entries: unknown) => Array.isArray(entries) && entries.some((e: PsEntry) => (e.rigName ?? e.name) === opts.rig);
        // From the header path the list holds no archived rig: look at the archived ones on this miss only.
        let archivedRig = named(all);
        if (!archivedRig && headerCount !== null && headerCount > 0) {
          const archived = await client.get<PsEntry[]>("/api/ps?archived=only");
          // A failed lookup hasn't shown the rig is missing: report it as the first rig-list read does.
          if (archived.status >= 400) {
            console.error(`Failed to fetch rig list from daemon (HTTP ${archived.status}). Check daemon status with: rig status`);
            process.exitCode = 2;
            return;
          }
          archivedRig = named(archived.data);
        }
        if (archivedRig) {
          console.error(`Rig '${opts.rig}' is archived. Show it with: rig ps --rig ${opts.rig} --include-archived`);
        } else {
          console.error(`Rig '${opts.rig}' not found. List rigs with: rig ps`);
        }
        process.exitCode = 1;
        return;
      }

      // Apply CLI-side filter (Amendment A: prefer CLI shaping).
      const filtered = parsedFilter ? applyRigFilter(rigScoped, parsedFilter) : rigScoped;

      // Summary mode short-circuits per-entry output.
      if (opts.summary) {
        const summary = summarizeRigs(filtered);
        if (opts.json) {
          console.log(JSON.stringify(summary));
        } else {
          console.log(`totalRigs: ${summary.totalRigs}`);
          console.log(`totalRunning: ${summary.totalRunning}`);
          console.log(`byStatus: ${JSON.stringify(summary.byStatus)}`);
          console.log(`byLifecycle: ${JSON.stringify(summary.byLifecycle)}`);
        }
        return;
      }

      // Apply --limit on top of filter (CLI side; daemon stays bare-array).
      const limited = limit !== null ? filtered.slice(0, limit) : filtered;
      const truncated = limit !== null && filtered.length > limit;

      // Field projection runs last so requested fields apply to the limited set.
      const projected = fields ? selectFields(limited as unknown as Array<Record<string, unknown>>, fields) : limited;

      if (opts.json) {
        if (useEnvelope) {
          // Envelope only on flag use; default JSON stays a bare array for compat.
          const envelope: Record<string, unknown> = {
            entries: projected,
            totalRigs: filtered.length,
            truncated,
          };
          if (truncated) envelope.hint = "rig ps --full --json";
          console.log(JSON.stringify(envelope));
        } else {
          console.log(JSON.stringify(projected));
        }
        return;
      }

      if (limited.length === 0) {
        // The daemon identity rides on every empty-fleet line: with more than
        // one daemon in a house (OPENRIG_URL, hosts.yaml), a targetless "No rigs"
        // invites reading another daemon's answer as this one's — an empty fleet
        // read from the wrong daemon reads as a dead fleet.
        const daemonLabel = ` · daemon ${client.baseUrl}`;
        if (parsedFilter) {
          console.log(`No rigs match --filter ${parsedFilter.key}=${parsedFilter.value}${daemonLabel}`);
        } else if (archivedCount > 0 && !opts.includeArchived) {
          // Proven-empty with the history pointer, never a bare "No rigs"
          // while archived history exists.
          console.log(`No active rigs · ${archivedCount} archived (rig ps --include-archived)${daemonLabel}`);
        } else {
          console.log(`No rigs${daemonLabel}`);
        }
        // A host can have connected assistants and no terminal rigs at all.
        await printConnectedAssistants(client, opts.rig);
        return;
      }

      // OPR.0.4.4.21 FR-1 (human table ONLY — JSON keeps ALL non-archived
      // entries including stopped; this scope split is a STATED contract
      // sentence in the help text): on the BARE default (no filter, no
      // --rig, no --include-archived) stopped rigs fold into the count
      // line — history is what the default drops, not field of view.
      const bareDefault = !parsedFilter && !opts.rig && !opts.includeArchived;
      const tableRows = bareDefault ? limited.filter(isActiveRig) : limited;
      const stoppedCount = bareDefault ? limited.length - tableRows.length : 0;

      // FR-1 display element 1: the host rollup line.
      const rollupSeats = tableRows.reduce((n, e) => n + e.nodeCount, 0);
      const rollupAttention = tableRows.reduce((n, e) => n + (e.attentionCount ?? 0), 0);
      console.log(`${tableRows.length} rig${tableRows.length === 1 ? "" : "s"} · ${rollupSeats} seat${rollupSeats === 1 ? "" : "s"} · ${rollupAttention} need${rollupAttention === 1 ? "s" : ""} attention · daemon ${client.baseUrl}`);

      // Human output: apply default truncation budget unless --full.
      const humanList = (opts.full || limit !== null) ? tableRows : tableRows.slice(0, HUMAN_RIG_BUDGET);
      const humanTruncated = !opts.full && limit === null && tableRows.length > HUMAN_RIG_BUDGET;

      const shownRigs = new Set(humanList.map(rig => rig.rigId));
      for (const item of status.backgroundWork ?? []) {
        if (!shownRigs.has(item.rigId)) continue;
        console.log(`Background work (${item.sessionName}, node ${item.nodeId}): unknown; a missing pane or session does not prove its processes have exited.`);
        for (const process of item.processes) {
          console.log(`  Observed descendant: pid ${process.pid}, command ${process.command}, started ${process.startedAt} (sampled ${item.observedAt}).`);
        }
      }

      const headers = ["RIG", "NODES", "RUNNING", "ACTIVE", "WORK", "ATTN", "STATUS", "LIFECYCLE", "UPTIME", "SNAPSHOT"];
      const rows = (humanList as PsEntry[]).map((e) => [
        e.isArchived ? `${e.rigName ?? e.name} *` : (e.rigName ?? e.name),
        String(e.nodeCount),
        String(e.runningCount),
        // #99: terminal output from a seat held at its usage limit isn't work: the cell says how many of them are.
        e.activeCount !== undefined ? `${e.activeCount}${e.activeAtUsageLimitCount ? ` (${e.activeAtUsageLimitCount} at limit)` : ""}` : "—",
        e.hasWorkCount !== undefined ? String(e.hasWorkCount) : "—",
        e.attentionCount !== undefined ? (e.attentionCount > 0 ? `▲${e.attentionCount}` : "0") : "—",
        e.status === "not_answering" ? "not answering" : e.status,
        abbrevRigLifecycle(e.lifecycleState),
        e.uptime ?? "—",
        e.latestSnapshot ?? "—",
      ]);
      const widths = [24, 7, 9, 8, 6, 6, 10, 11, 11];
      if (opts.full) {
        for (const row of rows) {
          for (let i = 0; i < widths.length; i++) {
            widths[i] = Math.max(widths[i]!, stringWidth(row[i]!));
          }
        }
      } else {
        for (let i = 0; i < widths.length; i++) widths[i] = widths[i]! - RIG_COLUMN_SEPARATOR.length;
      }
      // STATUS and LIFECYCLE are never cut: "not answering" is wider than their usual values. Nor is ACTIVE, whose
      // "(N at limit)" says that some of that output is from seats held at their usage limit (#99).
      for (const i of [headers.indexOf("STATUS"), headers.indexOf("LIFECYCLE"), headers.indexOf("ACTIVE")]) {
        for (const row of rows) widths[i] = Math.max(widths[i]!, stringWidth(row[i]!));
      }
      console.log(padRigRow(headers, widths));
      for (const row of rows) console.log(padRigRow(row, widths));
      const anyArchivedShown = humanList.some((e) => e.isArchived);
      const hiddenHistory = stoppedCount > 0 || (!opts.includeArchived && archivedCount > 0);
      if (anyArchivedShown || hiddenHistory || bareDefault || humanTruncated || truncated) console.log("");
      if (anyArchivedShown) {
        console.log("* = archived (hidden from the default view; shown via --include-archived). Reverse with: rig unarchive <rig>");
      }
      // FR-1 display element 2: history as ONE count line, never rows.
      if (hiddenHistory) {
        const parts: string[] = [];
        if (stoppedCount > 0) parts.push(`${stoppedCount} stopped (rig ps --filter status=stopped)`);
        if (!opts.includeArchived && archivedCount > 0) parts.push(`${archivedCount} archived (rig ps --include-archived)`);
        console.log(`not shown: ${parts.join(" · ")}`);
      }
      // FR-1 display element 3: the affordance footer — the drill ladder.
      if (bareDefault) {
        console.log("drill: rig ps --rig <name> (one rig) · rig ps --nodes --rig <name> (its seats) · --full (everything)");
      }
      if (humanTruncated) {
        const remaining = filtered.length - HUMAN_RIG_BUDGET;
        console.log(`... and ${remaining} more rig${remaining === 1 ? "" : "s"} (truncated at ${HUMAN_RIG_BUDGET}).`);
        console.log("Run 'rig ps --full' to see all, or 'rig ps --filter lifecycleState=attention_required' to narrow.");
      } else if (truncated) {
        const remaining = filtered.length - (limit ?? 0);
        console.log(`... and ${remaining} more rig${remaining === 1 ? "" : "s"} (--limit ${limit}).`);
      }
      await printConnectedAssistants(client, opts.rig);
    });

  return cmd;
}

/** Connected assistants (roster members outside any terminal) and whether each is checking its queue. They're on the
 *  team but aren't nodes, so the human view lists them in their own short section, every one it's given; `--json` output
 *  is unchanged (read `/api/queue/hosted-members` for them). The local rig and node views print it, empty or not, and so
 *  does an HTTP host's node view; an SSH host runs its own `rig ps`. An HTTP host's rig view and the multi-host fan-out
 *  leave it out. Nothing when there are none. A list that can't be read isn't an empty one, so it gets one line saying
 *  check-in is unavailable, and the view's exit status stays as it was. */
async function printConnectedAssistants(client: DaemonClient, rig?: string, requestOptions?: Parameters<DaemonClient["get"]>[1]): Promise<void> {
  let members: Array<Record<string, unknown>>;
  let unavailable: string | null = null;
  try {
    const res = await client.get<{ members?: unknown }>("/api/queue/hosted-members", requestOptions);
    if (res.status === 404) unavailable = "this daemon doesn't serve it";
    else if (classifyHttpFailedStep(res.status) !== "none") unavailable = `the read failed: HTTP ${res.status}`;
    else if (!Array.isArray(res.data?.members)) unavailable = "the daemon's answer couldn't be read";
    members = unavailable ? [] : (res.data.members as unknown[]).filter((m): m is Record<string, unknown> => !!m && typeof m === "object" && typeof (m as Record<string, unknown>).seat === "string");
  } catch (err) {
    unavailable = `the read failed: ${(err as Error).message}`;
    members = [];
  }
  if (unavailable) {
    console.log("");
    console.log(`Connected assistants: check-in unavailable (${unavailable})`);
    return;
  }
  if (rig) members = members.filter((m) => (m.seat as string).endsWith(`@${rig}`));
  if (members.length === 0) return;
  console.log("");
  console.log("Connected assistants (outside the terminal; each checks its own queue):");
  for (const m of members) console.log(`  ${m.seat as string}  ${formatCheckIn(m)}`);
}

async function handleNodes(
  client: DaemonClient,
  opts: PsCliOptions,
  parsedFilter: ParsedFilter | null,
  limit: number | null,
  fields: string[] | null,
  useEnvelope: boolean,
  requestOptions?: Parameters<DaemonClient["get"]>[1],
  scopedToSessionRig?: boolean,
  backgroundWork?: DaemonStatus["backgroundWork"],
  /** The registered host these nodes come from, when it isn't this machine's daemon; run over SSH for `rig ps --nodes --host
   *  <id>` on another machine, that caller's id for this one (VIA_HOST_ENV), an SSH entry. */
  remoteHost?: NodesHost,
): Promise<void> {
  const rigRes = await client.get<PsEntry[]>(psApiPath(opts), requestOptions);
  if (classifyHttpFailedStep(rigRes.status) !== "none") {
    const reason = (rigRes.data as unknown as { error?: unknown } | null)?.error;
    if (typeof reason === "string" && reason) console.error(reason);
    console.error(`Failed to fetch rig list from daemon (HTTP ${rigRes.status}). Check daemon status with: rig status`);
    process.exitCode = 2;
    return;
  }

  const effectiveRigs = opts.rig
    ? rigRes.data.filter((r) => (r.rigName ?? r.name) === opts.rig)
    : rigRes.data;

  // OPR.0.4.3 healthz-wedge: the daemon nodes route is CHEAP by default (no
  // per-node tmux capture) — `rig ps --nodes` gets snapshot-based activity. Pass
  // ?full=true only when the operator asks for --full, which opts into the
  // per-node pane-heuristic (freshest needs_input) at the fan-out's cost.
  // --json --fields without modelObservation never reads the model observation, so the daemon is told to skip it
  // (the largest part of a nodes read). Every other call asks for it, as before.
  const nodesParams = [
    ...(opts.full ? ["full=true"] : []),
    ...(opts.json && fields && !fields.includes("modelObservation") ? ["model=false"] : []),
  ];
  const nodesQuery = nodesParams.length > 0 ? `?${nodesParams.join("&")}` : "";
  const allNodes: NodeEntry[] = [];
  // A rig whose seats couldn't be read is a partial result, not an empty rig: it exits 3 (as a failed host does
  // for --all-hosts) and --json names it, so a script doesn't read the rest as the whole fleet.
  const skippedRigs: Array<{ rigId: string; rigName: string; error: string }> = [];
  for (const rig of effectiveRigs) {
    let nodesRes: DaemonResponse<NodeEntry[]>;
    try {
      nodesRes = await client.get<NodeEntry[]>(`/api/rigs/${encodeURIComponent(rig.rigId)}/nodes${nodesQuery}`, requestOptions);
    } catch (err) {
      // A read that throws (a timeout, a lost connection, an unreadable body) is skipped the same way, so the seats
      // already read are kept and the later rigs are still asked.
      const reason = (err instanceof Error ? err.message : String(err)).replace(/\.$/, "");
      console.error(`Warning: failed to fetch nodes for rig "${rig.rigName ?? rig.name}" (${reason}). List rigs with: rig ps`);
      skippedRigs.push({ rigId: rig.rigId, rigName: rig.rigName ?? rig.name, error: reason });
      continue;
    }
    if (classifyHttpFailedStep(nodesRes.status) !== "none") {
      console.error(`Warning: failed to fetch nodes for rig "${rig.rigName ?? rig.name}" (HTTP ${nodesRes.status}). List rigs with: rig ps`);
      skippedRigs.push({ rigId: rig.rigId, rigName: rig.rigName ?? rig.name, error: `HTTP ${nodesRes.status}` });
      continue;
    }
    const parentRigName = rig.rigName ?? rig.name;
    allNodes.push(...nodesRes.data.map((n) => ({
      ...n,
      rigId: n.rigId ?? rig.rigId,
      rigName: n.rigName ?? parentRigName,
    })));
  }
  if (skippedRigs.length > 0) process.exitCode = 3;

  // #5275: a kernel Claude seat whose sign-in failed while the kernel's sign-in is unconfirmed shows that failure and its fresh
  // launch, not a recorded startup error that says to continue it, in every view below (--json included).
  const { withKernelSignInRecovery } = await import("../seat-attention.js");
  const signIn = await withKernelSignInRecovery(client, allNodes, requestOptions, remoteHost?.id);
  // A remote seat's restart step, made right for this machine before any view below, --json included.
  let narrowed = withSeatRigHost(signIn.nodes, remoteHost);
  if (opts.rig) narrowed = narrowed.filter((n) => n.rigName === opts.rig);
  if (opts.session) narrowed = narrowed.filter((n) => n.canonicalSessionName === opts.session);

  // A --rig that names no rig is a lookup that missed, not a rig without seats (or a zero summary).
  // --json keeps its empty result.
  if (!opts.json && opts.rig && effectiveRigs.length === 0) {
    // The list above leaves archived rigs out unless asked; look once more so an archived rig's name gets
    // the same --include-archived pointer as the rig view.
    let archived = false;
    if (!opts.includeArchived) {
      const withArchived = await client.get<PsEntry[]>("/api/ps?includeArchived=true", requestOptions);
      // A failed lookup hasn't shown the rig is missing: report it as the first rig-list read does.
      if (classifyHttpFailedStep(withArchived.status) !== "none") {
        console.error(`Failed to fetch rig list from daemon (HTTP ${withArchived.status}). Check daemon status with: rig status`);
        process.exitCode = 2;
        return;
      }
      archived = Array.isArray(withArchived.data) && withArchived.data.some((r) => (r.rigName ?? r.name) === opts.rig);
    }
    console.error(archived
      ? `Rig '${opts.rig}' is archived. Show it with: rig ps --nodes --rig ${opts.rig} --include-archived`
      : `Rig '${opts.rig}' not found. List rigs with: rig ps`);
    process.exitCode = 1;
    return;
  }

  const filtered = parsedFilter ? applyNodeFilter(narrowed, parsedFilter) : narrowed;

  if (opts.summary) {
    const summary = summarizeNodes(filtered);
    if (opts.json) {
      console.log(JSON.stringify(skippedRigs.length > 0 ? { ...summary, skippedRigs } : summary));
    } else {
      console.log(`totalNodes: ${summary.totalNodes}`);
      console.log(`bySessionStatus: ${JSON.stringify(summary.bySessionStatus)}`);
      console.log(`byLifecycle: ${JSON.stringify(summary.byLifecycle)}`);
      console.log(`rollCall (${summary.rollCall.agentSeats} agent seats; what each line counts is in brackets):`);
      for (const bucket of Object.keys(ROLL_CALL_EVIDENCE) as RollCallBucket[]) {
        const { count, seats, evidence } = summary.rollCall[bucket];
        console.log(`  ${bucket}: ${count}${seats.length > 0 ? ` (${seats.join(", ")})` : ""} [${evidence}]`);
      }
    }
    return;
  }

  const limited = limit !== null ? filtered.slice(0, limit) : filtered;
  const limitTruncated = limit !== null && filtered.length > limit;
  const useCompact = !opts.full && !fields;
  const projected = fields
    ? selectFields(limited as unknown as Array<Record<string, unknown>>, fields)
    : useCompact
      ? compactNodeProjection(limited)
      : limited;

  // OPR.0.5.0 scope-honesty: when --nodes defaulted to the session rig AND other rigs exist on the
  // host, DECLARE the scope so a scoped list is never read as the whole host. Single-rig hosts and
  // explicit --rig/-A paths stay byte-stable (nothing hidden -> no scope envelope, no stderr hint).
  // The count MUST match the surface the hint cites: `rig ps`'s bare-default header renders the
  // ACTIVE-rig projection — stopped rigs fold into a count line, not the field of view (the FR-1
  // contract at ~L942). So rigsOnHost counts that SAME active set; counting every non-archived
  // entry (stopped included) would make "1 of N" disagree with what the operator sees when they
  // follow the hint (the derived-label-must-carry-liveness / width-clip-honesty class).
  const rigsOnHost = rigRes.data.filter(isActiveRig).length;
  const scope = scopedToSessionRig && rigsOnHost > 1
    ? { rig: opts.rig as string, rigsOnHost, hint: `1 of ${rigsOnHost} rigs shown; rig ps lists all; --rig NAME or -A for others` }
    : null;

  if (opts.json) {
    if (useEnvelope || scope || skippedRigs.length > 0) {
      const envelope: Record<string, unknown> = {
        entries: projected,
        totalNodes: filtered.length,
        truncated: limitTruncated,
      };
      if (limitTruncated) envelope.hint = "rig ps --nodes --full --json";
      if (scope) envelope.scope = scope;
      if (skippedRigs.length > 0) envelope.skippedRigs = skippedRigs;
      console.log(JSON.stringify(envelope));
    } else {
      console.log(JSON.stringify(projected));
    }
    return;
  }

  // The matching human-path line (stderr, so it never pollutes piped stdout).
  if (scope) {
    console.error(`1 of ${rigsOnHost} rigs shown (scoped to ${opts.rig}); rig ps lists all — use --rig NAME or -A for others`);
  }

  if (limited.length === 0) {
    if (parsedFilter) {
      console.log(`No nodes match --filter ${parsedFilter.key}=${parsedFilter.value}`);
    } else {
      console.log("No nodes");
    }
    // A rig with no terminal seats can still have connected assistants.
    await printConnectedAssistants(client, opts.rig, requestOptions);
    return;
  }

  const humanList = (opts.full || limit !== null) ? limited : limited.slice(0, HUMAN_NODE_BUDGET);
  const humanTruncated = !opts.full && limit === null && filtered.length > HUMAN_NODE_BUDGET;

  if (useCompact) {
    console.log(padCompactNodeRow("RIG", "SESSION", "LIFECYCLE", "ACTIVITY", "WORK", "REASON", "ATTN"));
    for (const n of humanList as NodeEntry[]) {
      // With the daemon's attention flag set, a live question shows its own reason rather than a recorded error. Without
      // that flag (an older daemon), the order stays as it was, so a startup failure isn't hidden by a hook. The question's
      // reason is shown whole, as the activity reason always was: it's what a person reads to know what to answer.
      const reason = missingSessionGuidance(n) ?? (terminalNotAnswering(n) ? "not answering" : n.needsAttention !== false || hasCurrentUsageLimit(n)
        ? (n.needsAttention === true && servesQuestion(n) ? questionReason(n) ?? "reason unavailable"
          // A kept resume that couldn't be proven reads as what it is, not as its raw launch error.
          : n.conversationUnverified ? "conversation unverified"
          : n.latestError ? truncate(n.latestError, 40) : n.startedWithoutRequired?.length ? truncate(startedWithoutLine(n.startedWithoutRequired), 40)
          // An agent proven exited into its shell: its attention is that (a launch that failed says its error above instead).
          : n.agentLiveness?.state === "exited" ? "agent exited"
          : n.agentActivity?.reason ?? "—")
        : livenessUnconfirmed(n) ? "liveness unconfirmed" : agentNotVerified(n) ? (n.agentLiveness?.state === "exited" ? "agent exited" : "agent not verified") : n.conversationUnverified ? "conversation unverified" : "—");
      console.log(padCompactNodeRow(
        n.rigName,
        n.canonicalSessionName ?? "—",
        nodeLifecycleCell(n),
        formatActivity(n),
        formatHasWork(n.hasAssignedWork, n.assignedWorkCount ?? n.pendingWorkCount),
        // #99: a held limit's reset beside whatever reason the row gives (a provider failure, a question), or alone.
        n.activityState?.usageLimit ? withUsageLimitReset(reason, n.activityState.usageLimit) : reason,
        n.needsAttention === undefined ? "?" : n.needsAttention ? "yes" : "no",
      ));
    }
  } else {
    const header = padNodeRow("RIG", "POD", "MEMBER", "SESSION", "RUNTIME", "MODEL(DECLARED)", "STATUS", "STARTUP", "ORIENTED", "LIFECYCLE", "TERMINAL", "WORK", "ACTIVITY", "CTX", "RESTORE", "ERROR", "ACCT");
    console.log(header);
    for (const n of humanList as NodeEntry[]) {
      const parts = n.logicalId.split(".");
      const pod = n.podNamespace ?? (parts.length > 1 ? parts[0]! : "—");
      const member = parts.length > 1 ? parts.slice(1).join(".") : n.logicalId;
      const rig = `${n.rigName}#${n.rigId}`;
      console.log(padNodeRow(
        rig,
        pod,
        member,
        n.canonicalSessionName ?? "—",
        n.runtime ?? "—",
        formatDeclaredModel(n.model),
        terminalNotAnswering(n) ? NOT_ANSWERING_CELL : n.sessionStatus ?? "—",
        n.startupStatus ?? "—",
        n.oriented ?? "—",
        nodeLifecycleCell(n),
        formatTerminalActive(n.terminalActive),
        formatHasWork(n.hasAssignedWork, n.assignedWorkCount ?? n.pendingWorkCount),
        formatActivity(n),
        formatContextUsage(n.contextUsage),
        n.restoreOutcome,
        // #99: the diagnostic the column selects, with a held limit's reset after it (as the compact table does), or alone.
        fullNotesWithLimit(n, missingSessionGuidance(n) ?? (terminalNotAnswering(n) ? "not answering" : n.conversationUnverified ? "conversation unverified"
          : n.latestError ? truncate(n.latestError, 30) : n.heldReason ? `held: ${truncate(n.heldReason, 25)}`
          : n.startedWithoutRequired?.length ? truncate(startedWithoutLine(n.startedWithoutRequired), 30)
          : n.inputHolds ? truncate(n.inputHolds, 30)
          : n.activityState?.usageLimit && (n.agentActivity?.reason === "provider_auth_error" || n.agentActivity?.reason === "provider_billing_error") ? n.agentActivity.reason
          : livenessUnconfirmed(n) ? "liveness unconfirmed" : agentNotVerified(n) ? (n.agentLiveness?.state === "exited" ? "agent exited" : "agent not verified") : n.conversationUnverified ? "conversation unverified" : "—")),
        n.runtime === "claude-code" ? n.configuredAccount ?? "unknown" : "—",
      ));
    }
  }
  if (!useCompact && (humanList as NodeEntry[]).some((n) => n.runtime === "claude-code")) {
    console.log("ACCT is configured, not verified sign-in; full labels: --full --json.");
  }
  for (const line of modelLines(humanList as NodeEntry[])) console.log(line);
  for (const n of humanList as NodeEntry[]) {
    if (n.turnResults && (n.turnResults.state !== "no-sample" || ["pi", "omp", "omp-tui"].includes(n.runtime ?? ""))) {
      console.log(turnResultLine(n.canonicalSessionName ?? n.logicalId, n.turnResults));
    }
    if (n.statusLineDecision?.decision === "kept_custom") {
      const layer = n.statusLineDecision.layer ? ` (${n.statusLineDecision.layer})` : "";
      const usage = n.contextUsage;
      const sample = usage?.sampledAt
        ? usage.fresh ? `samples arriving (fresh as of ${usage.sampledAt})` : `latest sample stale as of ${usage.sampledAt}`
        : "no samples yet";
      console.log(`Status line (${n.canonicalSessionName ?? n.logicalId}): kept custom line${layer}; collector not added; ${sample}`);
    } else if (n.statusLineDecision?.decision === "collector_added") {
      console.log(`Status line (${n.canonicalSessionName ?? n.logicalId}): collector added`);
    } else if (n.statusLineDecision?.decision === "unknown") {
      console.log(`Status line (${n.canonicalSessionName ?? n.logicalId}): couldn't tell (${n.statusLineDecision.reason})`);
    }
    if (n.contextUsage?.source === "claude_statusline_json") {
      const budget = n.contextUsage.configuredBudget;
      const compaction = n.contextUsage.compactionUsedPercentage;
      // Claude's own figure replaces the budget estimate; a figure equal to full-window usage adds nothing.
      const beside = typeof compaction === "number" && compaction !== n.contextUsage.usedPercentage
        ? `${compaction}% compaction (Claude)`
        : budget ? `${budget.usedPercentage == null ? "?" : `${budget.usedPercentage}%`} budget` : null;
      if (beside) {
        const detail = budget ? `configured ${budget.tokens} tokens from ${budget.source}; ` : "";
        console.log(`Context (${n.canonicalSessionName ?? n.logicalId}): ${formatContextUsage(n.contextUsage)} / ${beside}; ${detail}sample ${n.contextUsage.sampledAt ?? "unknown"}`);
      }
    }
    if (n.contextUsage?.source === "runner_reported") {
      const label = n.contextUsage.reporter === "harness" ? "harness-reported" : "runner-reported";
      console.log(`Context (${n.canonicalSessionName ?? n.logicalId}): ${formatContextUsage(n.contextUsage)} (${label}); sample ${n.contextUsage.sampledAt ?? "unknown"}`);
    }
  }
  // Keep an actionable startup continuation outside the table's clipped cells.
  for (const n of humanList as NodeEntry[]) {
    if (n.startupStatus === "attention_required"
      && (n.latestError?.includes("rig seat continue ") || signIn.signedOut.has(n.canonicalSessionName ?? ""))) {
      console.log(`Startup details (${n.canonicalSessionName ?? n.logicalId}): ${n.latestError}`);
    }
  }
  for (const n of humanList as NodeEntry[]) {
    if (n.communityHarness) console.log(formatCommunityHarnessLine(n.canonicalSessionName ?? n.logicalId, n.communityHarness));
  }
  await printConnectedAssistants(client, opts.rig, requestOptions);
  for (const n of humanList as NodeEntry[]) {
    if (terminalNotAnswering(n)) console.log(notAnsweringLine(n.canonicalSessionName ?? n.logicalId, n));
    if (livenessUnconfirmed(n)) console.log(livenessLine(n.canonicalSessionName ?? n.logicalId, n));
    if (agentNotVerified(n)) console.log(agentLivenessLine(n.canonicalSessionName ?? n.logicalId, n, remoteHost?.id));
    if (n.conversationUnverified) console.log(conversationUnverifiedPsLine(n.canonicalSessionName ?? n.logicalId, n.conversationUnverified));
    if (!n.intentionallyStopped && n.identityVerdict?.verdict === "pane_missing"
      && ["session_missing", "pane_pid_gone", "pane_exited"].includes(n.identityVerdict.reason ?? "")) {
      const missing = n.identityVerdict.reason === "session_missing" ? "session" : "pane";
      const seat = n.canonicalSessionName ?? n.logicalId;
      console.log(`Background work (${seat}): unknown; a missing tmux ${missing} does not prove its processes have exited.`);
      const observation = n.nodeId ? backgroundWork?.find(item => item.nodeId === n.nodeId && item.rigId === n.rigId && item.sessionName === seat) : undefined;
      for (const process of observation?.processes ?? []) {
        console.log(`  Observed descendant: pid ${process.pid}, command ${process.command}, started ${process.startedAt} (sampled ${observation!.observedAt}).`);
      }
    }
  }
  for (const line of seatRigLines(humanList as NodeEntry[], remoteHost?.id)) console.log(line);
  if (humanTruncated) {
    const remaining = filtered.length - HUMAN_NODE_BUDGET;
    console.log(`... and ${remaining} more node${remaining === 1 ? "" : "s"} (truncated at ${HUMAN_NODE_BUDGET}).`);
    console.log("Run 'rig ps --nodes --full' to see all, or '--filter lifecycleState=attention_required' to narrow.");
  } else if (limitTruncated) {
    const remaining = filtered.length - (limit ?? 0);
    console.log(`... and ${remaining} more node${remaining === 1 ? "" : "s"} (--limit ${limit}).`);
  }
}

function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

const RIG_COLUMN_SEPARATOR = "  ";

function padRigRow(cells: string[], widths: number[]): string {
  return cells.map((cell, i) => i < widths.length ? fitCell(cell, widths[i]!) : cell).join(RIG_COLUMN_SEPARATOR);
}

// A cell filled to its width, or cut to it, still ends before the next column begins.
const NODE_COLUMN_SEPARATOR = " ";

export function padNodeRow(rig: string, pod: string, member: string, session: string, runtime: string, model: string, status: string, startup: string, oriented: string, lifecycle: string, terminal: string, work: string, activity: string, ctx: string, restore: string, error: string, account = "—"): string {
  return [
    fitCell(rig, 30),
    fitCell(pod, 10),
    fitCell(member, 14),
    fitCell(session, 34),
    fitCell(runtime, 12),
    fitCell(model, 17),
    fitCell(status, 10),
    fitCell(startup, 10),
    // OPR.0.4.3.06 — challenge-verified orientation, distinct from STARTUP.
    fitCell(oriented, 9),
    fitCell(lifecycle, 11),
    // Slice 15 — distinct TERMINAL + WORK columns.
    fitCell(terminal, 9),
    fitCell(work, 6),
    // Wide enough for a needs-input count, as in the compact table.
    fitCell(activity, 17),
    fitCell(ctx, 6),
    fitCell(restore, 10),
    fitCell(account, 12),
    error,
  ].join(NODE_COLUMN_SEPARATOR);
}

export function padCompactNodeRow(rig: string, session: string, lifecycle: string, activity: string, work: string, reason: string, attention = "?"): string {
  return [
    fitCell(rig, 22),
    fitCell(session, 38),
    fitCell(lifecycle, 11),
    fitCell(activity, 17),
    fitCell(work, 6),
    fitCell(attention, 4),
    reason,
  ].join(NODE_COLUMN_SEPARATOR);
}

// Slice 15 — render the terminal-active primitive honestly.
// `null` (no signal) is rendered distinctly from `false` (silent past
// threshold) so an operator can see whether the daemon hasn't observed
// the seat yet vs has observed and seen no output.
function formatTerminalActive(t: boolean | null | undefined): string {
  if (t === true) return "active";
  if (t === false) return "idle";
  return "—"; // null / undefined → no signal
}

// Slice 17 — render the total active assignment count. pendingWorkCount remains
// pending-only and is never substituted here because claimed/blocked work must
// stay visible after it leaves pending. pendingWorkCount is only a compatibility
// fallback for an older daemon that predates assignedWorkCount.
function formatHasWork(has: boolean | undefined, count: number | undefined): string {
  if (has === undefined) return "—";
  if (!has) return "no";
  if (typeof count === "number" && count > 1) return `${count}`;
  return "yes";
}

// PL-012: render context-usage as a 5-char cell — "<percent>%" when
// known + fresh, "<percent>%*" when known but stale, "??" when unknown.
// 4-char width keeps the table compact without truncating two-digit
// percentages (e.g., "98%*" or "5%").
function formatContextUsage(ctx: NodeEntry["contextUsage"]): string {
  if (!ctx || ctx.availability !== "known" || typeof ctx.usedPercentage !== "number") {
    return "??";
  }
  const stale = ctx.fresh === false ? "*" : "";
  return `${ctx.usedPercentage}%${stale}`;
}


async function runCrossHostPs(
  hostId: string,
  opts: PsCliOptions,
  deps: PsDeps,
): Promise<void> {
  const loader = deps.hostRegistryLoader ?? loadHostRegistry;
  const runner = deps.crossHostRun ?? runCrossHostCommand;

  const registry = loader();
  if (!registry.ok) {
    emitCrossHostError(hostId, "registry-load-failed", registry.error, opts.json);
    return;
  }
  const resolved = resolveHost(registry.registry, hostId);
  if (!resolved.ok) {
    emitCrossHostError(hostId, "unknown-host", resolved.error, opts.json);
    return;
  }
  const host = resolved.host;

  if (host.transport === "http") {
    await runHttpPs(host, opts, deps);
    return;
  }

  // SSH path — reconstruct argv
  const argv: string[] = ["rig", "ps"];
  if (opts.cleanup === false) argv.push("--no-cleanup");
  if (opts.resources) argv.push("--resources");
  if (opts.nodes) argv.push("--nodes");
  if (opts.full) argv.push("--full");
  // OPR.0.4.0.34: forward the breadth flag so `--host h -A` keeps all-rigs
  // breadth across the hop (the current-rig default is local-only and never
  // applied to a remote call, but an explicit -A must still reach the remote).
  // OPR.0.4.4.21 FR-3: -A is legal only alongside --nodes (the validator
  // already rejected the bare form before any dispatch; this guard keeps
  // the reconstructed remote argv obeying the same grammar).
  if (opts.allRigs && opts.nodes) argv.push("--all-rigs");
  if (opts.limit !== undefined) argv.push("--limit", opts.limit);
  if (opts.fields !== undefined) argv.push("--fields", opts.fields);
  if (opts.summary) argv.push("--summary");
  if (opts.filter !== undefined) argv.push("--filter", opts.filter);
  // OPR.0.4.0.34: opts.active is the normalized form (set by --active OR
  // --running). Forward it so the state filter survives the hop.
  if (opts.active) argv.push("--active");
  if (opts.rig !== undefined) argv.push("--rig", opts.rig);
  if (opts.session !== undefined) argv.push("--session", opts.session);
  if (opts.includeArchived) argv.push("--include-archived");
  if (opts.json) argv.push("--json");

  // The remote rig ps prints the listing there: it's told this caller's id for that host, an SSH entry, so a restart step it
  // gives (its lines and its JSON) ends in --host <id>, which runs it there from here.
  const result = await runner(host, argv, { viaHost: host.id });
  // A remote `rig ps --nodes` that exits 3 read only some rigs and printed them (with --json, skippedRigs names the
  // rest): forward that partial result and keep exit 3, as a local partial read does. Keyed on the exit code, since its
  // stderr warnings can look like an unreachable daemon. Every other failure keeps the cross-host error.
  const forward = result.ok ? result
    : opts.nodes && "remoteExitCode" in result && result.remoteExitCode === 3 ? result
    : null;

  if (opts.json) {
    if (forward) {
      if (forward.stdout) process.stdout.write(forward.stdout);
      if (forward.stderr) process.stderr.write(forward.stderr);
      if (!forward.ok) process.exitCode = 3;
      return;
    }
    emitCrossHostFailure(host.id, hostDisplayTarget(host), result, true);
    return;
  }

  console.log(`[via host=${host.id} (${hostDisplayTarget(host)})]`);
  if (forward) {
    if (forward.stdout) process.stdout.write(forward.stdout);
    if (forward.stderr) process.stderr.write(forward.stderr);
    if (!forward.ok) process.exitCode = 3;
    return;
  }
  emitCrossHostFailure(host.id, hostDisplayTarget(host), result, false);
}

async function runHttpPs(
  host: HttpHostEntry,
  opts: PsCliOptions,
  deps: PsDeps,
): Promise<void> {
  const bearerResult = hostRequestHeaders(host);
  if (!bearerResult.ok) {
    emitCrossHostError(host.id, bearerResult.failedStep, bearerResult.error, opts.json);
    process.exitCode = 1;
    return;
  }

  const controls = parsePsControls(opts);
  if ("error" in controls) {
    console.error(controls.error);
    process.exitCode = 1;
    return;
  }
  const { parsedFilter, limit, fields, useEnvelope, nodeOnlyFilterNotice } = controls;
  if (nodeOnlyFilterNotice) console.error(nodeOnlyFilterNotice);

  // A4: stamp the origin triple on this remote read (fail-open to 2-part when unavailable).
  const originSelfHostId = await resolveOriginSelfHostId(deps.lifecycleDeps);
  const client = remoteDaemonClient(deps.clientFactory, host.url, originSelfHostId);
  const headers = bearerResult.headers;
  const redirect = bearerResult.extra ? "manual" as const : undefined; // extra headers: never carried to another address

  try {
    if (opts.resources) {
      await handleResources(client, opts.json, headers, host.id, redirect);
      return;
    }
    if (opts.nodes) {
      await handleNodes(client, opts, parsedFilter, limit, fields, useEnvelope, { headers, redirect }, undefined, undefined, { id: host.id, transport: host.transport });
      return;
    }

    const res = await client.get<PsEntry[]>(psApiPath(opts), { headers, redirect });
    const failedStep = classifyHttpFailedStep(res.status);
    if (failedStep !== "none") {
      emitCrossHostError(host.id, failedStep, `HTTP ${res.status}`, opts.json);
      process.exitCode = 1;
      return;
    }

    const all = Array.isArray(res.data) ? res.data : [];
    const rigScoped = opts.rig
      ? all.filter((e) => (e.rigName ?? e.name) === opts.rig)
      : all;

    // The same not-found answer as the local rig view, for human output; --json keeps its empty result.
    if (!opts.json && opts.rig && rigScoped.length === 0) {
      let archived = false;
      if (!opts.includeArchived) {
        const withArchived = await client.get<PsEntry[]>("/api/ps?includeArchived=true", { headers, redirect });
        // A failed lookup hasn't shown the rig is missing: report it as the first remote read does.
        const lookupStep = classifyHttpFailedStep(withArchived.status);
        if (lookupStep !== "none") {
          emitCrossHostError(host.id, lookupStep, `HTTP ${withArchived.status}`, opts.json);
          process.exitCode = 1;
          return;
        }
        archived = Array.isArray(withArchived.data) && withArchived.data.some((r) => (r.rigName ?? r.name) === opts.rig);
      }
      console.error(archived
        ? `Rig '${opts.rig}' is archived on host ${host.id}. Show it with: rig ps --host ${host.id} --rig ${opts.rig} --include-archived`
        : `Rig '${opts.rig}' not found on host ${host.id}. List rigs with: rig ps --host ${host.id}`);
      process.exitCode = 1;
      return;
    }

    const filtered = parsedFilter ? applyRigFilter(rigScoped, parsedFilter) : rigScoped;

    if (opts.summary) {
      const summary = summarizeRigs(filtered);
      if (opts.json) {
        console.log(JSON.stringify(summary));
      } else {
        console.log(`[via host=${host.id} (${host.url})]`);
        console.log(JSON.stringify(summary, null, 2));
      }
      return;
    }

    const limited = limit !== null ? filtered.slice(0, limit) : filtered;
    const truncated = limit !== null && filtered.length > limit;
    const projected = fields ? selectFields(limited as unknown as Array<Record<string, unknown>>, fields) : limited;

    if (opts.json) {
      if (useEnvelope) {
        const envelope: Record<string, unknown> = { entries: projected, totalRigs: filtered.length, truncated };
        console.log(JSON.stringify(envelope));
      } else {
        console.log(JSON.stringify(projected));
      }
    } else {
      console.log(`[via host=${host.id} (${host.url})]`);
      console.log(JSON.stringify(projected, null, 2));
    }
  } catch (err) {
    const failedStep = classifyHttpError(err);
    emitCrossHostError(host.id, failedStep, (err as Error).message, opts.json);
    process.exitCode = 1;
  }
}

/** INTERNAL transport result of one fan-out leg (arch adjudication: the
 *  shared P4 contract is fanout-contract's AggregatedPayload/PerHostStatus;
 *  this shape survives only as the fan-out's internal carriage, adapted
 *  below before anything is emitted). */
interface FanOutHostResult {
  host: string;
  ok: boolean;
  failedStep: import("../cross-host-types.js").FailedStep | "unsupported-transport";
  data?: unknown;
  error?: string;
}

/** OPR.0.4.4.21 FR-5 — adapter to the intra-P4 shared contract
 *  (fanout-contract.ts, slice 15 first-lander at 0ecd329b; the closed
 *  status enum is THE contract, failedStep rides as additive detail). */
function toPerHostStatus(r: FanOutHostResult): PerHostStatus {
  const status: PerHostStatus["status"] =
    r.ok ? "ok"
    : r.failedStep === "unsupported-transport" ? "unsupported-transport"
    : r.failedStep === "permission-gate" ? "auth-failed"
    : "unreachable";
  const out: PerHostStatus = { hostId: r.host, status };
  if (r.error) out.error = r.error;
  if (!r.ok && r.failedStep !== "unsupported-transport") out.failedStep = r.failedStep;
  return out;
}

async function runFanOutPs(
  opts: PsCliOptions,
  deps: PsDeps,
  shaping: { parsedFilter: ParsedFilter | null; limit: number | null; fields: string[] | null },
): Promise<void> {
  const loader = deps.hostRegistryLoader ?? loadHostRegistry;
  const registry = loader();
  if (!registry.ok) {
    console.error(`Error: ${registry.error}`);
    process.exitCode = 1;
    return;
  }

  const allHosts = selectableHostEntries(registry.registry);
  let targetIds: string[];
  if (opts.hosts) {
    targetIds = opts.hosts.split(",").map((s) => s.trim()).filter(Boolean);
    const unknown = targetIds.filter((id) => !allHosts.some((h) => h.id === id));
    if (unknown.length > 0) {
      console.error(`Error: unknown host ids: ${unknown.join(", ")}`);
      process.exitCode = 1;
      return;
    }
  } else {
    // OPR.0.4.4.21 fixback (qa1 F1): target EVERY declared host — non-HTTP
    // hosts must appear in hosts[] as unsupported-transport (R15-2), never
    // be silently absent. The per-host leg classifies transport.
    targetIds = allHosts.map((h) => h.id);
  }

  // A4: resolve the origin triple ONCE (it is THIS host's id, identical for every fan-out leg), then
  // stamp it on each remote client — fail-open to 2-part when the local selfHostId is unavailable.
  const originSelfHostId = await resolveOriginSelfHostId(deps.lifecycleDeps);
  const results: FanOutHostResult[] = await Promise.all(
    targetIds.map(async (id): Promise<FanOutHostResult> => {
      const host = allHosts.find((h) => h.id === id);
      if (!host) return { host: id, ok: false, failedStep: "remote-daemon-unreachable", error: `unknown host ${id}` };
      if (host.transport !== "http" && host.transport !== "reverse") {
        // R15-2 (shared contract): an SSH-declared host is a STRUCTURED
        // unsupported-transport status — never prose-only, never silently
        // thinner output.
        return { host: id, ok: false, failedStep: "unsupported-transport", error: `host ${id} uses transport ${host.transport}; HTTP fan-out requires transport: http` };
      }
      let httpHost: HttpHostEntry;
      try {
        httpHost = host.transport === "reverse" ? reverseViaLocalDaemon(host) : host;
      } catch (err) {
        return { host: id, ok: false, failedStep: classifyHttpError(err), error: (err as Error).message };
      }
      const bearerResult = hostRequestHeaders(httpHost);
      if (!bearerResult.ok) {
        return { host: id, ok: false, failedStep: bearerResult.failedStep, error: bearerResult.error };
      }
      const client = remoteDaemonClient(deps.clientFactory, httpHost.url, originSelfHostId);
      const headers = bearerResult.headers;
      const redirect = bearerResult.extra ? "manual" as const : undefined; // extra headers: never carried to another address
      try {
        const psQuery = opts.includeArchived ? "?includeArchived=true" : "";
        const res = await client.get<unknown>(`/api/ps${psQuery}`, { headers, redirect });
        const failedStep = classifyHttpFailedStep(res.status);
        if (failedStep !== "none") {
          return { host: id, ok: false, failedStep, error: `HTTP ${res.status}` };
        }
        if (!opts.nodes) {
          return { host: id, ok: true, failedStep: "none", data: res.data };
        }
        // OPR.0.4.4.21 FR-5 — the full explicit ladder (--nodes -A, --full
        // for complete records): per-host node fan-out, projected unless
        // --full (the invariant's last rung; validated as -A-only upstream).
        const rigs = Array.isArray(res.data) ? (res.data as PsEntry[]) : [];
        const nodes: NodeEntry[] = [];
        const nodesQuery = opts.json && shaping.fields && !shaping.fields.includes("modelObservation") ? "?model=false" : "";
        for (const rig of rigs) {
          const nodesRes = await client.get<NodeEntry[]>(`/api/rigs/${encodeURIComponent(rig.rigId)}/nodes${nodesQuery}`, { headers, redirect });
          if (classifyHttpFailedStep(nodesRes.status) !== "none") {
            return { host: id, ok: false, failedStep: classifyHttpFailedStep(nodesRes.status), error: `HTTP ${nodesRes.status} fetching nodes for rig ${rig.rigName ?? rig.name}` };
          }
          const parentRigName = rig.rigName ?? rig.name;
          nodes.push(...nodesRes.data.map((n) => ({
            ...n,
            rigId: n.rigId ?? rig.rigId,
            rigName: n.rigName ?? parentRigName,
          })));
        }
        // #5275: a host's kernel seat whose sign-in failed reads as rig ps shows it on that host, from that host's kernel status, and
        // its recovery says to run it on that host. So does a stale or broken seat's restart step.
        const { withKernelSignInRecovery } = await import("../seat-attention.js");
        const signedIn = (await withKernelSignInRecovery(client, nodes, { headers, redirect }, id)).nodes;
        return { host: id, ok: true, failedStep: "none", data: withSeatRigHost(signedIn, { id, transport: httpHost.transport }) };
      } catch (err) {
        return { host: id, ok: false, failedStep: classifyHttpError(err), error: (err as Error).message };
      }
    }),
  );

  const hasFailure = results.some((r) => !r.ok);

  if (opts.json) {
    // OPR.0.4.4.21 FR-5 — the intra-P4 shared payload (ONE contract with
    // slice 15): items = each host's rows stamped with their origin hostId
    // (flat-mergeable; origin never positional), hosts = the per-host
    // structured status array. EVERY targeted host appears in hosts[] —
    // ok or not (no silent thinning).
    const rawItems: Array<Record<string, unknown>> = results.flatMap((r) =>
      r.ok && Array.isArray(r.data)
        ? (r.data as Array<Record<string, unknown>>).map((row) => ({ ...row, hostId: r.host }))
        : [],
    );
    const hostStatuses = results.map(toPerHostStatus);
    let narrowed = rawItems;
    if (opts.rig) narrowed = narrowed.filter((e) => (e.rigName ?? e.name) === opts.rig);
    if (opts.nodes && opts.session) narrowed = narrowed.filter((n) => n.canonicalSessionName === opts.session);

    const filtered = shaping.parsedFilter
      ? opts.nodes
        ? (applyNodeFilter(narrowed as unknown as NodeEntry[], shaping.parsedFilter) as unknown as Array<Record<string, unknown>>)
        : (applyRigFilter(narrowed as unknown as PsEntry[], shaping.parsedFilter) as unknown as Array<Record<string, unknown>>)
      : narrowed;

    let items: Array<Record<string, unknown>>;
    if (opts.summary) {
      items = [
        opts.nodes
          ? summarizeNodes(filtered as unknown as NodeEntry[])
          : summarizeRigs(filtered as unknown as PsEntry[]),
      ];
    } else {
      const limited = shaping.limit !== null ? filtered.slice(0, shaping.limit) : filtered;
      items = shaping.fields
        ? selectFanOutFields(limited, shaping.fields)
        : opts.nodes && !opts.full
          ? compactNodeProjection(limited as unknown as NodeEntry[]).map((row, i) => ({
              ...row,
              hostId: limited[i]?.hostId,
            }))
          : limited;
    }

    const payload: AggregatedPayload<Record<string, unknown>> = {
      items,
      hosts: hostStatuses,
    };
    console.log(JSON.stringify(payload));
  } else {
    for (const r of results) {
      if (r.ok) {
        console.log(`\n[host=${r.host}]`);
        console.log(JSON.stringify(r.data, null, 2));
      } else {
        console.log(`\n[host=${r.host}] FAILED (${r.failedStep}): ${r.error}`);
      }
    }
  }

  if (hasFailure) process.exitCode = 3;
}


interface HostResources {
  sampledAt: string; cpuCount: number; runningSeats: number;
  loadAverage: number[] | null; loadPerCpu: number[] | null;
  capture: {
    rotatingSeats: number; idleSeats: number; captures: number; failures: number;
    capturedBytes: number; captureDurationMs: number;
    activeIntervalMs: number | null; lines: number | null; maxIdleIntervalMs: number | null;
    settingsReloadError?: string | null;
  };
  /** From daemons that apply the poll settings live; older ones leave it out. */
  polls?: Record<"seatActivity" | "seatIdentity", { configuredMs: unknown; source: string | null; runningMs: number | null; unreadable?: string }>;
  // Absent from daemons that predate them. A null value comes with its reason in `unavailable`.
  cpu?: { busyPercent: number | null; from: string | null; to: string | null; unavailable: string | null };
  memory?: { totalBytes: number | null; freeBytes: number | null; note: string; unavailable: string | null };
  storage?: { holds: string[]; paths: (string | null)[]; totalBytes: number | null; availableBytes: number | null;
    unavailable: string | null; detail?: string }[];
}

const gib = (bytes: number | null) => bytes === null ? "unknown" : `${(bytes / 2 ** 30).toFixed(1)} GiB`;

function hostFigureLines(data: HostResources): string[] {
  if (!data.cpu && !data.memory && !data.storage) return ["CPU, memory and storage: not reported by this host's daemon (it predates them)"];
  const lines: string[] = [];
  const cpu = data.cpu;
  if (cpu) {
    const span = cpu.from && cpu.to ? `${cpu.from} to ${cpu.to}` : "";
    lines.push(cpu.busyPercent !== null
      ? `CPU utilization: ${cpu.busyPercent.toFixed(1)}% of all CPUs' time, ${span}`
      : `CPU utilization: unavailable (${cpu.unavailable}${cpu.unavailable === "first-sample-pending" ? "; ask again in a few seconds" : span ? `; last measured ${span}` : ""})`);
  }
  if (data.memory) lines.push(`Memory: ${gib(data.memory.freeBytes)} free of ${gib(data.memory.totalBytes)} (${data.memory.unavailable ? `${data.memory.unavailable}; ` : ""}${data.memory.note})`);
  for (const s of data.storage ?? []) {
    const what = s.holds.map((h) => h === "openrig-home" ? "OpenRig home" : h).join(" and ");
    lines.push(s.unavailable === null
      ? `Storage for ${what}: ${gib(s.availableBytes)} available of ${gib(s.totalBytes)} (${s.paths.filter(Boolean).join(", ")})`
      : `Storage for ${what}: unavailable (${s.unavailable}${s.detail ? `: ${s.detail}` : ""})`);
  }
  return lines;
}

async function handleResources(client: DaemonClient, json?: boolean, headers?: Record<string, string>, hostId?: string, redirect?: "manual"): Promise<void> {
  const response = await client.get<HostResources>("/api/ps/resources", headers ? { headers, ...(redirect ? { redirect } : {}) } : undefined);
  if (response.status >= 400) {
    if (hostId && response.status !== 404) {
      emitCrossHostError(hostId, classifyHttpFailedStep(response.status), `HTTP ${response.status}`, json);
      return;
    }
    console.error(`Host resource measurements unavailable (HTTP ${response.status}); this host may need a newer daemon.`);
    process.exitCode = 2;
    return;
  }
  const data = response.data;
  if (json) { console.log(JSON.stringify(data)); return; }
  console.log(`Host: ${hostId ? `${hostId} · ` : ""}${data.cpuCount} available CPUs · ${data.runningSeats} running seats`);
  console.log(data.loadAverage && data.loadPerCpu
    ? `Load (1/5/15m): ${data.loadAverage.map((n) => n.toFixed(2)).join(" / ")} · per CPU: ${data.loadPerCpu.map((n) => n.toFixed(2)).join(" / ")} (not CPU utilization)`
    : "Load average: unavailable on this platform");
  for (const line of hostFigureLines(data)) console.log(line);
  const capture = data.capture;
  console.log(`Transcript capture: ${capture.rotatingSeats} rotating · ${capture.idleSeats} backed off · ${capture.captures} attempts · ${capture.failures} failures`);
  console.log(`Capture cost for currently rotating seats: ${capture.capturedBytes} bytes · ${capture.captureDurationMs.toFixed(1)} ms elapsed across captures (not daemon CPU time)`);
  console.log(`Effective capture: ${capture.activeIntervalMs ?? "unavailable"} ms active · ${capture.maxIdleIntervalMs ?? "unavailable"} ms idle ceiling · ${capture.lines ?? "unavailable"} trailing lines`);
  if (capture.settingsReloadError) console.log(capture.settingsReloadError);
  if (data.polls) {
    const poll = (p: { configuredMs: unknown; source: string | null; runningMs: number | null; unreadable?: string }) =>
      `${p.runningMs === null ? "(not running)" : `${p.runningMs} ms`} (setting ${p.unreadable !== undefined ? "unreadable"
        : String(p.configuredMs ?? "unavailable")}${p.source ? ` from ${p.source}` : ""})`;
    console.log(`Seat polls: activity every ${poll(data.polls.seatActivity)} · identity every ${poll(data.polls.seatIdentity)}`);
    const unreadable = data.polls.seatActivity.unreadable ?? data.polls.seatIdentity.unreadable;
    if (unreadable !== undefined) console.log(`Poll settings unreadable (${unreadable}); the pollers keep the cadence they're running at until it can be read.`);
  }
}
