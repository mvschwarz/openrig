import { isStandbyStopReason } from "./seat-standby.js";
import { readPlatformEnv } from "./platform-env.js";
import { claudePostureFlag } from "../adapters/yolo-mode.js";
import { earlierHandoverSuccessorQuery } from "../db/migrations/200_sessions_earlier_handover_origin.js";
import { validateStatuslineThrottle } from "./claude-statusline-throttle.js";
import { communityHarnessOf, isCommunityHarnessRuntime } from "./built-in-runtimes.js";
import { communityLaunchWrapperCompatibility, isLaunchWrapperRuntime, sameLaunchWrapper, validateLaunchWrapper } from "./launch-wrapper.js";
import { resolveLaunchWrapperArgv } from "./seat-launch-environment.js";
import { loadCommunityHarnessPreset } from "./community-harness-presets.js";
import { readClaudePermissionRules, validateClaudePermissionRules } from "./claude-permission-rules.js";
import { claudeAutoModeAdvisories, readClaudeAutoMode, validateClaudeAutoMode } from "./claude-auto-mode.js";
import { readClaudeDeniedMcpServers, validateClaudeDeniedMcpServers } from "./claude-denied-mcp-servers.js";
import { clearCodexMemberPermissions, codexRigReach, codexRigReachWarning, readCodexMemberPermissions, validateCodexMemberPermissions, type CodexProfileObserver } from "./codex-member-permissions.js";
import { seatRigReachPaths } from "./seat-launch-environment.js";
import { parseTerminalPolicy, TerminalPolicyRefusal, TerminalPolicyStore, type TerminalAction } from "./terminal-policy.js";
import { verifyPaneEmptyShell, type NativeProcessLister } from "./native-process-lineage.js";
import type { CurrentModelReader } from "./model-divergence/current-model-reader.js";
import type Database from "better-sqlite3";
import { clearStartupTextOverride, editSavedStartupText, inspectSavedStartupText, type StartupTextLayer } from "./seat-startup-text.js";
import type { RigRepository } from "./rig-repository.js";
import { parseSeatEnvAssignment, validateSeatEnvName, type SeatEnv } from "./seat-env.js";
import { RUNTIME_HOME_VAR, seatAccountHome } from "./seat-runtime-home.js";
import { storedPoolAdvisories } from "./seat-pool-spec.js";
import type { SessionRegistry } from "./session-registry.js";
import type { EventBus } from "./event-bus.js";
import { probeShowsNoServer, problemText, sessionStopTargetUnconfirmed, type TmuxAdapter, type TmuxResult, type SessionProbe, type StopPhase, type SeatProcessLimitsNotice,
  type SeatProcessLimitsProblem, type SeatScopeStopReport } from "../adapters/tmux.js";
import { shellQuote } from "../adapters/shell-quote.js";
import { EFFORT_SHAPE, piThinkingValue } from "../adapters/pi-runner-protocol.js";
import type { NodeInventoryEntry, PersistedEvent } from "./types.js";
import { deriveCanonicalFromEntry, getNodeInventory } from "./node-inventory.js";
import { SeatStatusService } from "./seat-status-service.js";
import { deriveSessionName, parseSessionName } from "./session-name.js";
import type { NodeLauncher } from "./node-launcher.js";
import { getLatestStartupFailedEvent, isSeatSkillsBootstrapLine, type PendingStartupContext, type StartupOrchestrator } from "./startup-orchestrator.js";
import type { RuntimeAdapter, ResolvedStartupFile } from "./runtime-adapter.js";
import type { ProjectionEntry, ProjectionPlan } from "./projection-planner.js";
import type { StartupAction } from "./types.js";
import { resolveStartupProof } from "./startup-resolver.js";
import { reanchorBuiltinStartupFile, reanchorShippedProjectionEntry, withContextEntryFloor } from "./builtin-startup-files.js";
import type { OccupantInvalidator } from "./occupant-invalidator.js";
import { rebindAndVerifyPaneIdentity } from "./seat-attention-reconciler.js";
import { observeSolePane } from "./pane-binding-observation.js";
import { createHash, randomUUID } from "node:crypto";
import { CLAUDE_DEFAULT_MODE, isNewTeamAutoDefault, NativePermissionStore } from "./native-permission-store.js";
import { DeliveryGuardError, preferenceHoldsLifecycle, resolveGuardTarget } from "./seat-delivery-guard.js";
import { validateNativePermissionSelection, unresolvedClaudePermissionModes } from "./native-permission-selection.js";
import fs from "node:fs";
import path from "node:path";
import { PERMISSIONS_DENY, resolvePermissionOwner } from "./runner-permissions.js";
import type { LoadResult as HumanRegistryLoadResult } from "./gateway/human-registry.js";
import { resolveConcreteHint, type NodeBinding } from "./runtime-adapter.js";
import { ProjectionManifestStore } from "./projection-manifest-store.js";
import { planCwdPreparation } from "./seat-cwd-preparation.js";
import { resolvePermissionPolicyAttachment, validatePermissionPolicyRef } from "./permission-policy/policy-ref.js";
import type { ArbitratedSeatState } from "./activity-taxonomy.js";
import type { PaneCutoverTiming } from "./pane-cutover.js";
import { terminatePaneInPlace } from "./pane-cutover.js";
import {
  effortPrecedence, emittedEffortFromArgv, readLaunchedEffort, readNativeEffort, readSeatEffort, resolveSeatEffort, unknownLevelWarning,
  type EffortResolution, type NativeEffortObservation,
} from "./seat-effort.js";
import {
  claudeCommandSessionToken, codexProcessResumeToken, processArgv,
} from "./native-process-lineage.js";
import { defaultInPlaceRestartIo } from "./seat-restart-in-place.js";
import nodePath from "node:path";
import { readNodeStartupSnapshot } from "./restore-guidance.js";
import type { ClaudeManagedBlockFile } from "./managed-blocks.js";
import {
  CodexInPlaceRestart, type InPlaceCodexLauncher, type InPlaceRestartIo, type InPlaceRestartRefusal,
  type InPlaceRestartReport, type InPlaceRestartTarget, type InPlaceVerifyResult,
} from "./seat-restart-in-place.js";
import {
  ClaudeInPlaceRestart, type ClaudeRestartIo, type ClaudeRestartRefusal, type ClaudeRestartReport, type ClaudeRestartTarget,
  type ClaudeRestartVerifyResult, type ClaudeSiblingReads, type FleetIdleCheck, type InPlaceClaudeLauncher,
} from "./claude-restart-in-place.js";
import { CommunityHarnessRuntimeAdapter, seatAdapter } from "../adapters/community-harness-runtime-adapter.js";
import { seatRecordedCommunityHarness, sessionCommunityHarnessSelect } from "./session-registry.js";
import { seatLaunchAdditionsReport } from "./seat-launch-additions.js";
import { claudeSideloadEnabled } from "./claude-core-plugin-env.js";
import { seatSkillPaths } from "./seat-skill-storage.js";
import { neverStarted, recordStopBeforeStart } from "./seat-stop-before-start.js";
import { resolveSeatKind, seatProcessOwner } from "./seat-kinds.js";
import { recordedProcessEnded, recordedProcessStillRunning } from "./reconciler.js";
import { readProcessTable, readProcessTableCensusNow, type ProcessTableCensus, type ProcessTableRow } from "./process-table.js";
import { runtimeOfRow, seatNativeRecord, type SessionRecap } from "./native-session-history.js";
import { SnapshotCapture } from "./snapshot-capture.js";
import { SnapshotRepository } from "./snapshot-repository.js";
import { CheckpointStore } from "./checkpoint-store.js";
import { applySelectedHome, readRuntimeHomeState, recordRuntimeHome, revertSelectedHome, RECORDABLE_HOME_RUNTIMES, type RecordRuntimeHomeResult, type RuntimeHomeRecordRef,
  type RuntimeHomeState, type SelectedHomePlan } from "./seat-runtime-home-record.js";

/**
 * S5 (OPR.0.5.4.7) — the seat-lifecycle verb surface: set-model, single-seat stop,
 * dead-session clean. One coherent design (KI-5.3-9):
 *
 *   - ONE seat-resolution path shared by all three verbs (the SeatStatusService
 *     findMatches semantics: parseSessionName greedy first-@ rig; canonical-name or
 *     logical-id match; ambiguity returns the match list) — never a per-verb resolver.
 *   - Every mutation is transactional and persists its audit event in the SAME
 *     transaction (node.model_changed / session.stopped / session.cleaned).
 *   - Every refusal names what was actually checked; an indeterminate tmux probe is
 *     a refusal, never a guess (the S1 error bar applied at birth).
 */

const SEAT_LOOKUP_GUIDANCE = "List seats with: rig ps --nodes";

/**
 * The supported route for a session registered as adopted (origin=claimed): `rig unclaim` releases
 * it and leaves its process running, so ending that process and its tmux session ends only this seat. Closing only
 * a viewing window detaches from the tmux session and leaves it running.
 * `rig down` stops only a session carrying the seat's OpenRig marker, which OpenRig sets on the sessions
 * it starts and an adopted, bound or self-attached session lacks, so it isn't a route here and the
 * guidance says why. Only the guidance names the route; the refusal stands. A seat handed over before
 * 0.7.9 gets earlierHandoverRefusal instead. A seat joined with `rig attach` as an external CLI has no
 * tmux session that `rig down` stops.
 */
export function claimedSessionRoutes(rigName: string, sessionName: string, externalCli = false): string {
  const session = shellQuote(sessionName);
  const release = `To release it from OpenRig and leave its process running, run rig unclaim ${session}.`;
  if (externalCli) return `This seat was joined with rig attach as an external CLI, so rig down leaves it running. ${release} End the process in its own terminal.`;
  return `To end this session, run rig unclaim ${session} (it releases the session from OpenRig and leaves its process running), `
    + `then end that process and the underlying tmux session, including any remaining shell, so no session keeps the seat's name. `
    + `${VIEWER_LEAVES_IT} ${rigDownLeavesIt(rigName)}`;
}

/** Closing a viewer detaches; the tmux session, its shell and the seat's name stay. */
const VIEWER_LEAVES_IT = "Closing only its viewing window leaves the tmux session running.";

/** Why `rig down <rig>` isn't the route for an adopted session. */
function rigDownLeavesIt(rigName: string): string {
  return `rig down ${shellQuote(rigName)} leaves a session OpenRig didn't start running.`;
}

/** Terminal session statuses — rows the clean verb must NOT touch (they already
 *  record an ended tenancy; the vocabulary is shared with seat-handover-service
 *  and the watchdog's TERMINAL_SESSION_STATUSES). */
const TERMINAL_SESSION_STATUSES = new Set(["superseded", "detached", "exited"]);

export interface SeatLifecycleDeps {
  db: Database.Database;
  rigRepo: RigRepository;
  sessionRegistry: SessionRegistry;
  eventBus: EventBus;
  tmuxAdapter: TmuxAdapter;
  listProcesses?: NativeProcessLister;
  /** The OS process table, read before reopening a released seat's tmux server; injectable for tests. */
  readProcesses?: () => Promise<ProcessTableRow[]>;
  /** A census begun now, with the pids hidden from this user, read before reopening a detached seat's server; injectable for tests. */
  readProcessCensus?: () => Promise<ProcessTableCensus>;
  nodeLauncher?: NodeLauncher;
  startupOrchestrator?: StartupOrchestrator;
  /** Existing pane-only idle and composer reads; automatic continuation never types over a draft. */
  startupTransport?: Pick<import("./session-transport.js").SessionTransport, "waitUntilIdle" | "claudeComposerEmpty">;
  inspectStartupActions?: (rigId: string, nodeId: string) => Promise<import("./types.js").StartupAction[] | null>;
  /** Arms the seat's continuity notice (its `managed-compaction` or `apprentice-handover` jobs) for the occupant a fresh launch just
   *  started, reconciled by the seat's stable address. Resolves to a warning to report, or null. A failure never fails the launch. */
  armContinuity?: (rigId: string, nodeId: string) => Promise<string | null>;
  runtimeAdapters?: Record<string, RuntimeAdapter>;
  occupantInvalidator?: OccupantInvalidator;
  activityOracle?: { declareOccupantSwap(nodeId: string, generation: string): void; getSeatState?(nodeId: string): ArbitratedSeatState | null };
  /** Test seams for the in-place restart's OS reads and stop timing; production uses the defaults. */
  inPlaceRestartIo?: Partial<InPlaceRestartIo>;
  /** #3766: the Claude restart's process and file reads; injectable for tests. */
  claudeRestartIo?: Partial<ClaudeRestartIo>;
  inPlaceRestartTiming?: Partial<PaneCutoverTiming>;
  /** The hook bridge: a Claude in-place restart ends the seat's in-memory waiter arm before its stop (#3766). */
  hookBridge?: { retireArm(nodeId: string): void } | null;
  inPlaceRestartDaemonStartedAt?: Date;
  /** Where a session's native transcript is (the context-usage store); without it native effort is NOT VERIFIED. */
  transcripts?: { readSidecar(sessionName: string): { ok: true; data: { transcript_path?: string | null; session_id?: string | null } } | { ok: false }; readCodexTranscriptPathForSession(threadId: string, sessionName: string): string | null | Promise<string | null> };
  /** The identity-verified current Pi runner and its own session file; without it a Pi seat's launch and native effort are unknown. */
  piRecords?: Pick<CurrentModelReader, "currentPiRecord">;
  /** The registered people, read when a seat's permission answer owner is chosen; without it no owner can be chosen. */
  humanRegistry?: () => HumanRegistryLoadResult;
}

interface ResolvedSeat {
  entry: NodeInventoryEntry;
  nodeId: string;
}

/** Setting writes can address either a legacy seat name or one immutable node ID. */
export type SeatSettingTarget = { seatRef: string; nodeId?: never } | { nodeId: string; seatRef?: never };

/** Where a stop is when its caller's own check runs: before any signal, or after this stop has signalled the seat's pane. */
export type StopEffectPhase = "before_signal" | "signalled";

export interface SeatRefusal {
  ok: false;
  code:
    | "terminal_policy_refused"
    | "terminal_policy_unavailable"
    | "not_claude"
    | "seat_ref_required"
    | "seat_not_found"
    | "seat_ambiguous"
    | "seat_name_shared"
    | "missing_model"
    | "missing_cwd"
    | "invalid_cwd"
    | "invalid_expectation"
    | "cwd_baseline_changed"
    | "cwd_check_failed"
    | "cwd_persistence_failed"
    | "cwd_configuration_changed"
    | "cwd_destination_conflict"
    | "invalid_launch_wrapper"
    | "launch_wrapper_unsupported_runtime"
    | "launch_wrapper_configuration_changed"
    | "launch_wrapper_persistence_failed"
    | "missing_reason"
    | "permission_selection_refused"
    | "no_session"
    | "claimed_session"
    | "session_not_live"
    | "session_live"
    | "tmux_probe_failed"
    | "nothing_to_clean"
    | "fresh_required"
    | "unmanaged_session_collision"
    | "startup_context_missing"
    | "startup_context_malformed"
    | "startup_context_runtime_mismatch"
    | "startup_file_missing"
    | "runtime_adapter_missing"
    | "launch_unavailable"
    | "launch_failed"
    | "startup_failed"
    | "attention_required"
    | "runtime_identity_unverified"
    | "not_codex"
    | "not_claude"
    | "typing_guard_enabled"
    | "missing_effort"
    | "invalid_effort"
    | "effort_unsupported_runtime"
    | "effort_unavailable"
    | "invalid_policy"
    | "invalid_stop_precondition"
    | "guard_unavailable"
    | "guard_target_changed"
    | "selection_changed"
    | "pane_option_unrestored"
    | "stop_uncertain"
    | "scope_stop_failed"
    | "missing_permissions_to"
    | "invalid_statusline_throttle"
    | "statusline_throttle_unsupported_runtime"
    | "statusline_throttle_unavailable"
    | "missing_env"
    | "invalid_env"
    | "env_unavailable"
    | "env_expectation_conflict"
    /** #3253: an explicit fresh launch whose process limit can't be applied, refused before anything is stopped. */
    | ProcessLimitsCode
    /** The machine's own hold (host-hold.ts): a fresh launch refused before anything is stopped; retryable. */
    | "host_hold"
    | "runtime_home_unsupported"
    | "permissions_to_not_a_person"
    | "permissions_to_unavailable";
  message: string;
  guidance?: string;
  /** #5036: keys whose current stored value failed a compare-and-set expectation; names only, never values. */
  conflictingKeys?: string[];
  matches?: Array<{ rig_name: string; logical_id: string; current_occupant: string | null }>;
  /** #3253: with a `process_limits_*` code, whether a retry may succeed, and the limit's problem. `host_hold` is always retryable. */
  retryable?: boolean;
  processLimits?: SeatProcessLimitsProblem;
}

/** #3766 fleet: what a fleet run adds to one Claude seat's restart. A single-seat restart passes neither. */
export interface FleetRestartOptions {
  /** The run's handle, recorded on the seat's restart events so a later per-seat result can't pass for this run's. */
  fleetRun?: string;
  /** Under the lease, after the plan comparison and before any effect: the run's cancel, and with --wait-for-idle one
   *  pane-only readiness reading. */
  idleCheck?: () => Promise<FleetIdleCheck>;
  /** A fleet plan only: its reads of the other Claude seats, shared by its seats' plans (each sibling read once per plan). */
  siblingReads?: ClaudeSiblingReads;
}

export type RestartInPlaceResult = InPlaceRestartReport | InPlaceRestartRefusal | ClaudeRestartReport | ClaudeRestartRefusal | SeatRefusal;
/** The Codex restart's results only: what a caller that restarts Codex seats alone (the provider switch) gets. */
export type CodexRestartInPlaceResult = InPlaceRestartReport | InPlaceRestartRefusal | SeatRefusal;
export type VerifyRestartInPlaceResult = InPlaceVerifyResult | ClaudeRestartVerifyResult | SeatRefusal;

export interface SeatDescriptor {
  rigId: string;
  rigName: string;
  logicalId: string;
  nodeId: string;
}

export type SetModelResult =
  /** `to: null`: the saved model was cleared, and `effect` says what the seat uses instead. `recorded`: a clear on a seat
   *  with no saved model already, recorded so a restore doesn't bring back an older snapshot's model. */
  | { ok: true; seat: SeatDescriptor; from: string | null; to: string | null; changed: boolean; effect?: string; recorded?: true }
  | SeatRefusal;

/** What a cleared model means for the seat's next launches. */
const MODEL_CLEARED_EFFECT = "Cleared: the seat has no saved model now. A fresh start that a restore makes takes its spec's model, if it "
  + "names one, else the runtime's default; rig seat launch --fresh passes no model, so the runtime's default applies there. "
  + "A managed resume, restore or restart passes no saved model: a running launch's own --model "
  + "that it carries is kept, otherwise the runtime's own resume choice applies. The running process is unchanged; nothing was restarted.";

export type SetPermissionsToResult =
  | { ok: true; seat: SeatDescriptor; from: string | null; to: string | null; changed: boolean }
  | SeatRefusal;

export type SetCwdResult =
  | { ok: true; seat: SeatDescriptor; from: string | null; to: string; changed: boolean;
      effect: "next_launch"; warnings: string[] }
  | (SeatRefusal & { warnings?: string[]; expected?: { nodeId?: string; cwd?: string }; current?: { nodeId: string; cwd: string | null } });

interface SetCwdInput {
  seatRef: string;
  cwd: string;
  reason: string;
  operator?: string | null;
  expectedNodeId?: unknown;
  expectedCwd?: unknown;
}

export type SetLaunchWrapperResult =
  | { ok: true; seat: SeatDescriptor; from: string[] | null; to: string[] | null; changed: boolean;
      effect: "next_launch"; warnings: string[] }
  | SeatRefusal;

type SetLaunchWrapperInput = SeatSettingTarget & {
  argv: unknown;
  reason: string;
  operator?: string | null;
};

export type SetPolicyResult =
  | { ok: true; seat: SeatDescriptor; from: string | null; to: string; launchPosture: "floor" | "full_bypass" | "auto"; changed: boolean; effect: string }
  | SeatRefusal;

/** OPR.0.7.0.7 — the four effort values for one seat, kept apart. */
export interface EffortReport {
  ok: true;
  seat: SeatDescriptor;
  runtime: string;
  /** The last rig seat set-effort for this seat (null: never set, or cleared and never set since). */
  requested: { value: string | null; at: string; reason: string; operator: string | null } | null;
  /** What the seat's next managed continuation sends. */
  saved: EffortResolution;
  /** The effort flag on the running process's own command line: what its launch sent. */
  emitted:
    | { state: "observed"; value: string | null; pid: number; startedAt: string | null; matchesSaved: boolean }
    | { state: "unknown"; detail: string };
  /** What the native session recorded for a turn since that process started. */
  observed: NativeEffortObservation & { matchesEmitted?: boolean };
  precedence: { decided: boolean; detail: string };
  summary: string;
}

/** #3416 (3): the result of `rig seat set-statusline-throttle`. */
export type SetStatuslineThrottleResult =
  | { ok: true; seat: SeatDescriptor; from: number | null; to: number | null; changed: boolean; effect: string }
  | SeatRefusal;

/** #4273: the result of `rig seat set-env`. `from` and `saved` are the seat's own `env:`; `rig` is its rig's; `nextLaunch`
  *  merges them and any persisted account-home selection for the next managed launch, restore or handover. */
export type SetEnvResult =
  | {
      ok: true; seat: SeatDescriptor; changed: boolean; from: SeatEnv; saved: SeatEnv; rig: SeatEnv; nextLaunch: SeatEnv;
      /** Names removed from the seat that its rig still declares, so the rig's value applies again. */
      rigDefaults?: string[];
      running: "yes" | "no" | "unknown"; runningDetail?: string; effect: string;
    }
  | SeatRefusal;

export type SetEffortResult =
  | {
      ok: true;
      seat: SeatDescriptor;
      runtime: string;
      /** What was asked for: a level, or null for --clear. */
      requested: string | null;
      from: EffortResolution;
      /** What is saved now, and what the next managed continuation resolves to from it. */
      saved: EffortResolution;
      changed: boolean;
      /** Whether the seat's session is live in tmux now; unknown when the probe couldn't tell. */
      running: "yes" | "no" | "unknown";
      runningDetail?: string;
      /** Emitted at launch and observed natively are separate facts this command can't know. */
      emitted: "not_yet";
      observed: "not_observed";
      /** Set when the level isn't one the runtime is known to accept; the choice is saved anyway. */
      warning?: string;
      effect: string;
    }
  | SeatRefusal;

export type StopSeatResult =
  | { ok: true; seat: SeatDescriptor; sessionName: string; sessionId: string; paneOnly?: boolean;
    /** #2940: a keep_alive seat whose session was already gone; the stop is recorded so it stays down. */
    alreadyDown?: true; message?: string; scopeStop?: import("../adapters/tmux.js").SeatScopeStopReport }
  /** A seat that has never started: the stop is recorded and nothing is killed. */
  | { ok: true; seat: SeatDescriptor; sessionName: null; sessionId: null; beforeFirstStart: true; alreadyRecorded?: true; message: string;
    paneOnly?: undefined; alreadyDown?: undefined; scopeStop?: import("../adapters/tmux.js").SeatScopeStopReport }
  | (SeatRefusal & { partialEffect?: boolean; stopPhase?: StopPhase; scopeStop?: import("../adapters/tmux.js").SeatScopeStopReport });

/** The narrow identity reviewed before an optional checked stop. */
export interface StopPrecondition { nodeId: string; sessionId: string | null }

/** Reject malformed explicit values so they never fall through to an unchecked stop. */
function validStopPrecondition(value: unknown): value is StopPrecondition {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Object.keys(record).sort().join(",") === "nodeId,sessionId"
    && typeof record.nodeId === "string" && !!record.nodeId.trim()
    && (record.sessionId === null || typeof record.sessionId === "string" && !!record.sessionId.trim());
}

export type CleanSeatResult =
  | { ok: true; seat: SeatDescriptor; actions: { sessionsExited: string[]; bindingCleared: boolean } }
  | SeatRefusal;

type ProcessLimitsCode = "process_limits_unsupported" | "process_limits_setup" | "process_limits_unverified" | "process_limits_invalid";

/** #3253: a launch refused because the seat's process limit can't be applied. */
function isProcessLimitsCode(code: string): code is ProcessLimitsCode {
  return code === "process_limits_unsupported" || code === "process_limits_setup" || code === "process_limits_unverified"
    || code === "process_limits_invalid";
}

/** The problem of a plan's warning, as a refused launch returns it. */
function processLimitsProblem(notice: SeatProcessLimitsNotice): SeatProcessLimitsProblem {
  const { state: _state, retryable: _retryable, ...problem } = notice;
  return problem;
}

export type LaunchFreshResult =
  | {
      ok: true;
      seat: SeatDescriptor;
      status: "ready";
      sessionName: string;
      sessionId: string;
      generation: string;
      model: string | null;
      effort?: string | null;
      advisor?: string | null;
      startupPolicyHash: string;
      supersededSessionIds: string[];
      /** With `recap`, what was seen of the earlier session's recap sent to this one (see SessionRecap). */
      recap?: SessionRecap | "unknown";
      warnings?: string[];
    }
  | (SeatRefusal & {
      status?: "attention_required" | "failed";
      sessionName?: string;
      sessionId?: string;
      generation?: string;
      warnings?: string[];
    });

const UNSTARTED_SHELL_REPLACED = "The seat's pane holds only a shell (its harness never started or returned to the shell), "
  + "so a fresh launch replaces it without --stop.";

interface LatestSessionRow {
  id: string;
  startup_status: string | null;
  session_name: string;
  status: string;
  origin: string;
  created_at?: string | null;
  community_harness?: string | null;
}

interface PersistedStartupContextRow {
  projection_entries_json: string;
  resolved_files_json: string;
  startup_actions_json: string;
  runtime: string | null;
}

export interface ParsedStartupContext {
  plan: ProjectionPlan;
  resolvedStartupFiles: ResolvedStartupFile[];
  startupActions: StartupAction[];
  runtime: string;
  hash: string;
}

type FreshStartupFileCheck = { path: string; status: "readable" | "missing" | "unknown" };

export class SeatLifecycleService {
  private readonly db: Database.Database;
  private readonly startupTransport: SeatLifecycleDeps["startupTransport"];
  private readonly inspectStartupActions: SeatLifecycleDeps["inspectStartupActions"];
  private readonly rigRepo: RigRepository;
  private readonly sessionRegistry: SessionRegistry;
  private readonly eventBus: EventBus;
  private readonly tmuxAdapter: TmuxAdapter;
  private readonly listProcesses?: NativeProcessLister;
  private readonly readProcesses: () => Promise<ProcessTableRow[]>;
  private readonly readProcessCensus: () => Promise<ProcessTableCensus>;
  private readonly nodeLauncher: NodeLauncher | null;
  private readonly startupOrchestrator: StartupOrchestrator | null;
  private readonly armContinuity: SeatLifecycleDeps["armContinuity"] | null;
  private readonly runtimeAdapters: Record<string, RuntimeAdapter>;
  private readonly occupantInvalidator: OccupantInvalidator | null;
  private readonly activityOracle: SeatLifecycleDeps["activityOracle"] | null;
  private readonly inPlaceRestartIo?: Partial<InPlaceRestartIo>;
  private readonly claudeRestartIo?: Partial<ClaudeRestartIo>;
  private readonly hookBridge?: { retireArm(nodeId: string): void } | null;
  private readonly inPlaceRestartTiming?: Partial<PaneCutoverTiming>;
  private readonly inPlaceRestartDaemonStartedAt?: Date;
  private readonly transcripts: SeatLifecycleDeps["transcripts"] | null;
  private readonly piRecords: SeatLifecycleDeps["piRecords"] | null;
  private readonly humanRegistry: SeatLifecycleDeps["humanRegistry"] | null;

  constructor(deps: SeatLifecycleDeps) {
    if (deps.db !== deps.rigRepo.db) throw new Error("SeatLifecycleService: rigRepo must share the same db handle");
    if (deps.db !== deps.sessionRegistry.db) throw new Error("SeatLifecycleService: sessionRegistry must share the same db handle");
    if (deps.db !== deps.eventBus.db) throw new Error("SeatLifecycleService: eventBus must share the same db handle");
    this.db = deps.db;
    this.startupTransport = deps.startupTransport;
    this.inspectStartupActions = deps.inspectStartupActions;
    this.rigRepo = deps.rigRepo;
    this.sessionRegistry = deps.sessionRegistry;
    this.eventBus = deps.eventBus;
    this.tmuxAdapter = deps.tmuxAdapter;
    this.listProcesses = deps.listProcesses;
    this.readProcesses = deps.readProcesses ?? readProcessTable;
    this.readProcessCensus = deps.readProcessCensus ?? readProcessTableCensusNow;
    this.nodeLauncher = deps.nodeLauncher ?? null;
    this.startupOrchestrator = deps.startupOrchestrator ?? null;
    this.armContinuity = deps.armContinuity ?? null;
    this.runtimeAdapters = deps.runtimeAdapters ?? {};
    this.occupantInvalidator = deps.occupantInvalidator ?? null;
    this.activityOracle = deps.activityOracle ?? null;
    this.inPlaceRestartIo = deps.inPlaceRestartIo;
    this.claudeRestartIo = deps.claudeRestartIo;
    this.hookBridge = deps.hookBridge;
    this.inPlaceRestartTiming = deps.inPlaceRestartTiming;
    this.inPlaceRestartDaemonStartedAt = deps.inPlaceRestartDaemonStartedAt;
    this.transcripts = deps.transcripts ?? null;
    this.piRecords = deps.piRecords ?? null;
    this.humanRegistry = deps.humanRegistry ?? null;
  }

  private terminalPolicyCheck(nodeId: string, action: TerminalAction, operator?: string | null) {
    try {
      const decision = new TerminalPolicyStore(this.db).check(nodeId, action, { source: "caller", session: operator ?? null });
      return { ok: true as const, ...decision };
    } catch (error) {
      const refusal: SeatRefusal = { ok: false, code: error instanceof TerminalPolicyRefusal ? "terminal_policy_refused" : "terminal_policy_unavailable",
        message: (error as Error).message,
        ...(error instanceof TerminalPolicyRefusal ? { actorClass: error.actorClass } : {}) };
      return refusal;
    }
  }

  setTerminalPolicy(input: { seatRef: string; preset: unknown; helpers?: unknown; exceptions?: unknown; ownTeamOnly?: unknown;
    reason: string; actor: string; rigDefault?: boolean }) {
    const required = this.requireReason(input.reason);
    if (required) return required;
    if (!input.actor.trim()) return { ok: false as const, code: "actor_required", message: "Supply the caller identity or --operator for the audit." };
    const resolved = this.resolveSeat(input.seatRef);
    if ("code" in resolved) return resolved;
    let config: ReturnType<typeof parseTerminalPolicy>;
    try { config = parseTerminalPolicy(input); }
    catch (error) { return { ok: false as const, code: "invalid_terminal_policy", message: (error as Error).message }; }
    try {
      const store = new TerminalPolicyStore(this.db);
      const seat = this.describe(resolved);
      let persisted: PersistedEvent | null = null;
      this.db.transaction(() => {
        store.write(seat.nodeId, config, input.actor.trim(), input.reason.trim(), input.rigDefault);
        persisted = this.eventBus.persistWithinTransaction({ type: "node.terminal_policy_changed", rigId: seat.rigId,
          nodeId: seat.nodeId, scope: input.rigDefault ? "rig_default" : "seat", config,
          actor: input.actor.trim(), reason: input.reason.trim() });
      })();
      if (persisted) this.eventBus.notifySubscribers(persisted);
      return { ok: true as const, seat, config,
        effect: input.rigDefault ? "Saved for newly added seats in this rig only; existing seats are unchanged."
          : "Saved for managed compaction, future saved model/effort changes and this caller's team start/stop scope. No input, relaunch, native permission or interruption-level change.",
        account: store.account(seat.nodeId, resolved.entry.runtime ?? null) };
    } catch (error) {
      return { ok: false as const, code: "terminal_policy_unavailable" as const, message: (error as Error).message };
    }
  }

  /** Settings suggestions and the seat's saved choices. This read never starts or interrogates a runtime. */
  modelCatalog(target: SeatSettingTarget) {
    const resolved = this.resolveSettingTarget(target);
    if ("code" in resolved) return resolved;
    const { runtime, model } = resolved.entry;
    const seat = this.describe(resolved);
    const saved = { model: model ?? null, effort: readSeatEffort(this.db, seat.nodeId) };
    const preset = isCommunityHarnessRuntime(runtime) ? loadCommunityHarnessPreset(runtime) : undefined;
    const declaration = preset?.ok ? preset.preset.modelCatalog : undefined;
    if (!declaration) {
      const diagnostic = preset?.ok ? preset.modelCatalogDiagnostic : preset?.diagnostic;
      return { ok: true as const, seat, runtime, saved,
        catalog: { status: "unavailable" as const, ...(diagnostic ?? { reason: "No supported local catalog for this seat's runtime." }) } };
    }
    const observedAt = new Date().toISOString();
    const { runtimeVersion } = declaration;
    const models = declaration.models.map(entry => ({
      ...entry, source: "community-harness-preset" as const, observedAt,
      ...(runtimeVersion === undefined ? {} : { runtimeVersion }),
    }));
    return { ok: true as const, seat, runtime, saved, catalog: { status: "available" as const, models } };
  }

  /** Save one seat's model id, or, with `model: null`, clear it (`rig seat set-model --clear`), as set-effort clears its
   *  choice: nodes.model and one audited node.model_changed event in one transaction (a clear records its event even
   *  when no model is saved). It never restarts the seat or
   *  touches any other field. A string such as `default` or `inherit` is saved as a model name like any other. */
  async setModel(input: SeatSettingTarget & { model: string | null; reason: string; operator?: string | null }): Promise<SetModelResult> {
    const required = this.requireReason(input.reason);
    if (required) return required;
    if (input.model !== null && !input.model?.trim()) {
      return { ok: false, code: "missing_model", message: "A target model id is required (--model), or pass --clear." };
    }
    const resolved = this.resolveSettingTarget(input);
    if ("code" in resolved) return resolved;
    // An in-place restart reads the saved model under the seat's lifecycle lease and holds that lease until its command
    // has been sent (restartClaudeInPlace). The change waits on the seat's serial, which that lease holds: the delivery
    // guard's own, without its input checks, since nothing is typed. So it's saved before the restart reads it, or after
    // the restart's command went out, never in between.
    const guard = this.tmuxAdapter.deliveryGuard;
    if (guard && !guard.ownsCustody(resolved.nodeId)) return guard.exclusive(resolved.nodeId, () => this.saveModel(input));
    return this.saveModel(input);
  }

  /** setModel's write, in the seat's serial: the seat and its saved model are read again there. */
  private saveModel(input: SeatSettingTarget & { model: string | null; reason: string; operator?: string | null }): SetModelResult {
    const resolved = this.resolveSettingTarget(input);
    if ("code" in resolved) return resolved;

    const model = input.model === null ? null : input.model.trim();
    const seat = this.describe(resolved);
    const from = resolved.entry.model ?? null;
    if (from === model && model !== null) {
      // Honest no-op: the persisted value already IS the target; no event is minted.
      return { ok: true, seat, from, to: model, changed: false };
    }
    // A clear is always recorded, even on a row with no model: restore tells a clear from a model never saved by this
    // event, not by the row, so without it an older snapshot's model would come back.
    const changed = from !== model;

    let persisted: PersistedEvent | null = null;
    const tx = this.db.transaction(() => {
      const decision = this.terminalPolicyCheck(seat.nodeId, "model", input.operator);
      if (!decision.ok) return decision;
      if (changed) this.rigRepo.setNodeModel(resolved.nodeId, model);
      persisted = this.eventBus.persistWithinTransaction({
        type: "node.model_changed",
        actorClass: decision.actorClass,
        rigId: seat.rigId,
        nodeId: seat.nodeId,
        logicalId: seat.logicalId,
        from,
        to: model,
        reason: input.reason.trim(),
        operator: input.operator ?? null,
      });
    });
    const refused = tx();
    if (refused) return refused;
    if (persisted) this.eventBus.notifySubscribers(persisted);

    return { ok: true, seat, from, to: model, changed, ...(model === null ? { effect: MODEL_CLEARED_EFFECT, ...(changed ? {} : { recorded: true as const }) } : {}) };
  }

  /**
   * Choose (or clear, with null) the registered person who answers this seat's runner permission requests instead of the
   * default person, or `deny`, the explicit opt-in to refuse every request. Only a registered person can be chosen; the
   * canonical address is stored. Audited as node.permissions_to_changed.
   */
  setPermissionsTo(input: SeatSettingTarget & { to: string | null; reason: string; operator?: string | null }): SetPermissionsToResult {
    const required = this.requireReason(input.reason);
    if (required) return required;
    let to: string | null = null;
    if (input.to === PERMISSIONS_DENY) {
      to = PERMISSIONS_DENY; // the explicit opt-in to refuse every request
    } else if (input.to !== null) {
      if (!input.to?.trim()) {
        return { ok: false, code: "missing_permissions_to", message: "A registered person is required (--to <person>), or --clear." };
      }
      if (!this.humanRegistry) {
        return { ok: false, code: "permissions_to_unavailable", message: "This daemon can't read the registered people, so no permission answer owner can be chosen." };
      }
      const owner = resolvePermissionOwner(input.to.trim(), this.humanRegistry);
      if (!owner.ok) return { ok: false, code: owner.code, message: owner.message, guidance: "List the registered people with: rig gateway human list" };
      to = owner.address;
    }
    const resolved = this.resolveSettingTarget(input);
    if ("code" in resolved) return resolved;
    const seat = this.describe(resolved);
    const from = this.rigRepo.getNodePermissionsTo(resolved.nodeId);
    if (from === to) return { ok: true, seat, from, to, changed: false };

    let persisted: PersistedEvent | null = null;
    let written = false;
    this.db.transaction(() => {
      if (!this.rigRepo.setNodePermissionsTo(resolved.nodeId, to)) return;
      written = true;
      persisted = this.eventBus.persistWithinTransaction({
        type: "node.permissions_to_changed",
        rigId: seat.rigId,
        nodeId: seat.nodeId,
        logicalId: seat.logicalId,
        from,
        to,
        reason: input.reason.trim(),
        operator: input.operator ?? null,
      });
    })();
    if (!written) {
      return { ok: false, code: "permissions_to_unavailable", message: "This daemon's database has no place for a permission answer owner yet; nothing was saved." };
    }
    if (persisted) this.eventBus.notifySubscribers(persisted);
    return { ok: true, seat, from, to, changed: true };
  }

  /**
   * Save an existing seat's launch directory for its next fresh launch or rebuild handover, keeping its identity,
   * address, queue and history. Like set-model it validates, then persists the cwd and an audited event in one
   * transaction. Before that, set-cwd's read-only preflight policy refuses the change when the new directory holds an
   * operator-edited, unrecorded-and-different or doubly sourced copy that launch would place there. It creates the
   * folder and writes no startup files: launch does that, as it does today. The running occupant keeps its directory
   * until it's relaunched.
   */
  async setCwd(input: SetCwdInput): Promise<SetCwdResult> {
    const required = this.requireReason(input.reason);
    if (required) return required;
    if (!input.cwd?.trim()) return { ok: false, code: "missing_cwd", message: "An absolute working directory is required (--cwd)." };
    if (!path.isAbsolute(input.cwd) || input.cwd.includes("\0")) {
      return { ok: false, code: "invalid_cwd", message: "The working directory must be an absolute path on the daemon's host." };
    }
    let to = path.resolve(input.cwd);
    if (to === path.parse(to).root) {
      return { ok: false, code: "invalid_cwd", message: "Choose a project directory, not a filesystem root, for managed startup files." };
    }
    let expectedNodeId: string | undefined;
    if (input.expectedNodeId !== undefined) {
      if (typeof input.expectedNodeId !== "string" || !input.expectedNodeId.length || /\s/.test(input.expectedNodeId) || input.expectedNodeId.includes("\0")) {
        return { ok: false, code: "invalid_expectation", message: "expectedNodeId must be a nonempty node id without whitespace." };
      }
      expectedNodeId = input.expectedNodeId;
    }
    let expectedCwd: string | undefined;
    if (input.expectedCwd !== undefined) {
      if (typeof input.expectedCwd !== "string" || !input.expectedCwd.trim() || !path.isAbsolute(input.expectedCwd) || input.expectedCwd.includes("\0")) {
        return { ok: false, code: "invalid_expectation", message: "expectedCwd must be an absolute working directory on the daemon's host." };
      }
      expectedCwd = input.expectedCwd;
    }
    const resolved = this.resolveSeat(input.seatRef);
    if ("code" in resolved) return resolved;
    const seat = this.describe(resolved);
    const node = this.rigRepo.getRig(seat.rigId)?.nodes.find(candidate => candidate.id === seat.nodeId);
    if (!node) return { ok: false, code: "seat_not_found", message: "The seat no longer exists.", guidance: SEAT_LOOKUP_GUIDANCE };
    const from = node.cwd;
    if (expectedNodeId !== undefined || expectedCwd !== undefined) {
      const canonical = (dir: string): string => {
        const resolvedPath = path.resolve(dir);
        try { return fs.realpathSync(resolvedPath); } catch { return resolvedPath; }
      };
      const nodeMismatch = expectedNodeId !== undefined && node.id !== expectedNodeId;
      const cwdMismatch = expectedCwd !== undefined && (
        from === null || !path.isAbsolute(from) || canonical(from) !== canonical(expectedCwd)
      );
      if (nodeMismatch || cwdMismatch) {
        const detail = nodeMismatch && cwdMismatch
          ? `node id and saved working directory changed since you inspected it (expected node ${expectedNodeId} and cwd ${expectedCwd}; currently node ${node.id} and cwd ${from ?? "none"})`
          : nodeMismatch
            ? `node id changed since you inspected it (expected ${expectedNodeId}, currently ${node.id})`
            : `saved working directory changed since you inspected it (expected ${expectedCwd}, currently ${from ?? "none"})`;
        return {
          ok: false,
          code: "cwd_baseline_changed",
          message: `The seat's ${detail}; no directory was created and the cwd was not changed.`,
          guidance: `Re-inspect the seat with: rig ps --nodes --full --json or rig seat status ${input.seatRef}`,
          expected: {
            ...(expectedNodeId !== undefined ? { nodeId: expectedNodeId } : {}),
            ...(expectedCwd !== undefined ? { cwd: expectedCwd } : {}),
          },
          current: { nodeId: node.id, cwd: from },
        };
      }
    }
    try {
      fs.mkdirSync(to, { recursive: true });
      to = fs.realpathSync(to);
      if (to === path.parse(to).root || !fs.statSync(to).isDirectory()) throw new Error("Destination must be a project directory.");
    } catch (error) {
      return { ok: false, code: "invalid_cwd", message: `Cannot use the requested working directory: ${(error as Error).message}` };
    }
    const startup = this.readStartupContext(node.id, to);
    if (!startup.ok) return startup.refusal;
    if (!node.runtime || startup.context.runtime !== node.runtime) {
      return { ok: false, code: "startup_context_runtime_mismatch", message: "The saved startup context belongs to a different runtime." };
    }
    // Resolved as launch resolves it, so a recorded community harness finds its adapter too.
    const adapter = seatAdapter(this.runtimeAdapters, node.runtime, seatRecordedCommunityHarness(this.db, node.id));
    if (!adapter) return { ok: false, code: "runtime_adapter_missing", message: "The configured runtime adapter is unavailable." };

    const warnings: string[] = [];
    // The filesystem startup files the next fresh launch would deliver (never send_text or actions), with legacy auto
    // hints resolved, for the read-only destination check.
    const files: ResolvedStartupFile[] = [];
    // A community harness takes no startup files at launch (its adapter delivers none), so there's nothing to check.
    const takesStartupFiles = !(adapter instanceof CommunityHarnessRuntimeAdapter);
    for (const file of takesStartupFiles ? startup.context.resolvedStartupFiles : []) {
      if (!file.appliesOn.includes("fresh_start") || file.deliveryHint === "send_text") continue;
      try {
        const hint = file.deliveryHint === "auto"
          ? resolveConcreteHint(file.path, fs.readFileSync(file.absolutePath, "utf8"), file.orientation) : file.deliveryHint;
        if (hint !== "send_text") files.push({ ...file, deliveryHint: hint });
      } catch (error) {
        const detail = `Startup file ${file.path}: ${(error as Error).message}`;
        if (file.required) return { ok: false, code: "cwd_check_failed", message: detail, warnings };
        warnings.push(detail);
      }
    }
    const oldBinding = this.sessionRegistry.getBindingForNode(node.id);
    const binding: NodeBinding = {
      id: oldBinding?.id ?? `cwd:${node.id}`, nodeId: node.id,
      attachmentType: oldBinding?.attachmentType ?? "tmux",
      tmuxSession: oldBinding?.tmuxSession ?? deriveCanonicalFromEntry(resolved.entry),
      tmuxWindow: null, tmuxPane: null, cmuxWorkspace: null, cmuxSurface: null,
      updatedAt: oldBinding?.updatedAt ?? new Date().toISOString(), cwd: to,
    };
    const inspect = `Inspect the configured directory with: rig seat status ${input.seatRef}`;
    try {
      const check = planCwdPreparation({ ...startup.context.plan, cwd: to }, files, binding, adapter, new ProjectionManifestStore(this.db));
      warnings.push(...check.warnings);
      if (check.conflicts.length) {
        warnings.push(...check.conflicts.map(copy => `Protected destination file: ${copy.targetPath}`));
        return { ok: false, code: "cwd_destination_conflict", warnings,
          message: "The new directory holds files set-cwd's preflight policy protects; no startup file was written and the cwd was not changed.",
          guidance: "Use a clean destination, or inspect and move or merge the reported files before retrying." };
      }
    } catch (error) {
      return { ok: false, code: "cwd_check_failed", message: `The new directory couldn't be checked; the cwd was not changed: ${(error as Error).message}`, warnings };
    }

    let persisted: PersistedEvent | null = null;
    const changed = from !== to;
    try {
      const refusal = this.db.transaction((): SeatRefusal | null => {
        // Another writer (an import, another connection) must not be silently overwritten.
        const current = this.resolveSeat(input.seatRef);
        const currentStartup = this.readStartupContext(node.id, to);
        if ("code" in current || current.nodeId !== node.id || current.entry.cwd !== from
          || current.entry.runtime !== node.runtime || !currentStartup.ok || currentStartup.context.hash !== startup.context.hash) {
          return { ok: false, code: "cwd_configuration_changed", message: "The seat's configuration changed while its new directory was checked; the cwd was not changed.", guidance: inspect };
        }
        if (changed) {
          if (!this.rigRepo.setNodeCwd(node.id, to, from)) throw new Error("The seat's saved working directory changed.");
          persisted = this.eventBus.persistWithinTransaction({ type: "node.cwd_changed", rigId: seat.rigId,
            nodeId: node.id, logicalId: seat.logicalId, from, to, reason: input.reason.trim(), operator: input.operator ?? null });
        }
        return null;
      })();
      if (refusal) return { ...refusal, warnings };
    } catch (error) {
      return { ok: false, code: "cwd_persistence_failed", message: `The working directory was not changed: ${(error as Error).message}`, guidance: inspect, warnings };
    }
    if (persisted) this.eventBus.notifySubscribers(persisted);
    return { ok: true, seat, from, to, changed, effect: "next_launch", warnings };
  }

  /** Save only this seat's wrapper and audit event; its running occupant is untouched. */
  async setLaunchWrapper(input: SetLaunchWrapperInput): Promise<SetLaunchWrapperResult> {
    const required = this.requireReason(input.reason);
    if (required) return required;
    const resolved = this.resolveSettingTarget(input);
    if ("code" in resolved) return resolved;
    const seat = this.describe(resolved);
    const node = this.rigRepo.getRig(seat.rigId)?.nodes.find(candidate => candidate.id === seat.nodeId);
    if (!node) return { ok: false, code: "seat_not_found", message: "The seat no longer exists.", guidance: SEAT_LOOKUP_GUIDANCE };
    let argv: string[];
    try {
      argv = validateLaunchWrapper(input.argv);
    } catch (error) {
      return { ok: false, code: "invalid_launch_wrapper", message: (error as Error).message };
    }
    if (!isLaunchWrapperRuntime(node.runtime)) {
      return { ok: false, code: "launch_wrapper_unsupported_runtime", message: "A launch wrapper requires a pi, codex, claude-code or supported community-harness seat." };
    }
    const from = node.launchWrapper ?? null;
    const to = argv.length > 0 ? argv : null;
    const changed = !sameLaunchWrapper(from, to);
    let persisted: PersistedEvent | null = null;
    try {
      const refusal = this.db.transaction((): SeatRefusal | null => {
        const current = this.resolveSettingTarget(input);
        const currentNode = this.rigRepo.getRig(seat.rigId)?.nodes.find(candidate => candidate.id === node.id);
        if ("code" in current || current.nodeId !== node.id || !currentNode
          || currentNode.runtime !== node.runtime || !sameLaunchWrapper(currentNode.launchWrapper, from)) {
          return { ok: false, code: "launch_wrapper_configuration_changed", message: "The seat's configuration changed; the launch wrapper was not changed." };
        }
        if (changed) {
          if (!this.rigRepo.setNodeLaunchWrapper(node.id, to)) throw new Error("No node row was updated.");
          persisted = this.eventBus.persistWithinTransaction({ type: "node.launch_wrapper_changed", rigId: seat.rigId,
            nodeId: node.id, logicalId: seat.logicalId, from, to, reason: input.reason.trim(), operator: input.operator ?? null });
        }
        return null;
      })();
      if (refusal) return refusal;
    } catch (error) {
      return { ok: false, code: "launch_wrapper_persistence_failed", message: `The launch wrapper was not changed: ${(error as Error).message}` };
    }
    if (persisted) this.eventBus.notifySubscribers(persisted);
    const warnings: string[] = [];
    if (to) {
      const compatibility = communityLaunchWrapperCompatibility(node.runtime);
      if (compatibility === "incompatible") {
        warnings.push(`The launch wrapper is saved for future launches and the running process is unchanged. With the current community preset "${node.runtime}" (runner without launch_wrapper: true), the next launch will reject it.`);
      } else if (compatibility === "unknown") {
        warnings.push(`The launch wrapper is saved for future launches and the running process is unchanged. The community preset "${node.runtime}" is unavailable or incompatible, so its launch-wrapper capability is unknown.`);
      }
      try {
        resolveLaunchWrapperArgv(to, readPlatformEnv(process.env, "PATH") ?? "", process.cwd());
      } catch {
        warnings.push(`The wrapper executable ${JSON.stringify(to[0])} is not on the daemon's PATH. The wrapper is saved anyway; the executable may be installed before the next launch.`);
      }
    }
    return { ok: true, seat, from, to, changed, effect: "next_launch", warnings };
  }

  /** The runtime home a seat's next launch uses, with the occupant, original conversation and revision a recording is
   *  made against (rig seat runtime-home). Read only. */
  runtimeHome(seatRef: string): ({ ok: true; seat: SeatDescriptor } & RuntimeHomeState) | SeatRefusal {
    const resolved = this.resolveSeat(seatRef);
    if ("code" in resolved) return resolved;
    const seat = this.describe(resolved);
    const runtime = resolved.entry.runtime;
    if (!runtime || !(RECORDABLE_HOME_RUNTIMES as readonly string[]).includes(runtime)) {
      return { ok: false, code: "runtime_home_unsupported", message: `A runtime home is reported for Claude Code and Codex seats; this seat runs ${runtime ?? "no runtime"}.` };
    }
    return { ok: true, seat, ...readRuntimeHomeState(this.db, this.sessionRegistry, seat.nodeId, runtime as typeof RECORDABLE_HOME_RUNTIMES[number]) };
  }

  /** Record an operator-selected runtime home for an existing seat's next launch (rig seat record-runtime-home): see
   *  recordRuntimeHome. Nothing running is changed and nothing is launched. */
  recordRuntimeHome(input: { seatRef: string; home: unknown; expectedOccupant: unknown; expectedOriginal: unknown; expectedRevision: unknown;
    operationId: unknown; reason: string; operator?: string | null }): ({ seat: SeatDescriptor } & RecordRuntimeHomeResult) | SeatRefusal {
    const required = this.requireReason(input.reason);
    if (required) return required;
    const resolved = this.resolveSeat(input.seatRef);
    if ("code" in resolved) return resolved;
    const seat = this.describe(resolved);
    return { seat, ...recordRuntimeHome({ db: this.db, sessions: this.sessionRegistry, eventBus: this.eventBus }, {
      node: { id: seat.nodeId, runtime: resolved.entry.runtime ?? null }, seat, home: input.home,
      expectedOccupant: input.expectedOccupant, expectedOriginal: input.expectedOriginal, expectedRevision: input.expectedRevision,
      operationId: input.operationId, reason: input.reason.trim(), operator: input.operator ?? null }) };
  }

  /** A selected-history resume's bound apply: write the selected original's recorded home back to the seat's slot as a
   *  new revision for it (applySelectedHome). Null when the records moved since the review. */
  applySelectedRuntimeHome(input: { nodeId: string; runtime: "claude-code" | "codex"; rigId: string; logicalId: string;
    plan: Extract<SelectedHomePlan, { kind: "apply" }>; original: string; operationId: string; operator: string | null }): RuntimeHomeRecordRef | null {
    return applySelectedHome({ db: this.db, sessions: this.sessionRegistry, eventBus: this.eventBus }, {
      node: { id: input.nodeId, runtime: input.runtime }, seat: { rigId: input.rigId, logicalId: input.logicalId }, plan: input.plan,
      original: input.original, operationId: input.operationId, operator: input.operator });
  }

  /** After a selected resume that didn't take, put back the home its apply replaced (revertSelectedHome). Null when
   *  nothing was put back, such as when a record was made since. */
  revertSelectedRuntimeHome(input: { nodeId: string; runtime: "claude-code" | "codex"; rigId: string; logicalId: string;
    applied: RuntimeHomeRecordRef; operator: string | null }): RuntimeHomeRecordRef | null {
    return revertSelectedHome({ db: this.db, sessions: this.sessionRegistry, eventBus: this.eventBus }, {
      node: { id: input.nodeId, runtime: input.runtime }, seat: { rigId: input.rigId, logicalId: input.logicalId }, applied: input.applied,
      operator: input.operator });
  }

  /** OPR.0.7.0.7 — save one seat's effort for its next managed continuation. Like set-model it
   *  validates, writes, and persists an audited event in the same transaction; it never restarts
   *  the seat or touches its peers, model or account. `effort: null` clears the explicit choice. */
  async setEffort(input: SeatSettingTarget & { effort: string | null; reason: string; operator?: string | null }): Promise<SetEffortResult> {
    const required = this.requireReason(input.reason);
    if (required) return required;
    const requested = input.effort === null ? null : input.effort.trim();
    if (requested !== null) {
      if (!requested) return { ok: false, code: "missing_effort", message: "An effort level is required (--effort <level>), or pass --clear." };
      // Levels are the runtime's own (they differ by model and client), so only the shape is checked here.
      if (!EFFORT_SHAPE.test(requested)) {
        return { ok: false, code: "invalid_effort", message: `"${requested}" isn't an effort level: use the runtime's level name, such as low, medium or high.` };
      }
    }
    const resolved = this.resolveSettingTarget(input);
    if ("code" in resolved) return resolved;
    const seat = this.describe(resolved);
    const runtime = resolved.entry.runtime ?? "unknown";
    if (runtime !== "claude-code" && runtime !== "codex" && runtime !== "pi" && runtime !== "omp" && runtime !== "omp-tui") {
      return { ok: false, code: "effort_unsupported_runtime", message: `Seat "${this.settingTargetLabel(input)}" runs ${runtime}; reasoning effort applies to claude-code, codex, pi, omp and omp-tui seats only.` };
    }

    const from = this.readEffort(seat.nodeId);
    if (!from) {
      return { ok: false, code: "effort_unavailable", message: "This daemon's database has no per-seat effort choice (checked: nodes.effort_choice column); nothing was saved." };
    }
    let changed = false;
    if (from.choice !== requested) {
      let persisted: PersistedEvent | null = null;
      const refused = this.db.transaction(() => {
        const decision = this.terminalPolicyCheck(seat.nodeId, "model", input.operator);
        if (!decision.ok) return decision;
        if (!this.rigRepo.setNodeEffortChoice(seat.nodeId, requested)) return;
        changed = true;
        persisted = this.eventBus.persistWithinTransaction({
          type: "node.effort_changed",
          actorClass: decision.actorClass,
          rigId: seat.rigId,
          nodeId: seat.nodeId,
          logicalId: seat.logicalId,
          from: from.choice,
          to: requested,
          reason: input.reason.trim(),
          operator: input.operator ?? null,
        });
      })();
      if (refused) return refused;
      if (persisted) this.eventBus.notifySubscribers(persisted);
      if (!changed) {
        return { ok: false, code: "effort_unavailable", message: `The effort choice for seat "${this.settingTargetLabel(input)}" was not saved (no node row was updated); nothing changed.` };
      }
    }
    const saved = this.readEffort(seat.nodeId) ?? from;
    const running = await this.runningState(seat.nodeId);
    const effect = requested === null
      ? `Cleared: the seat has no saved effort choice now, so it goes back to ${saved.source === "authored" ? `the spec's authored effort ${saved.authored}` : "no effort flag (the runtime's own default)"} at its next managed launch, resume, restore or spec refresh. An in-place restart keeps the running effort and refuses if it would change it. The running process is unchanged; nothing was restarted.`
      : `Saved for the seat's next managed continuation. The running process is unchanged; nothing was restarted.`;
    return {
      ok: true, seat, runtime, requested, from, saved, changed,
      running: running.state, ...(running.detail ? { runningDetail: running.detail } : {}),
      emitted: "not_yet", observed: "not_observed", effect,
      ...(unknownLevelWarning(runtime, requested) ? { warning: unknownLevelWarning(runtime, requested) } : {}),
    };
  }

  /** #3416 (3): save (or, with null, clear) a Claude seat's status line throttle for its next launch, resume or restore.
   *  Validated and written with an audited event in one transaction; it never restarts the seat. */
  setStatuslineThrottle(input: SeatSettingTarget & { seconds: number | null; reason: string; operator?: string | null }): SetStatuslineThrottleResult {
    const required = this.requireReason(input.reason);
    if (required) return required;
    if (input.seconds !== null) {
      try { validateStatuslineThrottle(input.seconds, "--seconds"); }
      catch (error) { return { ok: false, code: "invalid_statusline_throttle", message: (error as Error).message }; }
    }
    const resolved = this.resolveSettingTarget(input);
    if ("code" in resolved) return resolved;
    const seat = this.describe(resolved);
    const runtime = resolved.entry.runtime ?? "unknown";
    if (runtime !== "claude-code") {
      return { ok: false, code: "statusline_throttle_unsupported_runtime", message: `Seat "${this.settingTargetLabel(input)}" runs ${runtime}; the status line throttle applies to claude-code seats only.` };
    }
    const from = this.rigRepo.getNodeStatuslineThrottle(seat.nodeId);
    let changed = false;
    if (from !== input.seconds) {
      let persisted: PersistedEvent | null = null;
      let saveError: string | null = null;
      this.db.transaction(() => {
        try { changed = this.rigRepo.setNodeStatuslineThrottle(seat.nodeId, input.seconds); }
        catch (error) { saveError = (error as Error).message; return; }
        if (!changed) return;
        persisted = this.eventBus.persistWithinTransaction({
          type: "node.statusline_throttle_changed", rigId: seat.rigId, nodeId: seat.nodeId, logicalId: seat.logicalId,
          from, to: input.seconds, reason: input.reason.trim(), operator: input.operator ?? null,
        });
      })();
      if (saveError) return { ok: false, code: "statusline_throttle_unavailable", message: `${saveError}; nothing was saved.` };
      if (persisted) this.eventBus.notifySubscribers(persisted);
      if (!changed) {
        return { ok: false, code: "statusline_throttle_unavailable", message: `The status line throttle for seat "${this.settingTargetLabel(input)}" was not saved (no node row was updated); nothing changed.` };
      }
    }
    const effect = (input.seconds === null
      ? "Cleared: the seat's status line runs the context collector on every update again"
      : `Saved: the seat's status line runs the context collector at most once every ${input.seconds} s`)
      + " from its next launch, resume or restore. The running process is unchanged; nothing was restarted.";
    return { ok: true, seat, from, to: input.seconds, changed, effect };
  }

  /** #4273: save values in (and remove names from) one seat's own launch environment, its member `env:`, for its next
   *  managed launch, restore or handover. The edit merges into what's stored, so other names keep their values, and it
   *  is written with an audited event in one transaction. It never restarts the seat or touches its peers. */
  async setEnv(input: SeatSettingTarget & {
    assignments: readonly string[]; unset: readonly string[]; reason: string; operator?: string | null;
    /** #5036 compare-and-set preconditions, checked against the stored env inside the write transaction.
     *  `expect` entries are KEY=VALUE that must currently match; `expectAbsent` names must currently be unset. */
    expect?: readonly string[]; expectAbsent?: readonly string[];
  }): Promise<SetEnvResult> {
    const required = this.requireReason(input.reason);
    if (required) return required;
    if (input.assignments.length === 0 && input.unset.length === 0) {
      return { ok: false, code: "missing_env", message: "Name what to change: KEY=VALUE to save a value, --unset KEY to remove one, or both." };
    }
    const set: SeatEnv = {};
    for (const assignment of input.assignments) {
      const parsed = parseSeatEnvAssignment(assignment);
      if (!parsed.ok) return { ok: false, code: "invalid_env", message: `${parsed.error}; nothing was saved.` };
      if (parsed.name in set) return { ok: false, code: "invalid_env", message: `${parsed.name} is given more than once; nothing was saved.` };
      set[parsed.name] = parsed.value;
    }
    const unset = [...new Set(input.unset)];
    for (const name of unset) {
      const nameError = validateSeatEnvName(name);
      if (nameError) return { ok: false, code: "invalid_env", message: `--unset ${nameError}; nothing was saved.` };
      if (name in set) return { ok: false, code: "invalid_env", message: `${name} is both set and unset; nothing was saved.` };
    }
    const expectValues: SeatEnv = {};
    for (const assignment of input.expect ?? []) {
      const parsed = parseSeatEnvAssignment(assignment);
      if (!parsed.ok) {
        // why: a token without '=' is echoed verbatim by the shared parser and may carry a secret-looking value; report only the shape problem
        const detail = assignment.indexOf("=") <= 0 ? "expected KEY=VALUE with a valid non-empty KEY" : parsed.error;
        return { ok: false, code: "invalid_expectation", message: `Invalid --expect: ${detail}; nothing was saved.` };
      }
      if (parsed.name in expectValues) return { ok: false, code: "invalid_expectation", message: `${parsed.name} is given more than once as an expectation; nothing was saved.` };
      expectValues[parsed.name] = parsed.value;
    }
    const expectAbsent = [...new Set(input.expectAbsent ?? [])];
    for (const name of expectAbsent) {
      const nameError = validateSeatEnvName(name);
      if (nameError) return { ok: false, code: "invalid_expectation", message: `--expect-absent ${nameError}; nothing was saved.` };
      if (name in expectValues) return { ok: false, code: "invalid_expectation", message: `${name} is both expected with a value and expected absent; nothing was saved.` };
    }
    const resolved = this.resolveSettingTarget(input);
    if ("code" in resolved) return resolved;
    const seat = this.describe(resolved);
    const runtime = resolved.entry.runtime;
    // Matching Claude Code and Codex homes have a checked record for the existing conversation.
    const recordableRuntime = RECORDABLE_HOME_RUNTIMES.find(candidate => candidate === runtime);
    if (recordableRuntime) {
      const homeName = RUNTIME_HOME_VAR[recordableRuntime];
      if (homeName in set) {
        return { ok: false, code: "invalid_env", message: `${homeName} is the seat's runtime home; nothing was saved. Use rig seat record-runtime-home with a replacement absolute path.` };
      }
      if (unset.includes(homeName)) {
        return { ok: false, code: "invalid_env", message: `rig seat set-env cannot unset ${homeName} for this runtime; nothing was saved.` };
      }
    }

    const write = this.db.transaction((): SeatRefusal | { from: SeatEnv; saved: SeatEnv; persisted: PersistedEvent | null } => {
      const stored = this.rigRepo.readNodeEnv(seat.nodeId);
      if (stored === undefined || stored === "unreadable") {
        return { ok: false, code: "env_unavailable", message: stored === undefined
          ? "This daemon's database has no saved launch environment for this seat (checked: nodes.env_json); nothing was saved."
          : `The saved launch environment of seat "${this.settingTargetLabel(input)}" can't be read as NAME -> value; nothing was saved.` };
      }
      // #5036: compare-and-set inside the same write transaction as the merge, so a concurrent change cannot be lost.
      const conflictingKeys: string[] = [];
      for (const [name, expected] of Object.entries(expectValues)) {
        if (stored[name] !== expected) conflictingKeys.push(name);
      }
      for (const name of expectAbsent) {
        if (name in stored) conflictingKeys.push(name);
      }
      if (conflictingKeys.length > 0) {
        const keys = [...new Set(conflictingKeys)].sort();
        const noun = keys.length === 1 ? "key" : "keys";
        return { ok: false, code: "env_expectation_conflict", conflictingKeys: keys,
          message: `Compare-and-set refused: the saved launch environment changed for ${keys.length} ${noun} (${keys.join(", ")}) since the expectation was read. Nothing was saved; re-read the current value and retry with an updated expectation.` };
      }
      const next: SeatEnv = { ...stored, ...set };
      for (const name of unset) delete next[name];
      const setNames = Object.keys(set).filter(name => stored[name] !== set[name]);
      const unsetNames = unset.filter(name => name in stored);
      if (setNames.length === 0 && unsetNames.length === 0) return { from: stored, saved: stored, persisted: null };
      if (!this.rigRepo.setNodeEnv(seat.nodeId, Object.keys(next).length > 0 ? next : null)) {
        return { ok: false, code: "env_unavailable", message: `The launch environment of seat "${this.settingTargetLabel(input)}" was not saved (no node row was updated); nothing changed.` };
      }
      const persisted = this.eventBus.persistWithinTransaction({
        type: "node.env_changed", rigId: seat.rigId, nodeId: seat.nodeId, logicalId: seat.logicalId,
        set: setNames, unset: unsetNames, reason: input.reason.trim(), operator: input.operator ?? null,
      });
      return { from: stored, saved: next, persisted };
    })();
    if ("code" in write) return write;
    const { from, saved, persisted } = write;
    if (persisted) this.eventBus.notifySubscribers(persisted);
    const changed = persisted !== null;
    const rigEnv = this.rigRepo.getRigEnv(seat.rigId) ?? {};
    const nextLaunch = this.rigRepo.getEffectiveSeatEnv(seat.nodeId);
    const piHomeSelected = runtime === "pi" && unset.includes(RUNTIME_HOME_VAR.pi) && seatAccountHome(this.db, seat.nodeId, runtime);
    const fromRig = unset.filter(name => name in rigEnv && nextLaunch[name] === rigEnv[name]
      && !(name === RUNTIME_HOME_VAR.pi && piHomeSelected));
    const running = await this.runningState(seat.nodeId);
    const effect = `${changed ? "Saved" : "Already saved"} for the seat's next managed launch, restore or handover. `
      + "The running process hasn't received it; nothing was restarted. "
      + "A rig made again from a spec file takes that spec's env: instead; rig export carries the saved values.";
    return {
      ok: true, seat, changed, from, saved, rig: rigEnv, nextLaunch,
      ...(fromRig.length > 0 ? { rigDefaults: fromRig } : {}),
      running: running.state, ...(running.detail ? { runningDetail: running.detail } : {}), effect,
    };
  }

  /** OPR.0.7.0.7 — requested, saved, emitted at launch and observed in the native session, each from
   *  its own source. Reads only. An unseen value is reported as unknown or NOT VERIFIED, never guessed. */
  async effortReport(seatRef: string): Promise<EffortReport | SeatRefusal> {
    const resolved = this.resolveSeat(seatRef);
    if ("code" in resolved) return resolved;
    const seat = this.describe(resolved);
    const runtime = resolved.entry.runtime ?? "unknown";
    if (runtime !== "claude-code" && runtime !== "codex" && runtime !== "pi" && runtime !== "omp" && runtime !== "omp-tui") {
      return { ok: false, code: "effort_unsupported_runtime", message: `Seat "${seatRef}" runs ${runtime}; reasoning effort applies to claude-code, codex, pi, omp and omp-tui seats only.` };
    }
    const saved = this.readEffort(seat.nodeId);
    if (!saved) {
      return { ok: false, code: "effort_unavailable", message: "This daemon's database has no per-seat effort choice (checked: nodes.effort_choice column)." };
    }
    const requested = this.lastRequestedEffort(seat.nodeId);
    const precedence = { decided: effortPrecedence.decided, detail: effortPrecedence.detail };

    let emitted: EffortReport["emitted"];
    let observed: EffortReport["observed"];
    const session = this.latestSession(seat.nodeId);
    const binding = this.sessionRegistry.getBindingForNode(seat.nodeId);
    const target = binding?.tmuxPane ?? binding?.tmuxSession ?? null;
    if (!session || TERMINAL_SESSION_STATUSES.has(session.status) || !target) {
      emitted = { state: "unknown", detail: "The seat has no running session, so no launch to read." };
      observed = { state: "not_verified", detail: "The seat has no running session." };
    } else if (runtime === "omp" || runtime === "omp-tui") {
      emitted = { state: "unknown", detail: "OMP effort is saved for the next managed continuation; launch argv has not been verified." };
      observed = { state: "not_verified", detail: runtime === "omp-tui" ? "Use /effort in OMP to inspect or change this live session's level." : "OMP RPC does not report the effort applied to the live turn." };
    } else if (runtime === "pi") {
      ({ emitted, observed } = await this.piEffort(seat.nodeId, session.session_name, saved));
    } else {
      const originalBinding = JSON.stringify(binding);
      const originalToken = this.sessionResumeToken(session.id);
      const originalGeneration = this.sessionRegistry.currentOccupantTenure(seat.nodeId)?.generationUuid;
      const originalNameGeneration = this.sessionRegistry.currentOccupantGenerationForSession(session.session_name);
      const launch = await readLaunchedEffort({ runtime, target, tmux: this.tmuxAdapter, listProcesses: this.listProcesses });
      if (!launch) {
        emitted = { state: "unknown", detail: `No single ${runtime === "claude-code" ? "Claude" : "Codex"} process could be read in the seat's pane.` };
        observed = { state: "not_verified", detail: "The running process could not be read, so no turn can be tied to its launch." };
      } else {
        const { process } = launch;
        if (!launch.emitted) {
          emitted = { state: "unknown", detail: "The running Codex's exact arguments could not be read, so its launch effort is unknown." };
          observed = { state: "not_verified", detail: "The running Codex's exact arguments could not be read, so no native turn can be tied to its launch." };
        } else {
          const { value } = launch.emitted;
          emitted = { state: "observed", value, pid: process.pid, startedAt: process.startedAt ?? null, matchesSaved: value === saved.effective };
          // Native effort is attributed only from the transcript of the conversation this process is on.
          const joined = await this.joinedTranscript(runtime, session, process);
          const native = "detail" in joined ? { state: "not_verified" as const, detail: joined.detail }
            : readNativeEffort(runtime, joined.path, process.startedAt ?? null);
          observed = native.state === "observed" ? { ...native, matchesEmitted: native.value === value } : native;
          // The async transcript lookup selects by name. A replacement can have the same thread
          // in another home, so recheck the original launch and registration before joining them.
          const after = await readLaunchedEffort({ runtime, target, tmux: this.tmuxAdapter, listProcesses: this.listProcesses });
          const current = this.latestSession(seat.nodeId);
          if (after?.fingerprint !== launch.fingerprint || current?.id !== session.id
            || current.session_name !== session.session_name || TERMINAL_SESSION_STATUSES.has(current.status)
            || this.sessionResumeToken(session.id) !== originalToken
            || JSON.stringify(this.sessionRegistry.getBindingForNode(seat.nodeId)) !== originalBinding
            || this.sessionRegistry.currentOccupantTenure(seat.nodeId)?.generationUuid !== originalGeneration
            || this.sessionRegistry.currentOccupantGenerationForSession(session.session_name) !== originalNameGeneration) {
            emitted = { state: "unknown", detail: "The seat or its native process changed while effort was read." };
            observed = { state: "not_verified", detail: "The launch and native turn could not be tied to the same current occupant." };
          }
        }
      }
    }
    return { ok: true, seat, runtime, requested, saved, emitted, observed, precedence, summary: effortSummary(saved, emitted, observed, runtime) };
  }

  /** A Pi seat's launch flag and native level, both from the identity-verified current runner: its
   *  own command line, and the newest assistant record of this launch in its own session file. */
  private async piEffort(nodeId: string, sessionName: string, saved: EffortResolution): Promise<Pick<EffortReport, "emitted" | "observed">> {
    if (!this.piRecords) {
      return {
        emitted: { state: "unknown", detail: "The seat's Pi runner can't be read here." },
        observed: { state: "not_verified", detail: "The seat's Pi runner can't be read here, so no turn can be tied to its launch." },
      };
    }
    let selection: Awaited<ReturnType<CurrentModelReader["currentPiRecord"]>>;
    try {
      selection = await this.piRecords.currentPiRecord(nodeId, sessionName);
    } catch {
      selection = { ok: false, reason: "the pane's processes could not be read" };
    }
    if (!selection.ok) {
      return {
        emitted: { state: "unknown", detail: `No verified Pi runner for this seat: ${selection.reason}.` },
        observed: { state: "not_verified", detail: `No verified Pi runner for this seat, so no turn can be tied to its launch: ${selection.reason}.` },
      };
    }
    const tokens = processArgv(selection.command);
    const flag = emittedEffortFromArgv("pi", tokens);
    const value = flag.flag === "present" ? flag.value : null;
    // ps joins argv with spaces: a bare word after the value may be the rest of a value with whitespace.
    // Scanned as emittedEffortFromArgv does, so a value is never taken for the flag.
    let after: string | undefined;
    for (let index = 1; index < tokens.length; index += 1) {
      if (tokens[index] === "--thinking") { after = tokens[index + 2]; index += 1; }
      else if (tokens[index]!.startsWith("--thinking=")) after = tokens[index + 1];
    }
    const emitted: EffortReport["emitted"] = value !== null && after !== undefined && !after.startsWith("--")
      ? { state: "unknown", detail: "The launch command's --thinking value can't be read unambiguously (it contains whitespace)." }
      // Compared with what the launch guard sends for the saved value, not the saved value itself.
      : { state: "observed", value, pid: selection.pid, startedAt: selection.startedAt, matchesSaved: value === (piThinkingValue(saved.effective) ?? null) };
    const read = selection.observation;
    if (!read.ok) return { emitted, observed: { state: "not_verified", detail: `No Pi turn from this launch can be read: ${read.reason}.` } };
    if (!read.thinkingLevel) {
      return { emitted, observed: { state: "not_verified", detail: "This Pi doesn't record the thinking level on its turns (Pi 0.99.0 and later do), so the level it ran at can't be shown." } };
    }
    // No flag sent: Pi's level comes from the model suffix or its default, so there is nothing to mismatch.
    return { emitted, observed: {
      state: "observed", value: read.thinkingLevel, at: read.observedAt ?? "unknown time", source: "Pi session (latest successful assistant turn; error and aborted turns are skipped)", outcome: "recorded",
      detail: "Pi recorded this level with the turn's request: the session's level after Pi's own cap, not proof the provider applied it.",
      ...(emitted.state === "observed" && value !== null ? { matchesEmitted: read.thinkingLevel === value } : {}),
    } };
  }

  private lastRequestedEffort(nodeId: string): EffortReport["requested"] {
    const row = this.db.prepare("SELECT payload, created_at FROM events WHERE node_id = ? AND type = 'node.effort_changed' ORDER BY seq DESC LIMIT 1")
      .get(nodeId) as { payload: string; created_at: string } | undefined;
    if (!row) return null;
    try {
      const payload = JSON.parse(row.payload) as { to?: string | null; reason?: string; operator?: string | null };
      return { value: payload.to ?? null, at: row.created_at, reason: payload.reason ?? "", operator: payload.operator ?? null };
    } catch {
      return null;
    }
  }

  /** The transcript of the conversation the observed process is on, or why that join can't be made.
   *  The recorded conversation (Codex: the session's resume token; Claude: the status sidecar's session)
   *  must be the one the process itself names, by argv or, for a Codex that names none, by its own logs. */
  private async joinedTranscript(runtime: "claude-code" | "codex", session: LatestSessionRow, process: { pid: number; command: string; argv?: string[] | null; startedAt?: string }):
    Promise<{ path: string | null } | { detail: string }> {
    if (!this.transcripts) return { detail: "The native transcript for this session isn't known to OpenRig." };
    const mismatch = "The process in the pane isn't on the conversation recorded for this seat (or its conversation couldn't be read), so no native turn can be attributed to it.";
    try {
      if (runtime === "codex") {
        const recorded = this.sessionResumeToken(session.id);
        if (!recorded) return { detail: "No Codex conversation is recorded for this session yet." };
        let own = codexProcessResumeToken(process) ?? undefined;
        if (own === undefined && process.startedAt) {
          const io = { ...defaultInPlaceRestartIo(), ...this.inPlaceRestartIo };
          const facts = await io.readProcess(process.pid);
          const home = facts?.env.CODEX_HOME || (facts?.env.HOME ? nodePath.join(facts.env.HOME, ".codex") : undefined);
          own = home ? await io.readThreadId(process.pid, process.startedAt, home) : undefined;
        }
        if (own !== recorded) return { detail: mismatch };
        return { path: await this.transcripts.readCodexTranscriptPathForSession(recorded, session.session_name) };
      }
      const sidecar = this.transcripts.readSidecar(session.session_name);
      if (!sidecar.ok) return { detail: "Claude's status sidecar for this session isn't available, so its transcript isn't known." };
      const recorded = sidecar.data.session_id ?? null;
      const own = claudeCommandSessionToken(process);
      // A resumed Claude can rotate to a new session id; the registry's recorded rotation from the
      // launched id to the sidecar's joins them too.
      const rotated = this.db.prepare("SELECT 1 FROM sessions WHERE id = ? AND resume_token = ? AND resume_rotated_from = ?")
        .get(session.id, recorded, own);
      if (!recorded || !own || (own !== recorded && !rotated)) return { detail: mismatch };
      return { path: sidecar.data.transcript_path ?? null };
    } catch {
      return { detail: mismatch };
    }
  }

  private readEffort(nodeId: string): EffortResolution | null {
    let row: { effort: string | null; effort_choice: string | null } | undefined;
    try {
      row = this.db.prepare("SELECT effort, effort_choice FROM nodes WHERE id = ?").get(nodeId) as typeof row;
    } catch {
      return null; // an older database without the columns
    }
    if (!row) return null;
    return resolveSeatEffort({ effort: row.effort, effortChoice: row.effort_choice });
  }

  /** Whether the seat's latest session is live now. Never a guess: an indeterminate probe is unknown. */
  private async runningState(nodeId: string): Promise<{ state: "yes" | "no" | "unknown"; detail?: string }> {
    const session = this.latestSession(nodeId);
    if (!session) return { state: "no", detail: "no session recorded" };
    if (TERMINAL_SESSION_STATUSES.has(session.status)) return { state: "no", detail: `latest session ${session.status}` };
    const binding = this.sessionRegistry.getBindingForNode(nodeId);
    if (seatProcessOwner(resolveSeatKind(binding?.attachmentType)) === "external") {
      return { state: "unknown", detail: "the attached external process is not managed by OpenRig" };
    }
    const probe = await this.probeLiveness(session.session_name, "running is reported as unknown");
    if ("code" in probe) return { state: "unknown", detail: probe.message };
    return probe.state === "present" ? { state: "yes" } : { state: "no", detail: "tmux session absent" };
  }

  async setPermissions(input: SeatSettingTarget & { mode?: string; rules?: unknown; autoMode?: unknown; denyInsteadOfPrompting?: unknown; deniedMcpServers?: unknown; codexPermissions?: unknown; codexProfile?: string; reason: string; actor: string }): Promise<
    | { ok: true; seat: SeatDescriptor; from: unknown; to: unknown; changed: boolean; effect: string; replaced?: unknown; observation?: unknown; advisories?: string[] }
    | SeatRefusal
  > {
    input = { ...input };
    const required = this.requireReason(input.reason);
    if (required) return required;
    if (!input.actor.trim()) return { ok: false, code: "permission_selection_refused", message: "Sender identity is required for permission audit." };
    const resolved = this.resolveSettingTarget(input);
    if ("code" in resolved) return resolved;
    const seat = this.describe(resolved);
    const runtime = resolved.entry.runtime ?? "unknown";
    const choices = [input.mode, input.rules, input.autoMode, input.denyInsteadOfPrompting, input.deniedMcpServers, input.codexPermissions, input.codexProfile].filter(value => value !== undefined).length;
    if (choices !== 1) return { ok: false, code: "permission_selection_refused", message: "Choose exactly one of mode, rules, auto mode, denyInsteadOfPrompting, denied MCP servers, codex permissions or codex profile." };
    if (input.autoMode !== undefined) return this.setClaudeAutoMode(seat, runtime, input.autoMode, input.actor.trim(), input.reason.trim());
    if (input.deniedMcpServers !== undefined) return this.setClaudeDeniedMcpServers(seat, runtime, input.deniedMcpServers, input.actor.trim(), input.reason.trim());
    if (input.codexPermissions !== undefined) return this.setCodexPermissions(seat, runtime, input.codexPermissions, resolved.entry.cwd ?? undefined, input.actor.trim(), input.reason.trim());
    if (input.codexProfile !== undefined) return this.setCodexProfile(seat, runtime, input.codexProfile, resolved.entry.cwd ?? undefined,
      input.actor.trim(), input.reason.trim(), input.nodeId !== undefined);
    if (input.denyInsteadOfPrompting !== undefined) return this.setClaudeDenyInsteadOfPrompting(seat, runtime, input.denyInsteadOfPrompting, input.actor.trim(), input.reason.trim());
    if (input.rules !== undefined) {
      if (runtime !== "claude-code") return { ok: false, code: "permission_selection_refused", message: "claude_permissions is only supported for claude-code seats." };
      try {
        const to = validateClaudePermissionRules(input.rules);
        let persisted: PersistedEvent | null = null;
        const result = this.db.transaction(() => {
          // Read the current record for the audit; malformed old bytes stay visible as such and can be repaired.
          const row = this.db.prepare("SELECT claude_permissions_json FROM nodes WHERE id = ? AND runtime = 'claude-code'").get(seat.nodeId) as { claude_permissions_json: string | null } | undefined;
          if (!row) throw new Error("Seat runtime changed; rules were not changed.");
          let from: unknown = null;
          try { from = readClaudePermissionRules(this.db, seat.nodeId) ?? null; }
          catch { from = { state: "invalid", stored: row.claude_permissions_json }; }
          const changed = JSON.stringify(from) !== JSON.stringify(to);
          if (changed) {
            this.db.prepare("UPDATE nodes SET claude_permissions_json = ? WHERE id = ?").run(JSON.stringify(to), seat.nodeId);
            persisted = this.eventBus.persistWithinTransaction({ type: "node.permission_rules_changed", rigId: seat.rigId,
              nodeId: seat.nodeId, from, to, actor: input.actor.trim(), reason: input.reason.trim(), effect: "future_launches_only" });
          }
          return { ok: true as const, seat, from, to, changed,
            effect: "Rules apply at the next separately authorized managed launch or resume. The current process, permission mode and history are unchanged. Older readers may ignore these rules; check rollback compatibility and preserve restrictions before downgrading."
              + (to.ask ? " An older OpenRig without ask rules refuses to launch a seat whose rules include ask. Before downgrading, record this seat's rules without ask with the same command; this audit keeps the asks." : "") };
        })();
        if (persisted) this.eventBus.notifySubscribers(persisted);
        return result;
      } catch (error) { return { ok: false, code: "permission_selection_refused", message: (error as Error).message }; }
    }
    const mode = input.mode!;
    try {
      const dynamic = runtime === "claude-code" && !["floor", "full_bypass", "inherit"].includes(mode);
      const managed = this.runtimeAdapters["claude-code"]?.claudeManagedLaunch;
      if (dynamic && !managed) await unresolvedClaudePermissionModes();
      const launch = dynamic ? await managed!.prepare({ nodeId: seat.nodeId, cwd: resolved.entry.cwd ?? undefined }, mode) : null;
      const to = mode === "inherit" ? null : dynamic ? { runtime: "claude-code" as const, mode: mode }
        : validateNativePermissionSelection(runtime, mode);
      const store = new NativePermissionStore(this.db);
      let persisted: PersistedEvent | null = null;
      const result = this.db.transaction(() => {
        if (dynamic && input.nodeId !== undefined) {
          // Claude preparation awaits; an exact node target must still belong to an active rig.
          const available = this.db.prepare(`SELECT 1 FROM nodes n JOIN rigs r ON r.id = n.rig_id
            WHERE n.id = ? AND r.archived_at IS NULL`).get(seat.nodeId);
          if (!available) return { ok: false as const, code: "seat_not_found" as const,
            message: `Node "${seat.nodeId}" no longer exists in an active rig.`, guidance: SEAT_LOOKUP_GUIDANCE };
        }
        launch?.assertCurrent();
        const currentRuntime = this.db.prepare("SELECT runtime FROM nodes WHERE id = ?").get(seat.nodeId) as { runtime: string } | undefined;
        if (currentRuntime?.runtime !== runtime) throw new Error("Seat runtime changed while checking native options; selection was not changed.");
        const from = store.read(seat.nodeId);
        // One explicit Codex choice: a mode replaces the seat's envelope, in this same write, and says so.
        const replaced = runtime === "codex" ? clearCodexMemberPermissions(this.db, seat.nodeId) : undefined;
        const changed = from?.runtime !== to?.runtime || from?.mode !== to?.mode || replaced !== undefined
          || (to !== null && isNewTeamAutoDefault(from));
        // A Codex re-selection is intent for its next rebuild, even when the saved value is
        // unchanged. Audit inherit too: a cleared selection has no row to carry its timestamp.
        if (changed || runtime === "codex") {
          store.write(seat.nodeId, to, input.actor.trim(), input.reason.trim());
          persisted = this.eventBus.persistWithinTransaction({ type: "node.permissions_changed", rigId: seat.rigId,
            nodeId: seat.nodeId, from, to, actor: input.actor.trim(), reason: input.reason.trim(), source: "seat_selection", effect: "future_launches_only",
            ...(replaced !== undefined ? { replaced: { codexPermissions: replaced } } : {}) });
        }
        return { ok: true as const, seat, from, to, changed, ...(replaced !== undefined ? { replaced: { codexPermissions: replaced } } : {}),
          effect: `${runtime === "claude-code" ? "Future managed launches, including a restore that resumes the conversation, use the saved Claude permission selection. An in-place restart (--keep-conversation, even with --restart-anyway) uses the launch-time arguments: permission flags apply again; with none, Claude's own resume decides the mode. A fresh launch starts a new conversation; preview it without changes: rig seat launch <seat> --fresh --plan." : "Future managed launches only."}${replaced !== undefined ? " This mode replaces the seat's Codex permission envelope." : ""} The current native process, history, permission rules and work posture are unchanged; no relaunch was requested.` };
      })();
      if (persisted) this.eventBus.notifySubscribers(persisted);
      return result;
    } catch (error) {
      return { ok: false, code: "permission_selection_refused", message: (error as Error).message };
    }
  }

  private setClaudeDenyInsteadOfPrompting(seat: SeatDescriptor, runtime: string, value: unknown, actor: string, reason: string):
    { ok: true; seat: SeatDescriptor; from: unknown; to: boolean | null; changed: boolean; effect: string } | SeatRefusal {
    if (runtime !== "claude-code") return { ok: false, code: "permission_selection_refused", message: "denyInsteadOfPrompting is only supported for claude-code seats." };
    if (value !== null && typeof value !== "boolean") return { ok: false, code: "permission_selection_refused", message: "denyInsteadOfPrompting: expected true, false or null (inherit)" };
    try {
      let persisted: PersistedEvent | null = null;
      const result = this.db.transaction(() => {
        const row = this.db.prepare("SELECT claude_deny_instead_of_prompting FROM nodes WHERE id=? AND runtime='claude-code'").get(seat.nodeId) as { claude_deny_instead_of_prompting: number | null } | undefined;
        if (!row) throw new Error("Seat runtime changed; prompt handling was not changed.");
        const raw = row.claude_deny_instead_of_prompting;
        const from = raw === null ? null : raw === 0 ? false : raw === 1 ? true : { state: "invalid", stored: raw };
        const changed = from !== value;
        if (changed) {
          this.db.prepare("UPDATE nodes SET claude_deny_instead_of_prompting=? WHERE id=?").run(value === null ? null : value ? 1 : 0, seat.nodeId);
          persisted = this.eventBus.persistWithinTransaction({ type: "node.claude_prompt_handling_changed", rigId: seat.rigId,
            nodeId: seat.nodeId, from, to: value, actor, reason, effect: "future_launches_only" });
        }
        return { ok: true as const, seat, from, to: value, changed,
          effect: "Saved for the next separately authorized managed launch; the running process, mode, rules and history are unchanged. Requires Claude 2.1.319+. False or inherit cannot cancel true in user, managed or authored --settings sources." };
      })();
      if (persisted) this.eventBus.notifySubscribers(persisted);
      return result;
    } catch (error) { return { ok: false, code: "permission_selection_refused", message: (error as Error).message }; }
  }

  /** Replaces the seat's Claude autoMode block, or clears it when `value` is null. */
  private setClaudeAutoMode(seat: SeatDescriptor, runtime: string, value: unknown, actor: string, reason: string):
    { ok: true; seat: SeatDescriptor; from: unknown; to: unknown; changed: boolean; effect: string; advisories: string[] } | SeatRefusal {
    if (runtime !== "claude-code") return { ok: false, code: "permission_selection_refused", message: "claude_auto_mode is only supported for claude-code seats." };
    try {
      const to = value === null ? null : validateClaudeAutoMode(value);
      let persisted: PersistedEvent | null = null;
      const result = this.db.transaction(() => {
        // Read the current record for the audit; malformed old bytes stay visible as such and are replaced.
        const row = this.db.prepare("SELECT claude_auto_mode_json FROM nodes WHERE id = ? AND runtime = 'claude-code'").get(seat.nodeId) as { claude_auto_mode_json: string | null } | undefined;
        if (!row) throw new Error("Seat runtime changed; the auto mode block was not changed.");
        let from: unknown = null;
        try { from = readClaudeAutoMode(this.db, seat.nodeId) ?? null; }
        catch { from = { state: "invalid", stored: row.claude_auto_mode_json }; }
        const changed = JSON.stringify(from) !== JSON.stringify(to);
        if (changed) {
          this.db.prepare("UPDATE nodes SET claude_auto_mode_json = ? WHERE id = ?").run(to === null ? null : JSON.stringify(to), seat.nodeId);
          persisted = this.eventBus.persistWithinTransaction({ type: "node.claude_auto_mode_changed", rigId: seat.rigId,
            nodeId: seat.nodeId, from, to, actor, reason, effect: "future_launches_only" });
        }
        return { ok: true as const, seat, from, to, changed, advisories: to === null ? [] : claudeAutoModeAdvisories(to),
          effect: `${to === null ? "Clearing this seat's block stops OpenRig passing one; your user and managed auto mode settings are unaffected and still apply." : "The block is added to the seat's launch settings beside your user and managed auto mode settings."} It applies at the next separately authorized managed launch or resume. The current process, permission mode and history are unchanged. Older readers may ignore it.` };
      })();
      if (persisted) this.eventBus.notifySubscribers(persisted);
      return result;
    } catch (error) { return { ok: false, code: "permission_selection_refused", message: (error as Error).message }; }
  }

  private setClaudeDeniedMcpServers(seat: SeatDescriptor, runtime: string, value: unknown, actor: string, reason: string):
    { ok: true; seat: SeatDescriptor; from: unknown; to: unknown; changed: boolean; effect: string; advisories: string[] } | SeatRefusal {
    if (runtime !== "claude-code") return { ok: false, code: "permission_selection_refused", message: "claude_denied_mcp_servers is only supported for claude-code seats." };
    try {
      const to = value === null ? null : validateClaudeDeniedMcpServers(value);
      let persisted: PersistedEvent | null = null;
      const result = this.db.transaction(() => {
        const row = this.db.prepare("SELECT claude_denied_mcp_servers_json, claude_mcp FROM nodes WHERE id = ? AND runtime = 'claude-code'").get(seat.nodeId) as { claude_denied_mcp_servers_json: string | null; claude_mcp: string | null } | undefined;
        if (!row) throw new Error("Seat runtime changed; denied MCP servers were not changed.");
        let from: unknown = null;
        try { from = readClaudeDeniedMcpServers(this.db, seat.nodeId) ?? null; }
        catch { from = { state: "invalid", stored: row.claude_denied_mcp_servers_json }; }
        const changed = JSON.stringify(from) !== JSON.stringify(to);
        if (changed) {
          this.db.prepare("UPDATE nodes SET claude_denied_mcp_servers_json = ? WHERE id = ?").run(to === null ? null : JSON.stringify(to), seat.nodeId);
          persisted = this.eventBus.persistWithinTransaction({ type: "node.claude_denied_mcp_servers_changed", rigId: seat.rigId,
            nodeId: seat.nodeId, from, to, actor, reason, effect: "future_launches_only" });
        }
        // \`rig spec validate\`'s words for the same combination.
        const advisories = to !== null && row.claude_mcp === "none" ? ["claude_mcp: none starts no MCP servers, so there is nothing to deny"] : [];
        return { ok: true as const, seat, from, to, changed, advisories,
          effect: "The saved list applies at the next managed launch or resume. The current process and permission mode are unchanged." };
      })();
      if (persisted) this.eventBus.notifySubscribers(persisted);
      return result;
    } catch (error) { return { ok: false, code: "permission_selection_refused", message: (error as Error).message }; }
  }

  /** A Codex seat's envelope: its explicit permission choice, which replaces a recorded mode in the same write. */
  private setCodexPermissions(seat: SeatDescriptor, runtime: string, value: unknown, cwd: string | undefined, actor: string, reason: string):
    { ok: true; seat: SeatDescriptor; from: unknown; to: unknown; changed: boolean; effect: string; replaced?: unknown; advisories?: string[] } | SeatRefusal {
    if (runtime !== "codex") return { ok: false, code: "permission_selection_refused", message: "codex_permissions is only supported for codex seats." };
    try {
      const to = validateCodexMemberPermissions(value);
      const store = new NativePermissionStore(this.db);
      let persisted: PersistedEvent | null = null;
      const result = this.db.transaction(() => {
        // Read the current record for the audit; malformed old bytes stay visible as such and are replaced.
        const row = this.db.prepare("SELECT codex_permissions_json, codex_config_profile FROM nodes WHERE id = ? AND runtime = 'codex'").get(seat.nodeId) as { codex_permissions_json: string | null; codex_config_profile: string | null } | undefined;
        if (!row) throw new Error("Seat runtime changed; the envelope was not changed.");
        let from: unknown = null;
        try { from = readCodexMemberPermissions(this.db, seat.nodeId) ?? null; }
        catch { from = { state: "invalid", stored: row.codex_permissions_json }; }
        let mode: unknown = null;
        try { mode = store.read(seat.nodeId); }
        catch { mode = { state: "invalid" }; }
        const replaced = mode ? { mode } : undefined;
        const changed = JSON.stringify(from) !== JSON.stringify(to) || replaced !== undefined;
        if (changed) {
          this.db.prepare("UPDATE nodes SET codex_permissions_json = ? WHERE id = ?").run(JSON.stringify(to), seat.nodeId);
          if (replaced) store.write(seat.nodeId, null, actor, reason);
          persisted = this.eventBus.persistWithinTransaction({ type: "node.codex_permissions_changed", rigId: seat.rigId,
            nodeId: seat.nodeId, from, to, ...(replaced ? { replaced } : {}), actor, reason, effect: "future_launches_only" });
        }
        return { ok: true as const, seat, from, to, changed, ...(replaced ? { replaced } : {}),
          effect: `The envelope applies at the next separately authorized managed launch or resume, ${"filesystem" in to ? "as explicit permission and approval flags, with native configuration conflicts refused and inconclusive checks reported as policy not verified." : "as explicit sandbox and approval flags that a profile or policy posture doesn't override."}${replaced ? " It replaces the seat's recorded permission mode." : ""} The current process and history are unchanged. Older readers may ignore it; check rollback compatibility and preserve restrictions before downgrading.` };
      })();
      if (persisted) this.eventBus.notifySubscribers(persisted);
      // The launch warning a spec preflight gives, so the setter hears now that the seat won't take its tasks.
      try {
        const gap = codexRigReach(to, { ...seatRigReachPaths(this.rigRepo.getEffectiveSeatEnv(seat.nodeId)), cwd });
        return gap ? { ...result, advisories: [codexRigReachWarning(seat.logicalId, gap)] } : result;
      } catch {
        // The selection was saved above. Advisory metadata must not turn that successful write into a refusal.
        return { ...result, advisories: ["Your permission selection was saved. Rig read coverage could not be checked; run rig whoami inside the seat after its next separately selected launch."] };
      }
    } catch (error) { return { ok: false, code: "permission_selection_refused", message: (error as Error).message }; }
  }

  /** A Codex seat's named profile. It doesn't replace a retained conversation's approval; an envelope does. The check
   *  speaks only for the config home this seat's launches use, and a real load failure keeps the previous profile. */
  private async setCodexProfile(seat: SeatDescriptor, runtime: string, value: string, cwd: string | undefined, actor: string, reason: string,
    exactNodeTarget: boolean):
    Promise<{ ok: true; seat: SeatDescriptor; from: unknown; to: unknown; changed: boolean; effect: string; observation?: unknown } | SeatRefusal> {
    if (runtime !== "codex") return { ok: false, code: "permission_selection_refused", message: "A Codex profile is only supported for codex seats." };
    const name = value.trim();
    const to = name === "inherit" ? null : name;
    if (to !== null && !/^[A-Za-z0-9_.-]+$/.test(to)) {
      return { ok: false, code: "permission_selection_refused", message: "A Codex profile name uses letters, digits, '.', '_' and '-'; use inherit to clear it." };
    }
    const observer = this.runtimeAdapters["codex"] as unknown as Partial<CodexProfileObserver> | undefined;
    // The check is evidence: if it fails unexpectedly, record that instead of failing the request.
    const checksProfile = to !== null && cwd && observer?.observeProfile;
    const observed = checksProfile
      ? await observer!.observeProfile!(to, cwd, seat.nodeId).catch((error: unknown) => ({ vantage: "unestablished" as const, home: null, file: "unverified" as const,
        load: "not_run" as const, detail: `The profile check couldn't run (${(error as Error).message}); each launch runs the native check.`, observedAt: new Date().toISOString() }))
      : undefined;
    if (observed?.load === "failed") {
      return { ok: false, code: "permission_selection_refused", message: `Codex profile not changed: ${observed.detail}` };
    }
    try {
      let persisted: PersistedEvent | null = null;
      const result = this.db.transaction(() => {
        if (exactNodeTarget && checksProfile) {
          const available = this.db.prepare(`SELECT 1 FROM nodes n JOIN rigs r ON r.id = n.rig_id
            WHERE n.id = ? AND r.archived_at IS NULL`).get(seat.nodeId);
          if (!available) return { ok: false as const, code: "seat_not_found" as const,
            message: `Node "${seat.nodeId}" no longer exists in an active rig.`, guidance: SEAT_LOOKUP_GUIDANCE };
        }
        const row = this.db.prepare("SELECT codex_config_profile FROM nodes WHERE id = ? AND runtime = 'codex'").get(seat.nodeId) as { codex_config_profile: string | null } | undefined;
        if (!row) throw new Error("Seat runtime changed; the profile was not changed.");
        const from = row.codex_config_profile;
        // Re-recording the same profile compares its bytes with the last recorded observation, in the same home.
        const last = this.db.prepare("SELECT payload FROM events WHERE node_id = ? AND type = 'node.codex_profile_changed' ORDER BY seq DESC LIMIT 1").get(seat.nodeId) as { payload: string } | undefined;
        const lastObserved = last ? (JSON.parse(last.payload) as { to?: string | null; observation?: { home?: string | null; sha256?: string; file?: string } }) : undefined;
        // Only two readings of the file (present or absent) compare; an unread or unverified one says nothing.
        const read = (file: string | undefined) => file === "present" || file === "absent";
        const fileChanged = observed?.vantage === "configured_codex_home" && lastObserved?.to === to && lastObserved.observation?.home === observed.home
          && read(lastObserved.observation.file) && read(observed.file)
          && (lastObserved.observation.file !== observed.file || lastObserved.observation.sha256 !== observed.sha256);
        const observation = observed ? { ...observed, ...(fileChanged ? { changedSinceRecorded: true } : {}) } : undefined;
        const changed = from !== to;
        if (changed || observation) {
          this.db.prepare("UPDATE nodes SET codex_config_profile = ? WHERE id = ?").run(to, seat.nodeId);
          persisted = this.eventBus.persistWithinTransaction({ type: "node.codex_profile_changed", rigId: seat.rigId,
            nodeId: seat.nodeId, from, to, ...(observation ? { observation } : {}), actor, reason, effect: "future_launches_only" });
        }
        return { ok: true as const, seat, from, to, changed, ...(observation ? { observation } : {}),
          effect: "The profile applies at the next separately authorized managed launch or resume. A retained conversation keeps its saved approval unless an envelope sets one. The current process and history are unchanged." };
      })();
      if (persisted) this.eventBus.notifySubscribers(persisted);
      return result;
    } catch (error) { return { ok: false, code: "permission_selection_refused", message: (error as Error).message }; }
  }

  /** `rig policy apply <name> --seat`: re-point an existing seat's own permission_policy. This writes
   *  the raw ref and the provenance the instantiator would persist for the same member ref; restore,
   *  resume and launches that read the seat's stored state use that provenance, while a launch from a
   *  spec that declares a policy re-applies the spec's. The ref is validated exactly as a spec
   *  member's is; the running process is untouched. */
  async setPolicy(input: SeatSettingTarget & { ref: string; reason: string; actor: string }): Promise<SetPolicyResult> {
    const required = this.requireReason(input.reason);
    if (required) return required;
    const invalid = validatePermissionPolicyRef(input.ref, "permission_policy");
    if (invalid) return { ok: false, code: "invalid_policy", message: invalid };
    const ref = input.ref;
    // Built-ins and `none` resolve from the ref alone; only a custom file reads its declaring directory.
    const attachment = resolvePermissionPolicyAttachment(ref, "", { readFile: () => { throw new Error("no declaring spec"); } });
    if (attachment.origin === "custom") {
      return {
        ok: false, code: "invalid_policy",
        message: `permission_policy: '${ref}' is a custom policy file, which resolves relative to the rig spec that declares it; a seat has no spec directory of its own.`,
        guidance: "Use builtin:<name> or none here, or declare the custom ref in the rig spec.",
      };
    }
    const resolved = this.resolveSettingTarget(input);
    if ("code" in resolved) return resolved;
    const seat = this.describe(resolved);
    if (resolved.entry.runtime === "terminal") {
      return { ok: false, code: "invalid_policy", message: "permission_policy: not valid on terminal members (a terminal node is not an agent seat)" };
    }

    const row = this.db.prepare("SELECT permission_policy FROM nodes WHERE id = ?").get(seat.nodeId) as { permission_policy: string | null } | undefined;
    const from = row?.permission_policy ?? null;
    const provenance = {
      origin: attachment.origin,
      resolvedTarget: attachment.resolvedTarget ?? null,
      declaringDir: attachment.declaringDir ?? null,
      launchPosture: attachment.launchPosture,
    };
    const before = this.rigRepo.getNodePolicyProvenance(seat.nodeId);
    const changed = from !== ref || !before || before.origin !== provenance.origin || before.resolvedTarget !== provenance.resolvedTarget
      || before.declaringDir !== provenance.declaringDir || before.launchPosture !== provenance.launchPosture;
    // Reaffirming the same Codex policy is also a deliberate choice for the next rebuild.
    if (changed || resolved.entry.runtime === "codex") {
      let persisted: PersistedEvent | null = null;
      this.db.transaction(() => {
        this.rigRepo.setNodePermissionPolicy(seat.nodeId, ref);
        this.rigRepo.setNodePolicyProvenance(seat.nodeId, provenance);
        persisted = this.eventBus.persistWithinTransaction({
          type: "node.policy_changed", rigId: seat.rigId, nodeId: seat.nodeId, logicalId: seat.logicalId,
          from, to: ref, launchPosture: attachment.launchPosture, reason: input.reason.trim(), operator: input.actor.trim(),
        });
      })();
      if (persisted) this.eventBus.notifySubscribers(persisted);
    }
    let selection = false;
    // An unreadable selection refuses the launch by itself (NativePermissionStore.read); nothing to add here.
    try {
      const saved = new NativePermissionStore(this.db).read(seat.nodeId);
      selection = saved !== null && !isNewTeamAutoDefault(saved);
    } catch { /* see above */ }
    const effect = "Restore, resume and launches that read this seat's stored state use this policy, unless an explicit native selection (rig seat set-permissions) takes precedence. "
      + "`rig up <rig name>` uses it; a launch from a spec that declares a policy replaces it with the spec's policy, which later restores then use. "
      + "The running process and the rig spec file are unchanged; nothing was restarted."
      + (selection ? " This seat has an explicit native permission selection, so that selection takes precedence at launch." : "");
    return { ok: true, seat, from, to: ref, launchPosture: attachment.launchPosture, changed, effect };
  }

  /** Read the current node and latest session without changing seat state. */
  stopPrecondition(seatRef: string): { contract: "seat-stop.v1"; expected: StopPrecondition } | SeatRefusal {
    const resolved = this.resolveSeat(seatRef);
    if ("code" in resolved) return resolved;
    return { contract: "seat-stop.v1", expected: { nodeId: resolved.nodeId, sessionId: this.latestSession(resolved.nodeId)?.id ?? null } };
  }

  /** Stop one managed seat; an explicit expected tuple activates strict identity checks. `recheck` (in-process only, with
   *  `expected`) is the caller's own refusal, run at the final step before each effect, after the liveness probe.
   *  `retryable` (in-process only, with `expected`; a seat pool's own stop) puts this stop's request back after a failure
   *  proven to have had no effect also when the session was already exited, so the caller can try again.
   *  `recordBeforeFirstStart: false` (in-process only; a seat pool's own stop) records no stop for a seat that has never
   *  started: the seat is refused as before (`no_session`, or `session_not_live` for a session already gone), because a
   *  pool's `drained` phase is its own hold and that record would hold the agent down after the pool brings it back. */
  async stopSeat(input: {
    seatRef: string; reason: string; operator?: string | null; expected?: unknown; recheck?: (phase?: StopEffectPhase) => SeatRefusal | null;
    /** In-process only, with `expected`: the caller's awaited check before each effect (beside `recheck`). */
    recheckBeforeEffect?: (phase?: StopEffectPhase) => Promise<SeatRefusal | null>; retryable?: boolean;
    recordBeforeFirstStart?: boolean; stopScopes?: boolean;
  }): Promise<StopSeatResult> {
    const required = this.requireReason(input.reason);
    if (required) return required;
    if ("expected" in input) {
      if (!validStopPrecondition(input.expected)) return { ok: false, code: "invalid_stop_precondition", message: "expected must contain a nonempty nodeId and a nonempty sessionId or null." };
      return this.stopSeatChecked(input, input.expected);
    }
    const resolved = this.resolveSeat(input.seatRef);
    if ("code" in resolved) return resolved;
    const guard = this.tmuxAdapter.deliveryGuard;
    if (guard && !guard.ownsLifecycle(resolved.nodeId)) {
      return guard.lifecycle([resolved.nodeId], () => this.stopSeat(input));
    }
    const seat = this.describe(resolved);

    const session = this.latestSession(resolved.nodeId);
    if (!session) {
      if (input.recordBeforeFirstStart === false) {
        return { ok: false, code: "no_session", message: `Seat "${input.seatRef}" has no session to stop (checked: latest sessions row for node ${seat.logicalId}).` };
      }
      return this.recordStopBeforeFirstStart(seat, input.reason, input.operator, input.stopScopes);
    }
    if (session.origin === "claimed") {
      return this.earlierHandoverRefusal(resolved.nodeId, session, "stop refuses to kill it") ?? {
        ok: false,
        code: "claimed_session",
        message: `Session "${session.session_name}" was adopted (origin=claimed), not launched by OpenRig — stop refuses to kill it.`,
        guidance: this.claimedRoutes(seat, session.session_name),
      };
    }

    // Wave-2 fix round 1 (r1 row 9baac99f): consume the CLASSIFIED probe, never the
    // collapsed hasSession view — a transport blip is INDETERMINATE, not absence
    // (KI-5.3-8 fabricated-absence class, destructive direction).
    const probed = await this.probeLiveness(session.session_name, "stop refuses rather than kill blind");
    if ("code" in probed) return probed;
    if (probed.state === "absent") {
      if (this.holdsKeepAliveSeatDown(resolved.nodeId, session)) {
        return { ...this.recordKeepAliveSeatDown(resolved, session, input.reason, input.operator),
          ...(input.stopScopes ? { scopeStop: this.absentSeatScopeReport() } : {}) };
      }
      // No session of this seat ever reached ready, and none is current: the seat has never started.
      if (input.recordBeforeFirstStart !== false && neverStarted(this.db, resolved.nodeId)) {
        return this.recordStopBeforeFirstStart(seat, input.reason, input.operator, input.stopScopes);
      }
      if (input.stopScopes) return this.alreadyAbsentSeat(seat, session);
      return {
        ok: false,
        code: "session_not_live",
        message: `Session "${session.session_name}" is absent in tmux (checked: tmux has-session, POSITIVE absence evidence) — there is nothing to stop.`,
        guidance: "A dead seat with stale records is returned to launchable with: rig seat clean",
      };
    }

    return this.stopOfPassedName(resolved, session, input.reason, input.operator, undefined, input.stopScopes)
      ?? this.stopManagedTmuxSeat(resolved, session, input.reason, input.operator, true, undefined, input.stopScopes);
  }

  /** The seat's last session name can have passed to another seat. The terminal under it is then that seat's: a kill by
   *  name would end it, and its OpenRig marker would pass, being read for whichever seat holds the name. So nothing is
   *  killed; a keep_alive seat still records its stop, its own session being gone. Null when the name hasn't passed.
   *  The owner is the one the kill would resolve, whatever its session's status: a detached or exited seat keeps its
   *  binding and can still have its terminal. */
  private stopOfPassedName(
    resolved: ResolvedSeat,
    session: LatestSessionRow,
    reason: string,
    operator: string | null | undefined,
    selection?: () => SeatRefusal | null,
    stopScopes?: boolean,
  ): StopSeatResult | null {
    const owner = resolveGuardTarget(this.db, session.session_name);
    if (!owner || owner.nodeId === resolved.nodeId) return null;
    // A node or pane id that reads as the name counts too, the kill reaching that seat all the same. An owner matched
    // by its derived address alone doesn't: that is the seat's own spelling, as a replacement generation shares it.
    const holder = this.db.prepare(`SELECT replace(n.logical_id, '.', '-') || '@' || r.name AS address
      FROM nodes n JOIN rigs r ON r.id = n.rig_id LEFT JOIN bindings b ON b.node_id = n.id
      WHERE n.id = ? AND ? IN (n.id, n.logical_id, b.tmux_session, b.tmux_pane)`)
      .get(owner.nodeId, session.session_name) as { address: string } | undefined;
    if (!holder) return null;
    const taken = `"${session.session_name}", the name this seat last ran under, is now held by ${holder.address}, so that terminal isn't this seat's.`;
    if (this.holdsKeepAliveSeatDown(resolved.nodeId, session)) {
      const recorded = this.recordKeepAliveSeatDown(resolved, session, reason, operator, selection,
        { message: `${taken} It was left running. The seat declares keep_alive, so the stop is recorded and the seat is now held down until it is started again.` });
      return recorded.ok && stopScopes ? { ...recorded, scopeStop: { state: "not_scoped",
        message: "This seat's last session name belongs to another seat; no scope was stopped." } } : recorded;
    }
    return { ok: false, code: "session_not_live", message: `${taken} There is nothing of this seat's to stop.` };
  }

  /** Hold the existing lifecycle lease from selection validation through terminal and DB effects. */
  private async stopSeatChecked(
    input: { seatRef: string; reason: string; operator?: string | null; recheck?: (phase?: StopEffectPhase) => SeatRefusal | null;
      recheckBeforeEffect?: (phase?: StopEffectPhase) => Promise<SeatRefusal | null>; retryable?: boolean;
      recordBeforeFirstStart?: boolean; stopScopes?: boolean }, expected: StopPrecondition,
  ): Promise<StopSeatResult> {
    const guard = this.tmuxAdapter.deliveryGuard;
    if (!guard) return { ok: false, code: "guard_unavailable", message: "Checked stop requires the delivery guard." };
    const selection = (): SeatRefusal | null => {
      const current = this.resolveSeat(input.seatRef);
      if ("code" in current || current.nodeId !== expected.nodeId || (this.latestSession(current.nodeId)?.id ?? null) !== expected.sessionId) {
        return { ok: false, code: "selection_changed", message: "The selected seat or latest session changed; review the stop precondition again." };
      }
      return null;
    };
    const initial = selection();
    if (initial) return initial;
    if (expected.sessionId === null && input.recordBeforeFirstStart === false) {
      return { ok: false, code: "no_session", message: "The selected seat has no session to stop." };
    }
    // The caller's own refusal, read after the lease and the probe, like the live stop's: a stop it withdrew isn't recorded.
    const recordIfStillWanted = (seat: SeatDescriptor): StopSeatResult =>
      input.recheck?.() ?? this.recordStopBeforeFirstStart(seat, input.reason, input.operator, input.stopScopes);
    try {
      return await guard.lifecycle([expected.nodeId], async () => {
        const stale = selection();
        if (stale) return stale;
        // The selection still names a seat with no session: there is no occupant to end, so only the stop is recorded.
        if (expected.sessionId === null) {
          const current = this.resolveSeat(input.seatRef);
          if ("code" in current) return { ok: false, code: "selection_changed", message: "The selected seat changed." };
          return recordIfStillWanted(this.describe(current));
        }
        guard.checkInput(expected.nodeId);
        const resolved = this.resolveSeat(input.seatRef);
        if ("code" in resolved) return { ok: false, code: "selection_changed", message: "The selected seat changed." };
        const seat = this.describe(resolved);
        const session = this.latestSession(resolved.nodeId)!;
        if (session.origin === "claimed") return this.earlierHandoverRefusal(resolved.nodeId, session, "stop refuses to kill it") ?? { ok: false, code: "claimed_session", message: `Session "${session.session_name}" was adopted (origin=claimed), not launched by OpenRig — stop refuses to kill it.`, guidance: this.claimedRoutes(seat, session.session_name) };
        const probed = await this.probeLiveness(session.session_name, "stop refuses rather than kill blind");
        if ("code" in probed) return probed;
        const afterProbe = selection();
        if (afterProbe) return afterProbe;
        guard.checkInput(resolved.nodeId);
        if (probed.state === "absent") {
          if (this.holdsKeepAliveSeatDown(resolved.nodeId, session)) {
            return { ...this.recordKeepAliveSeatDown(resolved, session, input.reason, input.operator, selection),
              ...(input.stopScopes ? { scopeStop: this.absentSeatScopeReport() } : {}) };
          }
          if (input.recordBeforeFirstStart !== false && neverStarted(this.db, resolved.nodeId)) return recordIfStillWanted(seat);
          if (input.stopScopes) return input.recheck?.() ?? this.alreadyAbsentSeat(seat, session);
          return { ok: false, code: "session_not_live", message: `Session "${session.session_name}" is absent in tmux; there is nothing to stop.`, guidance: "A dead seat with stale records is returned to launchable with: rig seat clean" };
        }
        const passed = this.stopOfPassedName(resolved, session, input.reason, input.operator, selection, input.stopScopes);
        if (passed) return passed;
        const recheck = input.recheck;
        return this.stopManagedTmuxSeat(resolved, session, input.reason, input.operator, true,
          { selection, guard, ...(recheck || input.recheckBeforeEffect ? { prove: async (phase?: StopEffectPhase) => (await input.recheckBeforeEffect?.(phase)) ?? recheck?.(phase) ?? null } : {}),
            ...(recheck ? { finalCheck: recheck } : {}), ...(input.recheckBeforeEffect ? { finalProof: input.recheckBeforeEffect } : {}),
            ...(input.retryable ? { retryable: true } : {}) }, input.stopScopes);
      });
    } catch (error) {
      const code = (error as { code?: string }).code;
      return { ok: false, code: code === "guard_target_changed" || code === "guard_target_unknown" ? "selection_changed"
        : code === "typing_guard_enabled" || code === "draft_aware_lifecycle" ? "typing_guard_enabled" : "tmux_probe_failed",
      message: (error as Error).message };
    }
  }

  private absentSeatScopeReport(): SeatScopeStopReport {
    return { state: "not_scoped", message: "No running process; an old or previously failed scope cannot be rediscovered." };
  }

  private alreadyAbsentSeat(seat: SeatDescriptor, session: LatestSessionRow): StopSeatResult {
    return { ok: true, seat, sessionName: session.session_name, sessionId: session.id, alreadyDown: true,
      scopeStop: this.absentSeatScopeReport(), message: `Session "${session.session_name}" is already absent; no stop was recorded.` };
  }

  /** A seat that has never started has no occupant for a stop to end. The stop is recorded, so
   *  restore, `rig start` and queued work leave the seat down until it's started explicitly. Nothing is killed, and a
   *  missing session row says nothing about processes OpenRig didn't record. A repeated stop keeps the first record. */
  private recordStopBeforeFirstStart(seat: SeatDescriptor, reason: string, operator?: string | null, stopScopes?: boolean): StopSeatResult {
    const recorded = recordStopBeforeStart(this.db, seat.nodeId, reason.trim(), operator ?? null);
    if (!recorded) return { ok: false, code: "no_session", message: `Seat "${seat.logicalId}" has no session to stop, and this database has no record for a stop before a seat's first start.` };
    return { ok: true, seat, sessionName: null, sessionId: null, beforeFirstStart: true, ...(recorded.alreadyRecorded ? { alreadyRecorded: true as const } : {}),
      ...(stopScopes ? { scopeStop: { state: "not_scoped" as const, message: "No managed process has started; no scope was stopped." } } : {}),
      message: `${recorded.alreadyRecorded ? `Stop already recorded at ${recorded.stop.recordedAt}` : "Stop recorded"}: `
        + "no managed session of this seat has started, so no process was stopped. Restore, rig start and queued work leave it down. "
        + `Start it with: rig launch ${seat.rigName} ${seat.logicalId}` };
  }

  async cleanSeat(input: { seatRef: string; reason: string; operator?: string | null }): Promise<CleanSeatResult> {
    const required = this.requireReason(input.reason);
    if (required) return required;
    const resolved = this.resolveSeat(input.seatRef);
    if ("code" in resolved) return resolved;
    const guard = this.tmuxAdapter.deliveryGuard;
    if (guard && !guard.ownsLifecycle(resolved.nodeId)) {
      return guard.lifecycle([resolved.nodeId], () => this.cleanSeat(input));
    }
    const seat = this.describe(resolved);

    const binding = this.sessionRegistry.getBindingForNode(resolved.nodeId);
    const nonTerminal = (this.db.prepare(
      "SELECT id, session_name, status, origin FROM sessions WHERE node_id = ? ORDER BY id",
    ).all(resolved.nodeId) as LatestSessionRow[])
      .filter((s) => !TERMINAL_SESSION_STATUSES.has(s.status));

    // Fix r2-F3 (row 30045f39): clean MUTATES every non-terminal session row, so
    // its safety checks must cover exactly that set — probing only the newest row
    // fabricates safety for the others (older-live/newer-dead under canonical-name
    // churn). Every row that would be touched is checked for adopted origin and
    // probed for POSITIVE absence (r1 discipline); the binding's own tmux session
    // is probed too when it names a session no row carries.
    const mutationTargets = nonTerminal;
    for (const row of mutationTargets) {
      if (row.origin === "claimed") {
        return this.earlierHandoverRefusal(resolved.nodeId, row, "clean refuses to touch adopted state") ?? {
          ok: false,
          code: "claimed_session",
          message: `Session "${row.session_name}" was adopted (origin=claimed) — clean refuses to touch adopted state.`,
          guidance: "Release an adopted session with: rig unclaim",
        };
      }
    }
    const probeNames = [...new Set([
      ...mutationTargets.map((s) => s.session_name),
      ...(binding?.tmuxSession ? [binding.tmuxSession] : []),
    ])];
    for (const name of probeNames) {
      const probed = await this.probeLiveness(name, "clean refuses rather than clear state under a possibly-live seat");
      if ("code" in probed) return probed;
      if (probed.state === "present") {
        const latest = this.latestSession(resolved.nodeId);
        return {
          ok: false,
          code: "session_live",
          message: `Session "${name}" is alive in tmux (checked: tmux has-session, against EVERY session row clean would mutate) — clean only operates on dead seats.`,
          guidance: latest?.session_name === name && latest.origin !== "claimed"
            ? "Stop a live seat first with: rig seat stop"
            : `Check that session (rig capture -- ${shellQuote(name)}) and end it yourself if it is no longer needed, then retry; rig seat stop targets the seat's latest session, not a selected historical session.`,
        };
      }
    }
    const session = this.latestSession(resolved.nodeId);

    if (!binding && nonTerminal.length === 0) {
      return {
        ok: false,
        code: "nothing_to_clean",
        message: `Seat "${input.seatRef}" is already clean (checked: no binding row for the node, and no session rows outside terminal statuses ${[...TERMINAL_SESSION_STATUSES].join("/")}).`,
      };
    }

    const sessionsExited: string[] = [];
    let persisted: PersistedEvent | null = null;
    const tx = this.db.transaction(() => {
      for (const row of nonTerminal) {
        // #2940: each row was just proven gone, so a stop still pending on it (a daemon lost mid-stop) is confirmed;
        // left pending on an exited row, nothing would look at it again.
        if (this.stopStillRequested(row.id)) this.sessionRegistry.markIntentionallyStopped(row.id);
        else this.sessionRegistry.updateStatus(row.id, "exited");
        sessionsExited.push(row.session_name);
      }
      this.sessionRegistry.clearBinding(resolved.nodeId);
      persisted = this.eventBus.persistWithinTransaction({
        type: "session.cleaned",
        rigId: seat.rigId,
        nodeId: seat.nodeId,
        sessionName: session?.session_name ?? null,
        reason: input.reason.trim(),
        operator: input.operator ?? null,
        actions: { sessionsExited, bindingCleared: binding !== null },
      });
    });
    tx();
    this.tmuxAdapter.deliveryGuard?.rebindLifecycle(resolved.nodeId);
    if (persisted) this.eventBus.notifySubscribers(persisted);

    return { ok: true, seat, actions: { sessionsExited, bindingCleared: binding !== null } };
  }

  /** Finish context delivery to the same fresh or forked occupant after its native gate.
   * This never launches a process or replays an uncertain/finished delivery.
   */
  async continueStartup(seatRef: string, options?: { afterSignIn: { sessionId: string; eventSeq: number } }) {
    const resolved = this.resolveSeat(seatRef);
    if ("code" in resolved) return resolved;
    const guard = this.tmuxAdapter.deliveryGuard;
    const run = async () => {
      const result = await this.continueStartupUnchecked(seatRef, options?.afterSignIn);
      if (options?.afterSignIn && !result.ok) this.recordStartupStillOwed(resolved.nodeId, options.afterSignIn, result.message);
      return result;
    };
    return guard ? guard.lifecycle([resolved.nodeId], run) : run();
  }

  private async continueStartupUnchecked(seatRef: string, afterSignIn?: { sessionId: string; eventSeq: number }) {
    const resolved = this.resolveSeat(seatRef);
    if ("code" in resolved) return resolved;
    const seat = this.describe(resolved);
    const node = this.rigRepo.getRig(seat.rigId)?.nodes.find((n) => n.id === seat.nodeId);
    const session = this.latestSession(seat.nodeId);
    const binding = this.sessionRegistry.getBindingForNode(seat.nodeId);
    const pending = session && this.startupOrchestrator?.pendingStartupContext(seat.nodeId, session.id);
    if (!node || !session || !binding?.tmuxSession || !this.startupOrchestrator
      || !pending) {
      return { ok: false as const, code: "continuation_unavailable", message: "No verified pending startup-context delivery exists for this occupant. Refresh to inspect its actual state." };
    }
    // Explicit continue keeps its existing contract. A poll must also match the original failed launch and must not
    // undo clear-attention: that is how an operator who already supplied the context stops the automatic retry.
    let cancellationObserved = false;
    const automaticCancelled = () => {
      if (!afterSignIn || cancellationObserved) return cancellationObserved;
      try {
        cancellationObserved = !!this.db.prepare(
          "SELECT 1 FROM events WHERE node_id=? AND type='seat.attention_cleared' AND seq>? LIMIT 1"
        ).get(node.id, pending.signinContinuation?.cancellationAfterSeq ?? pending.eventSeq);
      } catch (error) {
        // Unreadable is not a clear. Keep delivering under the idle/empty-box checks, and retain a clear once seen.
        console.warn(`[startup] Could not read startup cancellation for ${session.session_name}; no cancellation confirmed: ${error instanceof Error ? error.message : String(error)}`);
      }
      return cancellationObserved;
    };
    const automaticStillCurrent = () => {
      const current = this.latestSession(node.id);
      const live = this.sessionRegistry.getBindingForNode(node.id);
      const original = pending.signinContinuation;
      return !!afterSignIn && pending.mode === "fresh" && !!original
        && current?.id === afterSignIn.sessionId && (current.startup_status === "attention_required" || current.startup_status === "failed")
        && pending.eventSeq === afterSignIn.eventSeq
        && this.startupOrchestrator?.pendingStartupContext(node.id, session.id)?.eventSeq === afterSignIn.eventSeq
        && this.sessionRegistry.currentOccupantTenure(node.id)?.generationUuid === original.generationUuid
        && live?.id === original.bindingId && live.tmuxSession === original.tmuxSession && live.tmuxPane === original.tmuxPane
        && !automaticCancelled();
    };
    if (afterSignIn && !automaticStillCurrent()) return { ok: false as const, code: "continuation_unavailable",
      message: "The original sign-in failure, occupant and terminal binding are not all current, or attention was cleared manually." };
    const pane = await observeSolePane(this.tmuxAdapter, binding.tmuxSession);
    if (!pane.ok || pane.pane !== binding.tmuxPane) return { ok: false as const, code: "binding_changed", message: "The managed terminal binding changed; context was not delivered." };
    const adapter = seatAdapter(this.runtimeAdapters, node.runtime, session.community_harness);
    if (!adapter) return { ok: false as const, code: "runtime_adapter_missing", message: "The configured runtime adapter is unavailable." };
    const generation = node.runtime === "claude-code" ? this.sessionRegistry.currentOccupantTenure(node.id)?.generationUuid : undefined;
    const currentBinding = { ...binding, cwd: node.cwd ?? ".", ...(generation ? { launchGeneration: generation } : {}) };
    const evidence = node.runtime === "claude-code" ? this.sessionRegistry.claudeReadinessOptions(session.id) : undefined;
    const ready = evidence
      ? await adapter.checkReady(currentBinding, evidence)
      : await adapter.checkReady(currentBinding);
    if (!ready.ready) return { ok: false as const, code: "attention_required", message: ready.reason ?? "Resolve the native prerequisite first." };
    const checkAutomaticInput = async (): Promise<string | undefined> => {
      const transport = this.startupTransport;
      if (!transport) return "The terminal's idle and input-box checks are unavailable.";
      const idle = () => transport.waitUntilIdle(session.session_name, 5000, undefined, { singleObservation: true, readinessFromPaneOnly: true });
      try {
        const first = await idle();
        if (!first.ok) return first.error;
        const box = await transport.claudeComposerEmpty(session.session_name);
        if (!box.empty) return box.detail;
        const last = await idle();
        if (!last.ok) return last.error;
      } catch {
        return "The terminal's idle or input-box observation failed.";
      }
    };
    if (afterSignIn) {
      const reason = await checkAutomaticInput();
      if (reason) return { ok: false as const, code: "attention_required", message: reason };
      if (!automaticStillCurrent()) return { ok: false as const, code: "continuation_unavailable", message: "Startup or its terminal binding changed while checking the input box." };
    }
    const startup = this.readStartupContext(node.id, node.cwd ?? ".");
    if (!startup.ok) return startup.refusal;
    if (startup.context.runtime !== node.runtime) return { ok: false as const, code: "startup_context_runtime_mismatch", message: "The saved startup context belongs to a different runtime." };
    // Recheck after the asynchronous native observation; startNode immediately
    // records pending before its first await, consuming the retained permission.
    if (this.latestSession(node.id)?.id !== session.id || this.sessionRegistry.getBindingForNode(node.id)?.tmuxPane !== pane.pane
      || (generation && this.sessionRegistry.currentOccupantTenure(node.id)?.generationUuid !== generation)
      || !this.stillPending(node.id, session.id, pending)) return { ok: false as const, code: "continuation_unavailable", message: "Startup changed during the readiness check. Refresh." };
    // #4547: a Claude conversation already loaded the file it was launched with; one pinned there when the rig's
    // setting changed keeps that file and its pin.
    const claudePin = node.runtime === "claude-code" ? readNodeStartupSnapshot(this.db, node.id)?.guidanceFile : undefined;
    const result = await this.startupOrchestrator.startNode({
      rigId: seat.rigId, nodeId: node.id, sessionId: session.id,
      // #3245: the continuation delivers to the launch's running Claude, so it keeps the setting that launch read (an event
      // from before it was recorded has none; it's read here then).
      claudeSideload: pending.claudeSideload ?? claudeSideloadEnabled(),
      binding: { ...currentBinding, model: node.model ?? undefined, effort: resolveSeatEffort(node).effective ?? undefined, advisor: node.advisor ?? undefined, codexConfigProfile: node.codexConfigProfile ?? undefined,
        ...(claudePin ? { guidanceFile: claudePin, claudeManagedBlockFile: nodePath.basename(claudePin) as ClaudeManagedBlockFile } : {}),
        // #875: the launch already carried this seat's guidance as developer instructions; keep that, and write no AGENTS.md.
        ...(pending.mode === "fresh" && pending.guidanceLaunchInstructions ? { guidanceFile: null, guidanceLaunchInstructions: true } : {}) },
      adapter, plan: startup.context.plan, resolvedStartupFiles: startup.context.resolvedStartupFiles,
      ...(afterSignIn && pending.signinContinuation ? { automaticContinuation: {
        original: pending.signinContinuation,
        cancelled: automaticCancelled,
        beforePaste: async (targetPane: string) => {
          if (targetPane !== binding.tmuxPane) throw new Error("The terminal binding changed before startup input.");
          const reason = await checkAutomaticInput();
          // startNode has written its own pending event by now; the original failure/status predicate no longer fits.
          if (automaticCancelled()) throw new Error("Attention was cleared manually; automatic startup retry is stopped");
          if (reason) throw new Error(reason);
        },
      } } : {}),
      startupActions: startup.context.startupActions, isRestore: pending.mode === "fork" && pending.isRestore,
      sessionName: session.session_name, skipHarnessLaunch: true, continueFreshStartup: pending.mode === "fresh", includeDurableObligations: true, allowFreshFallback: false,
      ...(pending.mode === "fork" ? { forkSource: { kind: "native_id" as const, value: pending.parentToken } } : {}),
      // The earlier session's recap the first attempt held without typing: this continuation types it once.
      ...(pending.mode === "fresh" && pending.predecessorRecap ? { predecessorRecap: pending.predecessorRecap } : {}),
    });
    return { ...result, message: result.ok ? "Configured context delivered to the existing conversation." : result.errors.join("; ") };
  }

  /** Keep the existing startup failure as the single pending record, with the action instead of an obsolete login alarm. */
  private recordStartupStillOwed(nodeId: string, expected: { sessionId: string; eventSeq: number }, reason: string): void {
    const session = this.latestSession(nodeId);
    if (session?.id !== expected.sessionId || !["failed", "attention_required"].includes(session.startup_status ?? "")) return;
    const row = this.db.prepare("SELECT seq,payload FROM events WHERE node_id=? AND type IN ('node.startup_pending','node.startup_ready','node.startup_failed') ORDER BY seq DESC LIMIT 1").get(nodeId) as { seq: number; payload: string } | undefined;
    if (row?.seq !== expected.eventSeq) return;
    const event = JSON.parse(row.payload);
    if (event.type !== "node.startup_failed" || event.sessionId !== expected.sessionId || !event.freshContextPending) return;
    // The newest event guards freshness; cancellation still starts at the original sign-in failure.
    const cancellationAfterSeq = event.signinContinuation?.cancellationAfterSeq ?? row.seq;
    if (this.db.prepare("SELECT 1 FROM events WHERE node_id=? AND type='seat.attention_cleared' AND seq>? LIMIT 1").get(nodeId, cancellationAfterSeq)) return;
    const error = `Automatic startup delivery is waiting: ${reason} The startup context is still owed. Inspect the terminal; when it is ready and its input box is empty, run:\nrig seat continue ${shellQuote(session.session_name)}\nIf you already supplied the context by hand, stop automatic retry with: rig seat clear-attention ${shellQuote(session.session_name)} --reason "startup context supplied by hand".`;
    if (event.error !== error) this.eventBus.emit({ ...event, error,
      ...(event.signinContinuation ? { signinContinuation: { ...event.signinContinuation, cancellationAfterSeq } } : {}) });
  }

  /**
   * Resolve a seat snapshot into current launch settings and persisted startup context.
   * Return a refusal for stale seats, unavailable services, or runtime/context mismatch.
   * Reads only: callers receive no reservation or launch guarantee. Execution repeats
   * this resolution under its lifecycle lock rather than trusting an earlier plan.
   */
  private resolveFreshLaunch(resolved: ResolvedSeat, seatRef: string) {
    const seat = this.describe(resolved);
    const rig = this.rigRepo.getRig(seat.rigId);
    const node = rig?.nodes.find((candidate) => candidate.id === seat.nodeId);
    if (!rig || !node) {
      return { ok: false as const, code: "seat_not_found" as const, message: `Seat "${seatRef}" no longer exists.`, guidance: SEAT_LOOKUP_GUIDANCE };
    }
    if (!this.nodeLauncher || !this.startupOrchestrator) {
      return { ok: false as const, code: "launch_unavailable" as const, message: "Fresh-launch services are unavailable in this daemon." };
    }

    const startup = this.readStartupContext(node.id, node.cwd ?? ".");
    if (!startup.ok) return startup.refusal;
    if (!node.runtime || startup.context.runtime !== node.runtime) {
      return {
        ok: false as const,
        code: "startup_context_runtime_mismatch" as const,
        message: `Persisted startup context runtime '${startup.context.runtime}' does not match current node runtime '${node.runtime ?? "missing"}'.`,
      };
    }
    // The harness the seat was last launched for, even when a newer session lost the selection (#4047: a restore launch
    // that couldn't tell the harness left a bare shell's row on top), so this fresh launch is how such a seat recovers.
    const adapter = seatAdapter(this.runtimeAdapters, node.runtime, seatRecordedCommunityHarness(this.db, node.id));
    if (!adapter) {
      return {
        ok: false as const,
        code: "runtime_adapter_missing" as const,
        message: `No runtime adapter is available for '${node.runtime}'.`,
      };
    }

    const canonicalSessionName = deriveCanonicalFromEntry(resolved.entry)
      ?? deriveSessionName(seat.rigName, seat.logicalId);
    return { ok: true as const, resolved, seat, rig, node, adapter, startup: startup.context, canonicalSessionName, nodeLauncher: this.nodeLauncher, startupOrchestrator: this.startupOrchestrator };
  }

  /**
   * Validate an observed canonical collision against current managed rows and binding.
   * `stop` authorizes only this matching occupant; it cannot authorize adopted or
   * mismatched sessions. Return its session row or a refusal, including unknown pane
   * observations, without stopping, repairing, or starting a tmux server.
   */
  /** Whether the context found before the native check is still owed. A fork continuation needs the exact
   *  same pending event: its child is verified against that attempt. A fresh continuation keeps main's
   *  check (fresh context still pending for this occupant), so another pending event doesn't refuse it. */
  private stillPending(nodeId: string, sessionId: string, pending: PendingStartupContext): boolean {
    const now = this.startupOrchestrator?.pendingStartupContext(nodeId, sessionId);
    return pending.mode === "fork" ? now?.eventSeq === pending.eventSeq : now?.mode === "fresh";
  }

  private async validateFreshCollision(resolved: ResolvedSeat, canonicalSessionName: string, stop: boolean): Promise<LatestSessionRow | SeatRefusal> {
    const currentSession = this.latestSession(resolved.nodeId);
    const currentBinding = this.sessionRegistry.getBindingForNode(resolved.nodeId);
    const currentManaged = currentSession !== null
      && !TERMINAL_SESSION_STATUSES.has(currentSession.status)
      && currentSession.origin !== "claimed"
      && currentSession.session_name === canonicalSessionName
      && currentBinding?.tmuxSession === canonicalSessionName;
    if (!currentManaged) {
      return {
        ok: false,
        code: "unmanaged_session_collision",
        message: `Canonical tmux session "${canonicalSessionName}" exists but is not owned by this seat's current managed rows; refusing to overwrite it.`,
        guidance: "If you released this session with rig unclaim, end that underlying tmux session, including any remaining shell, "
          + "then launch again. Closing only its viewing window doesn't end the session.",
      };
    }
    if (!stop && !await this.holdsUnstartedShell(resolved.nodeId, currentSession!.id, currentBinding?.tmuxPane)) {
      return {
        ok: false,
        code: "session_live",
        message: `Seat "${canonicalSessionName}" is live; fresh launch refuses without --stop.`,
        guidance: "Re-run with --stop to end exactly this managed occupant, or use rig handover to carry context.",
      };
    }
    const observedPane = await observeSolePane(this.tmuxAdapter, canonicalSessionName);
    if (!observedPane.ok && observedPane.code === "tmux_unavailable") {
      return {
        ok: false,
        code: "tmux_probe_failed",
        message: `${observedPane.detail}; fresh launch refuses rather than kill without live occupant identity.`,
      };
    }
    if (!observedPane.ok || observedPane.pane !== currentBinding?.tmuxPane) {
      return {
        ok: false,
        code: "unmanaged_session_collision",
        message: `Canonical tmux session "${canonicalSessionName}" is live, but its pane does not match this seat's current managed binding; refusing to stop it.`,
      };
    }
    return currentSession!;
  }

  /** The seat's current session holds no conversation: it's still the seat's latest session, its startup failed with the
   *  harness gone and the pane left as a shell (a launch's readiness saw it return to a proven idle shell, or restore
   *  marked it), and the pane is still nothing but that shell now, with no process under it. A fresh launch replaces such
   *  a shell without --stop; a harness started there since, even suspended or in the background, keeps the refusal. */
  private async holdsUnstartedShell(nodeId: string, sessionId: string, pane: string | null | undefined): Promise<boolean> {
    return this.unstartedShellMarked(nodeId, sessionId) && !!pane && await verifyPaneEmptyShell({ target: pane,
      tmux: this.tmuxAdapter, ...(this.listProcesses ? { listProcesses: this.listProcesses } : {}) });
  }

  /** The recorded half of `holdsUnstartedShell`, readable at a stop's effect boundary: no newer startup event or session. */
  private unstartedShellMarked(nodeId: string, sessionId: string): boolean {
    if (this.latestSession(nodeId)?.id !== sessionId) return false;
    const failure = getLatestStartupFailedEvent(this.db, nodeId, sessionId);
    return failure?.readinessCode === "returned_to_shell" || failure?.stage === "harness_not_started";
  }

  /**
   * Check historical rows/bindings that clean would touch, excluding the canonical name.
   * Read-only tmux probes reject adopted, live, or unreadable historical occupants
   * before any stop. Null means no historical blocker was observed; the caller must
   * still validate the canonical occupant and recheck absence before launching.
   */
  private async validateFreshHistory(seat: SeatDescriptor, canonicalSessionName: string, seatRef: string): Promise<SeatRefusal | null> {
    const nodeId = seat.nodeId;
    const rows = this.nonTerminalSessions(nodeId);
    const claimed = rows.find(row => row.origin === "claimed");
    if (claimed) {
      const externalCli = seatProcessOwner(resolveSeatKind(this.sessionRegistry.getBindingForNode(nodeId)?.attachmentType)) === "external";
      return {
        ok: false, code: "claimed_session",
        message: `Seat "${seatRef}" has an adopted/operator-owned occupant; fresh launch refuses even with --stop.`,
        guidance: `Release it with rig unclaim ${shellQuote(claimed.session_name)} (its process keeps running), `
          + (externalCli
            ? "end that process and close its terminal, then launch fresh."
            : `end that process and the underlying tmux session, including any remaining shell, then launch fresh. ${VIEWER_LEAVES_IT} ${rigDownLeavesIt(seat.rigName)}`),
      };
    }
    const binding = this.sessionRegistry.getBindingForNode(nodeId);
    const names = new Set([...rows.map(row => row.session_name), ...(binding?.tmuxSession ? [binding.tmuxSession] : [])]);
    for (const name of names) {
      if (name === canonicalSessionName) continue;
      const probe = await this.probeLiveness(name, "fresh launch refuses while historical occupant state is unknown");
      if ("code" in probe) return probe;
      if (probe.state === "present") return {
        ok: false, code: "session_live",
        message: `Historical session "${name}" is still live; fresh launch refuses to change this seat.`,
        guidance: "rig seat stop targets the seat's latest session, not a selected historical session; it may stop the current occupant instead.",
      };
    }
    return null;
  }

  /**
   * Snapshot one seat's proposed fresh launch; `fresh` is mandatory and `stop` is intent.
   * No lifecycle lock, repair, material projection, native launch or persistent write
   * is entered. Siblings are listed as unchanged; no seat is reserved by the result.
   * Known blockers set launchable=false; unknown tmux yields null; an unverifiable file
   * only warns (complete=false), as launch does.
   * Unreadable tmux remains incomplete, never readiness. No launch command is built.
   * Errors are reduced to safe codes;
   * startup text, credentials and process output are not included in the response.
   */
  /** The earlier session a fresh launch's recap would come from: the seat's newest session with a recorded Claude Code or
   *  Codex native id, and whether its record is still in the seat's runtime home. */
  private freshRecapSource(nodeId: string): { nativeId: string; runtime: "claude-code" | "codex"; record: string } | { unavailable: string } {
    const row = this.db.prepare(
      "SELECT resume_type, resume_token, agent_app FROM sessions WHERE node_id = ? AND resume_token IS NOT NULL AND resume_token != '' ORDER BY created_at DESC, rowid DESC LIMIT 1",
    ).get(nodeId) as { resume_type: string | null; resume_token: string; agent_app: string | null } | undefined;
    if (!row) return { unavailable: "no earlier session of this seat has a recorded native id" };
    const runtime = runtimeOfRow(row.resume_type, row.agent_app);
    if (runtime !== "claude-code" && runtime !== "codex") return { unavailable: `a ${runtime ?? "unknown"} session's record isn't read for a recap` };
    const record = seatNativeRecord(this.db, nodeId, runtime, row.resume_token);
    if (record === "absent") return { unavailable: "the earlier session's record is no longer in the seat's runtime home" };
    if (record === "unknown") return { unavailable: "the earlier session's record couldn't be looked for" };
    return { nativeId: row.resume_token, runtime, record };
  }

  /** Read only the required inputs this fresh delivery consumes. Saved files already include inherited layers and
   * culture, reanchored to the running install. This neither repairs the recipe nor projects a runtime environment. */
  private freshStartupFileChecks(startup: ParsedStartupContext, adapter: RuntimeAdapter): FreshStartupFileCheck[] {
    if (adapter.runtime === "terminal") return [];
    if (adapter instanceof CommunityHarnessRuntimeAdapter && !adapter.environment && !adapter.firstInput()) return [];
    const takesFilesystem = !(adapter instanceof CommunityHarnessRuntimeAdapter) || !!adapter.environment;
    const checks: FreshStartupFileCheck[] = [];
    for (const file of startup.resolvedStartupFiles) {
      if (!file.required || !file.appliesOn.includes("fresh_start") || isSeatSkillsBootstrapLine(file)) continue;
      // Ordinary community harnesses ignore filesystem delivery; send_text can still enter their initial prompt.
      if (!takesFilesystem && file.deliveryHint !== "auto" && file.deliveryHint !== "send_text") continue;
      let fd: number | undefined;
      try {
        // Leave directories and special sources unopened: opening a FIFO can release its one-shot writer, and an
        // unreadable directory fails open with EACCES instead of EISDIR.
        const type = fs.statSync(file.absolutePath);
        if (type.isDirectory()) throw Object.assign(new Error("Startup input is a directory"), { code: "EISDIR" });
        if (!type.isFile()) throw new Error("Startup input is not a regular file");
        // Still use non-blocking open and inspect that target in case it changed after stat.
        fd = fs.openSync(file.absolutePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
        const stat = fs.fstatSync(fd);
        if (stat.isDirectory()) throw Object.assign(new Error("Startup input is a directory"), { code: "EISDIR" });
        if (!stat.isFile()) throw new Error("Startup input is not a regular file");
        // Bound the probe read so large startup files never stall the event loop, while still proving readability
        // after open and supplying the prefix resolveConcreteHint inspects (`# SKILL`).
        const probe = Buffer.allocUnsafe(64);
        let bytesRead = 0;
        while (bytesRead < probe.length) {
          const n = fs.readSync(fd, probe, bytesRead, probe.length - bytesRead, bytesRead);
          if (n === 0) break;
          bytesRead += n;
        }
        const prefix = probe.subarray(0, bytesRead).toString("utf8");
        if (!takesFilesystem && file.deliveryHint === "auto" && resolveConcreteHint(file.path, prefix, file.orientation) !== "send_text") continue;
        checks.push({ path: file.path, status: "readable" });
      } catch (error) {
        // Partition legacy auto files as delivery does when its safe read fails.
        if (!takesFilesystem && file.deliveryHint === "auto" && resolveConcreteHint(file.path, "", file.orientation) !== "send_text") continue;
        const missing = error !== null && typeof error === "object" && "code" in error
          && (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "EISDIR");
        checks.push({ path: file.path, status: missing ? "missing" : "unknown" });
      } finally {
        // A close failure must not replace the availability result.
        try { if (fd !== undefined) fs.closeSync(fd); } catch { /* Keep the file's result. */ }
      }
    }
    return checks;
  }

  private freshStartupFileRefusal(checks: FreshStartupFileCheck[]): SeatRefusal | null {
    const file = checks.find(file => file.status === "missing");
    return file ? { ok: false, code: "startup_file_missing",
      message: `Required startup file "${file.path}" is missing or is a directory. Restore the file, or start the team from its current spec.` } : null;
  }

  async planFresh(input: { seatRef: string; fresh: boolean; stop?: boolean }) {
    const refusal = (error: SeatRefusal) => ({
      ...error, planOnly: true as const, complete: error.code !== "tmux_probe_failed", launchable: false as const,
      // Parser/probe errors can embed persisted startup content or process output.
      message: `Fresh launch preview refused: ${error.code}.`,
    });
    if (!input.fresh) return refusal({ ok: false, code: "fresh_required", message: "--plan requires --fresh." });
    const resolved = this.resolveSeat(input.seatRef);
    if ("code" in resolved) return refusal(resolved);
    const prepared = this.resolveFreshLaunch(resolved, input.seatRef);
    if ("code" in prepared) return refusal(prepared);
    const { seat, rig, node, adapter, startup, canonicalSessionName } = prepared;
    const blockers: Array<{ code: string; message: string; guidance?: string }> = [];
    const warnings = ["Snapshot only; execution resolves and validates again. Native readiness is not checked."];
    let complete = true;
    let unknownTmux = false;
    const fileChecks = this.freshStartupFileChecks(startup, adapter);
    for (const file of fileChecks) {
      if (file.status === "missing") blockers.push({ code: "startup_file_missing", message: `Required startup file "${file.path}" is missing or is a directory. Restore the file, or start the team from its current spec.` });
      if (file.status === "unknown") {
        complete = false;
        warnings.push(`Required startup file "${file.path}" could not be verified; its availability is unknown.`);
      }
    }
    if (preferenceHoldsLifecycle(this.tmuxAdapter.deliveryGuard?.preference(node.id))) blockers.push({ code: "typing_guard_enabled", message: "Typing protection blocks lifecycle operations for this seat." });
    const held = prepared.nodeLauncher.hostHoldRefusal(rig.rig.name);
    if (held) blockers.push({ code: held.code, message: held.message });
    const record = (error: SeatRefusal) => {
      if (error.code === "tmux_probe_failed") {
        complete = false;
        unknownTmux = true;
        warnings.push("tmux state is unknown; no server was started and no occupant was changed.");
      } else if (error.code === "claimed_session" || error.code === "session_live") {
        blockers.push({ code: error.code, message: error.message, guidance: error.guidance });
      } else blockers.push({ code: error.code, message: `Fresh launch would be refused: ${error.code}.` });
    };
    const history = await this.validateFreshHistory(seat, canonicalSessionName, input.seatRef);
    if (history) record(history);
    const probe = await this.probeLiveness(canonicalSessionName, "preview does not repair tmux");
    const currentOccupant = "code" in probe ? "unknown" : probe.state;
    let stopRequired: boolean | null = currentOccupant === "absent" ? false : null;
    let owned = false;
    let unstartedShell = false;
    if ("code" in probe) record(probe);
    else if (probe.state === "present") {
      // Check ownership even without --stop; presence alone is not permission to stop.
      const collision = await this.validateFreshCollision(resolved, canonicalSessionName, true);
      if ("code" in collision) record(collision);
      else {
        owned = true;
        unstartedShell = await this.holdsUnstartedShell(resolved.nodeId, collision.id,
          this.sessionRegistry.getBindingForNode(resolved.nodeId)?.tmuxPane);
        stopRequired = !unstartedShell;
        if (unstartedShell) warnings.push(UNSTARTED_SHELL_REPLACED);
        else if (!input.stop) blockers.push({ code: "session_live", message: "A live managed occupant requires --stop." });
      }
    }
    const launchable = blockers.length > 0 ? false : unknownTmux ? null : true;
    const siblings = rig.nodes.filter(n => n.id !== node.id).map(n => ({
      logicalId: n.logicalId, sessionName: n.binding?.tmuxSession ?? null, effect: "unchanged" as const,
    }));
    return {
      ok: true as const, planOnly: true as const, complete, launchable, seat,
      sessionName: canonicalSessionName, currentOccupant,
      stopRequired, wouldStop: blockers.length > 0 ? false : unknownTmux ? null : owned && (input.stop === true || unstartedShell),
      blockers, warnings, siblings,
      // OPR.0.7.0.9: what this seat's launch passes of its own additions (null when none).
      launchAdditions: node.runtime === "claude-code"
        ? seatLaunchAdditionsReport(seatSkillPaths({ rigId: seat.rigId, logicalId: node.logicalId, storageKey: node.seatStorageKey, runtime: "claude-code" })) : null,
      startup: { fileChecks, projectionCount: startup.plan.entries.length,
        fileCount: startup.resolvedStartupFiles.filter(f => f.appliesOn.includes("fresh_start")).length,
        actionCount: startup.startupActions.filter(a => a.appliesOn.includes("fresh_start")).length },
      // What `recap: true` would give this launch: the earlier session's recap, read from its record. Its presence says
      // this daemon takes `recap`.
      recap: (() => { const source = this.freshRecapSource(node.id); return "unavailable" in source
        ? { available: false as const, reason: source.unavailable } : { available: true as const, runtime: source.runtime }; })(),
    };
  }

  /**
   * Execute a fresh replacement of exactly one seat, requiring fresh intent and reason.
   * Resolve configuration again under the lifecycle lock, reject unsafe historical or
   * canonical occupants, and require positive absence before creating a new occupant.
   * Unlike planFresh this mutates lifecycle/startup state; an earlier preview grants
   * no authority to skip validation. Sibling seats are never included in the operation.
   */
  async launchFresh(input: {
    seatRef: string;
    fresh: boolean;
    reason: string;
    stop?: boolean;
    operator?: string | null;
    /** Give the new session the recap of the seat's earlier session, read from its record. A fresh session stays fresh. */
    recap?: boolean;
  }): Promise<LaunchFreshResult> {
    const required = this.requireReason(input.reason);
    if (required) return required;
    if (input.fresh !== true) {
      return {
        ok: false,
        code: "fresh_required",
        message: "Explicit fresh launch requires fresh=true (--fresh); no continuity mode is inferred.",
      };
    }
    const resolved = this.resolveSeat(input.seatRef);
    if ("code" in resolved) return resolved;
    const guard = this.tmuxAdapter.deliveryGuard;
    if (guard && !guard.ownsLifecycle(resolved.nodeId)) {
      return guard.lifecycle([resolved.nodeId], () => this.launchFresh(input));
    }
    const prepared = this.resolveFreshLaunch(resolved, input.seatRef);
    if ("code" in prepared) return prepared;
    const { seat, node, adapter, startup, canonicalSessionName, nodeLauncher, startupOrchestrator } = prepared;
    try { nodeLauncher.finishPendingSeatRename(node.id); }
    catch (error) { return { ok: false, code: "launch_failed", message: `Seat path move is unfinished; nothing launched: ${String(error)}` }; }
    const viewWarnings: string[] = [];
    const checkStartupFiles = () => {
      const checks = this.freshStartupFileChecks(startup, adapter);
      for (const file of checks) {
        if (file.status !== "unknown") continue;
        const warning = `Required startup file "${file.path}" could not be verified; proceeding with startup delivery.`;
        if (!viewWarnings.includes(warning)) viewWarnings.push(warning);
      }
      return this.freshStartupFileRefusal(checks);
    };
    const startupFileRefusal = checkStartupFiles();
    if (startupFileRefusal) return startupFileRefusal;
    // Chosen before the new session's row exists, so it's always an earlier session.
    const recapSource = input.recap === true ? this.freshRecapSource(node.id) : null;
    const recapWarnings = recapSource && "unavailable" in recapSource ? [`No earlier-session recap: ${recapSource.unavailable}.`] : [];
    const historyRefusal = await this.validateFreshHistory(seat, canonicalSessionName, input.seatRef);
    if (historyRefusal) return historyRefusal;
    // #3253: an explicit fresh launch that can't get the seat's limit says so before anything is probed, stopped,
    // cleaned or superseded, for a running seat and a stopped one alike (a stop or clean followed by a refused launch
    // would leave the seat with no process, or its history retired for nothing).
    // The machine's own hold (host-hold.ts), before anything is probed, stopped, cleaned or superseded: a held machine
    // keeps the seat it has rather than losing it to a replacement that can't start.
    const held = nodeLauncher.hostHoldRefusal(prepared.rig.rig.name);
    if (held) return { ...held, message: `Nothing was stopped or cleaned: ${held.message}` };
    const limits = await this.tmuxAdapter.seatProcessLimitsRecoveryPlan?.(resolved.nodeId);
    if (limits) {
      return { ok: false, code: `process_limits_${limits.kind}`,
        message: `Nothing was stopped or cleaned: process_limits is set for this seat, but ${problemText(limits)}.` +
          (limits.retryable ? " This may be temporary: retry." : ""),
        retryable: limits.retryable, processLimits: processLimitsProblem(limits) };
    }
    const retiringRows = this.nonTerminalSessions(node.id);
    // Detached is terminal for process cleanup, but remains a reboot candidate.
    // A deliberate fresh launch must retire that prior history as well.
    const supersededSessionIds = (this.db.prepare(
      "SELECT id FROM sessions WHERE node_id = ? AND status NOT IN ('superseded', 'exited')",
    ).all(node.id) as Array<{ id: string }>).map((row) => row.id);
    const retiringGeneration = this.sessionRegistry.currentOccupantTenure(node.id)?.generationUuid ?? null;

    // #3395: a fresh launch of an existing seat starts from its stored settings: a stored pool block that can't be used
    // is reported once, from the node.
    viewWarnings.push(...storedPoolAdvisories(node.logicalId, this.rigRepo.getNodePool(node.id)));
    const canonicalSeen: { probe?: SessionProbe } = {};
    let canonicalProbe = await this.probeLiveness(
      canonicalSessionName,
      "fresh launch refuses rather than overwrite a possibly-live canonical session",
      (probe) => { canonicalSeen.probe = probe; },
    );
    // `rig seat stop` persists an exited row after killing its managed session.
    // When that was the last tmux session, tmux exits too, so the next classified
    // probe sees unavailable transport instead of positive absence. Reopen an
    // empty server only when the persisted state proves this seat's managed
    // occupant was deliberately stopped and no other managed row remains live.
    // `rig unclaim` is as deliberate for an adopted session: it marks the row
    // detached and clears the binding, and the person ends the process and its
    // tmux session, which can be the server's last session too.
    // The probe below still decides absence; a recreated session or failed
    // transport remains a refusal.
    if ("code" in canonicalProbe) {
      const latest = this.latestSession(node.id);
      const hasCurrentBinding = this.sessionRegistry.getBindingForNode(node.id) !== null;
      const released = latest?.status === "detached" && latest.origin === "claimed";
      const stoppedManagedOccupant = latest !== null
        && latest.session_name === canonicalSessionName
        && ((latest.status === "exited" && latest.origin !== "claimed") || released)
        && !hasCurrentBinding
        && this.nonTerminalSessions(node.id).length === 0;
      // A host restart ends tmux with every seat in it, and the daemon's boot reconcile marks those managed sessions
      // detached while keeping their bindings. Nothing was stopped on purpose, so a missing socket file alone isn't
      // absence: a server may still run after losing it. Reopen an empty server for that row only on positive
      // evidence that the seat's recorded process has ended (recordedProcessEnded: a census; hidden pids, evidence older
      // than this session and evidence that changed while the census ran count as unknown); unknown keeps the refusal. Its binding stays for the stale-row clean
      // below, which proves absence again on the reopened server. Limit: only the last recorded process is proven; a
      // replacement no poll ever saw, followed by a lost socket, is outside this proof.
      const detachedManaged = latest !== null
        && latest.session_name === canonicalSessionName
        && latest.status === "detached" && latest.origin !== "claimed"
        && this.nonTerminalSessions(node.id).length === 0;
      const table = stoppedManagedOccupant && released ? this.readProcesses().catch(() => null) : null;
      const detachedUnstopped = detachedManaged && !stoppedManagedOccupant;
      // Begun when first asked, so after recordedProcessEnded has read the evidence it tests.
      let census: Promise<ProcessTableCensus | null> | undefined;
      const readCensus = () => census ??= this.readProcessCensus().catch(() => null);
      const session = { nodeId: node.id, sessionName: canonicalSessionName };
      const detachedEnded = detachedUnstopped
        && await recordedProcessEnded(this.db, { ...session, createdAt: latest?.created_at }, readCensus);
      const processes = () => table ?? readCensus().then((read) => read ? read.rows : null);
      // #3435 follow-up: tmux says "no server running on <socket>" when its socket file is there and nothing listens on
      // it, as after `tmux kill-server`, exit-empty or a killed server. No seat runs on that server, so a fresh launch
      // reopens it whatever the row's state, unless the seat's recorded process is known to still run. A missing socket
      // file ("error connecting to <socket> (No such file or directory)") keeps the checks above.
      const staleSocket = canonicalSeen.probe !== undefined && probeShowsNoServer(canonicalSeen.probe);
      // Unclaim doesn't end the process. While the released (or detached) session's recorded process still runs, its
      // server may only have lost its socket: a server started there would read the session absent and launch a second
      // occupant beside it. So keep the refusal, as the reconciler keeps such a session (the same evidence).
      const stillRuns = table || staleSocket || (detachedUnstopped && !detachedEnded)
        ? await recordedProcessStillRunning(this.db, session, processes) : null;
      if (stillRuns) {
        return {
          ...canonicalProbe,
          guidance: `This seat's ${released ? "released " : detachedManaged ? "detached " : ""}session last ran as process ${stillRuns.pid}, which is still running, so it may be `
            + "on a tmux server this daemon can't reach. End that process, then launch again.",
        };
      }
      if (detachedUnstopped && !detachedEnded && !staleSocket) {
        return {
          ...canonicalProbe,
          guidance: "This seat's detached session has no proof its recorded process ended (no process evidence for it since "
            + "this session began, process evidence recorded while the process table was read, a recorded process hidden "
            + "from this daemon, or the process table can't be read), so a "
            + "server that only lost its socket can't be ruled out. Start the "
            + "terminal server once the seat is known to be gone, then launch again.",
        };
      }
      if (stoppedManagedOccupant || detachedEnded || staleSocket) {
        let failed: string | undefined;
        try {
          const restored = await this.tmuxAdapter.startServer();
          if (restored.ok) {
            canonicalProbe = await this.probeLiveness(
              canonicalSessionName,
              "fresh launch refuses rather than overwrite a possibly-live canonical session",
            );
          } else {
            failed = restored.message;
          }
        } catch (error) {
          // Keep the original classified refusal when the transport cannot be
          // restored; never translate a failed start into absence.
          failed = error instanceof Error ? error.message : String(error);
        }
        if (failed !== undefined && "code" in canonicalProbe) {
          return { ...canonicalProbe, guidance: `Reopening the terminal server failed (${failed}), so nothing was launched. `
            + "Check tmux and its socket, then launch again." };
        }
      } else {
        const missingSocket = canonicalSeen.probe?.state === "transport_unavailable"
          && /\(No such file or directory\)/.test(canonicalSeen.probe.cause);
        return { ...canonicalProbe, guidance: "A reopen of the terminal server wasn't tried: " + (missingSocket
          ? "the socket file is missing, and a server may still run after losing it, while this seat's session wasn't "
            + "stopped, released, or detached with its recorded process proven ended. Start the terminal server once the "
            + "seat is known to be gone, then launch again."
          : "tmux's answer doesn't show that its server is gone.") };
      }
    }
    if ("code" in canonicalProbe) return canonicalProbe;
    if (canonicalProbe.state === "present") {
      const currentSession = await this.validateFreshCollision(resolved, canonicalSessionName, input.stop === true);
      if ("code" in currentSession) return currentSession;
      // Without --stop, validation passed only for a pane that held just a shell. The pane observation since may have
      // seen a start, so prove it again right before the stop, and have the stop re-read the record at its effect.
      let shellOnly: { selection: () => SeatRefusal | null; guard: NonNullable<TmuxAdapter["deliveryGuard"]>;
        prove: () => Promise<SeatRefusal | null> } | undefined;
      if (input.stop !== true) {
        if (!await this.holdsUnstartedShell(node.id, currentSession.id, this.sessionRegistry.getBindingForNode(node.id)?.tmuxPane)) {
          return { ok: false, code: "session_live", message: `Seat "${canonicalSessionName}" is live; fresh launch refuses without --stop.`,
            guidance: "Its pane no longer holds only a failed start's shell. Re-run with --stop to end exactly this managed occupant." };
        }
        viewWarnings.push(UNSTARTED_SHELL_REPLACED);
        // At each effect, after the adapter's own reads: the pane's processes are observed again, then the record re-read.
        const guard = this.tmuxAdapter.deliveryGuard;
        const changed = (what: string): SeatRefusal => ({ ok: false, code: "selection_changed", message: `${what}, so the pane of `
          + `"${canonicalSessionName}" may no longer hold only a shell; the session wasn't killed. Re-run with --stop to end `
          + "exactly this managed occupant." });
        if (guard) shellOnly = { guard,
          prove: async () => {
            const pane = this.sessionRegistry.getBindingForNode(node.id)?.tmuxPane;
            return pane && await verifyPaneEmptyShell({ target: pane, tmux: this.tmuxAdapter,
              ...(this.listProcesses ? { listProcesses: this.listProcesses } : {}) })
              ? null : changed("Right before the stop, its shell had a process under it or couldn't be observed");
          },
          selection: () => this.unstartedShellMarked(node.id, currentSession.id) ? null
            : changed("A startup event or a newer session arrived before the stop") };
      }
      const stopped = await this.stopManagedTmuxSeat(
        resolved,
        currentSession,
        input.reason,
        input.operator,
        false,
        shellOnly,
        undefined,
        checkStartupFiles,
      );
      if (!stopped.ok) return stopped;
      // Older open views still attach once. Keep recovery guidance for those
      // views and replacements that outlast the new tile command's wait.
      const view = shellQuote(`rig:${seat.rigName}`);
      viewWarnings.push(`Replacing the tmux session for "${canonicalSessionName}" detaches its open terminal clients. New tiles wait up to 30 seconds for the same seat; for older views or a tile that closes, close and reopen the view: rig terminal open ${view} --window (Herdr or tmux), or rig terminal open ${view} --provider cmux.`);
      // Stopping the server's last session ends tmux's server, and every probe
      // below would then be transport_unavailable, never absence. Restore an
      // empty server (no session is invented; a no-op while the server is up)
      // so they get a positive answer. The classified probes still decide.
      await this.tmuxAdapter.startServer();
    }

    // Reuse clean's exhaustive, positive-absence gate for stale/history rows.
    const remaining = this.nonTerminalSessions(node.id);
    const binding = this.sessionRegistry.getBindingForNode(node.id);
    if (remaining.length > 0 || binding !== null) {
      const cleaned = await this.cleanSeat({
        seatRef: canonicalSessionName,
        reason: input.reason,
        operator: input.operator,
      });
      if (!cleaned.ok) return { ...cleaned, warnings: viewWarnings };
    }

    // The stop/clean composition may have taken time; buy absence again at the
    // mutation boundary. NodeLauncher also refuses duplicate_session and never kills it.
    const finalProbe = await this.probeLiveness(
      canonicalSessionName,
      "fresh launch refuses rather than race a canonical-session collision",
    );
    if ("code" in finalProbe) return { ...finalProbe, warnings: viewWarnings };
    if (finalProbe.state === "present") {
      return {
        ok: false,
        code: "unmanaged_session_collision",
        warnings: viewWarnings,
        message: `Canonical tmux session "${canonicalSessionName}" appeared before launch; refusing to overwrite it.`,
      };
    }

    // Historical rows remain append-only but no longer look current.
    for (const sessionId of supersededSessionIds) this.sessionRegistry.markSuperseded(sessionId);
    this.occupantInvalidator?.invalidateRetiringOccupant({
      retiringSessionName: canonicalSessionName,
      successorSessionName: canonicalSessionName,
      ...(retiringGeneration ? { retiringGeneration } : {}),
    });

    const launch = await nodeLauncher.launchNode(seat.rigId, seat.logicalId, {
      sessionName: canonicalSessionName,
      cwd: node.cwd ?? undefined,
      occupantKind: "fresh",
      hostHoldAsked: true,   // asked before the stop above: once the old session is gone, its replacement goes ahead
    });
    if (!launch.ok) {
      // #3253: a launch refused for the seat's limit (its check failed after the plan passed) keeps its code.
      if (isProcessLimitsCode(launch.code)) {
        return { ok: false, code: launch.code, message: launch.message, warnings: viewWarnings,
          ...(launch.retryable !== undefined ? { retryable: launch.retryable } : {}),
          ...(launch.processLimits ? { processLimits: launch.processLimits } : {}) };
      }
      return { ok: false, code: "launch_failed", message: launch.message, warnings: viewWarnings };
    }
    // #2426: the launch's own notes (such as what became of openrig-core's earlier skill copies) reach the result.
    const launchWarnings = launch.warnings ?? [];
    const observedGeneration = this.sessionRegistry.currentOccupantTenure(node.id)?.generationUuid ?? null;
    const generation = observedGeneration && observedGeneration !== retiringGeneration
      ? observedGeneration
      : null;
    if (!generation) {
      const compensation = await this.compensateFailedFreshLaunch({
        seat,
        launch,
        supersededSessionIds,
        retiringGeneration,
        newGeneration: null,
        startupPolicyHash: startup.hash,
        model: node.model,
        effort: resolveSeatEffort(node).effective,
        advisor: node.advisor ?? null,
        reason: input.reason,
        operator: input.operator,
        errors: ["new occupant generation was not persisted"],
      });
      return compensation === "zero"
        ? { ok: false, code: "startup_failed", status: "failed", warnings: [...launchWarnings, ...viewWarnings], message: "Fresh launch could not persist a new occupant generation; the new session was rolled back." }
        : { ok: false, code: "attention_required", status: "attention_required", warnings: [...launchWarnings, ...viewWarnings], message: "Fresh launch could not persist a new occupant generation and the new process could not be confirmed stopped; the seat requires attention.", sessionName: canonicalSessionName, sessionId: launch.session.id };
    }
    this.activityOracle?.declareOccupantSwap(node.id, generation);

    const launchPosture = this.rigRepo.getNodePolicyProvenance(node.id)?.launchPosture
      ?? this.rigRepo.getRigPolicyProvenance(seat.rigId)?.launchPosture
      ?? "floor";
    const startupResult = await startupOrchestrator.startNode({
      rigId: seat.rigId,
      nodeId: node.id,
      sessionId: launch.session.id,
      claudeSideload: launch.claudeSideload,
      binding: {
        ...launch.binding,
        cwd: node.cwd ?? ".",
        model: node.model ?? undefined,
        effort: resolveSeatEffort(node).effective ?? undefined,
        advisor: node.advisor ?? undefined,
        codexConfigProfile: node.codexConfigProfile ?? undefined,
        launchPosture,
      },
      adapter,
      plan: startup.plan,
      resolvedStartupFiles: startup.resolvedStartupFiles,
      startupActions: startup.startupActions,
      startupActionsSource: "saved",
      isRestore: false,
      refreshClaudeFragments: true,
      includeDurableObligations: true,
      sessionName: canonicalSessionName,
      allowFreshFallback: false,
      ...(recapSource && !("unavailable" in recapSource) ? { predecessorRecap: { nativeId: recapSource.nativeId, runtime: recapSource.runtime } } : {}),
    });

    const warnings = launchWarnings.length || viewWarnings.length || recapWarnings.length
      ? [...launchWarnings, ...recapWarnings, ...(startupResult.warnings ?? []), ...viewWarnings] : startupResult.warnings;

    if (!startupResult.ok && startupResult.startupStatus === "failed") {
      const compensation = await this.compensateFailedFreshLaunch({
        seat,
        launch,
        supersededSessionIds,
        retiringGeneration,
        newGeneration: generation,
        startupPolicyHash: startup.hash,
        model: node.model,
        effort: resolveSeatEffort(node).effective,
        advisor: node.advisor ?? null,
        reason: input.reason,
        operator: input.operator,
        errors: startupResult.errors,
      });
      return compensation === "zero"
        ? {
            ok: false,
            code: "startup_failed",
            status: "failed",
            message: `Fresh startup failed and was rolled back to zero live session/binding: ${startupResult.errors.join("; ")}`,
            warnings,
          }
        : {
            ok: false,
            code: "attention_required",
            status: "attention_required",
            message: `Fresh startup failed and the new process could not be confirmed stopped; the seat requires attention: ${startupResult.errors.join("; ")}`,
            warnings,
            sessionName: canonicalSessionName,
            sessionId: launch.session.id,
            generation,
          };
    }

    const identity = await rebindAndVerifyPaneIdentity({
      db: this.db,
      sessionRegistry: this.sessionRegistry,
      tmux: this.tmuxAdapter,
      nodeId: node.id,
      sessionName: canonicalSessionName,
      runtime: node.runtime,
      expectedResumeToken: this.sessionResumeToken(launch.session.id),
      listProcesses: this.listProcesses,
    });
    const attentionRequired = !startupResult.ok || !identity.ok;
    if (!identity.ok) this.sessionRegistry.updateStartupStatus(launch.session.id, "attention_required");

    let persisted: PersistedEvent | null = null;
    const tx = this.db.transaction(() => {
      this.db.prepare(`
        UPDATE nodes SET
          occupant_lifecycle = 'active',
          continuity_outcome = 'fresh',
          handover_result = NULL,
          previous_occupant = ?,
          handover_at = ?
        WHERE id = ?
      `).run(retiringRows.at(-1)?.session_name ?? null, new Date().toISOString(), node.id);
      const nativeSessionId = this.sessionResumeToken(launch.session.id);
      persisted = this.eventBus.persistWithinTransaction({
        type: "seat.fresh_launched",
        rigId: seat.rigId,
        nodeId: node.id,
        logicalId: seat.logicalId,
        sessionName: canonicalSessionName,
        sessionId: launch.session.id,
        supersededSessionIds,
        retiringGeneration,
        newGeneration: generation,
        nativeSessionId,
        ...(nativeSessionId ? {} : { nativeSessionIdReason: "scrape_miss" }),
        model: node.model,
        effort: resolveSeatEffort(node).effective,
        advisor: node.advisor ?? null,
        startupPolicyHash: startup.hash,
        reason: input.reason.trim(),
        operator: input.operator ?? null,
        status: attentionRequired ? "attention_required" : "ready",
      });
    });
    tx();
    if (persisted) this.eventBus.notifySubscribers(persisted);

    // The new occupant is running: its continuity notice is armed the way a first start arms it (one job per seat address).
    let resultWarnings = warnings;
    if (this.armContinuity) {
      try {
        const problem = await this.armContinuity(seat.rigId, node.id);
        if (problem) resultWarnings = [...(warnings ?? []), problem];
      } catch (error) {
        resultWarnings = [...(warnings ?? []), `continuity policy was not armed for ${seat.logicalId}: ${(error as Error).message}`];
      }
    }
    // #4551: a launcher that names its conversation at its first prompt may have written its record after the launch wait.
    // Read that attempt now, so the snapshot below carries it, as a runtime switch's commit does. Best-effort.
    try {
      const harness = communityHarnessOf(seatRecordedCommunityHarness(this.db, node.id), node.runtime);
      if (harness) await this.sessionRegistry.fillLateLaunchRecord(launch.session.id, harness);
    } catch { /* the periodic refresh reads it later */ }
    // The newest default restore describes the new occupant, as a runtime switch's does: an older automatic snapshot would
    // resume the conversation this launch replaced.
    try {
      new SnapshotCapture({ db: this.db, rigRepo: this.rigRepo, sessionRegistry: this.sessionRegistry, eventBus: this.eventBus,
        snapshotRepo: new SnapshotRepository(this.db), checkpointStore: new CheckpointStore(this.db) }).captureSnapshot(seat.rigId, "fresh-launch");
    } catch (error) {
      resultWarnings = [...(resultWarnings ?? []), `No snapshot was taken after this fresh launch (${(error as Error).message}). Until the next one is taken, a launch can resume the conversation this launch replaced.`];
    }

    if (attentionRequired) {
      return {
        ok: false,
        code: startupResult.ok ? "runtime_identity_unverified" : "attention_required",
        status: "attention_required",
        message: startupResult.ok
          ? `Fresh occupant started but runtime identity requires attention: ${identity.ok ? "unknown" : identity.detail}`
          : `Fresh occupant started but startup requires attention: ${startupResult.errors.join("; ")}`,
        sessionName: canonicalSessionName,
        sessionId: launch.session.id,
        generation,
        warnings: resultWarnings,
      };
    }

    return {
      ok: true,
      seat,
      status: "ready",
      sessionName: canonicalSessionName,
      sessionId: launch.session.id,
      generation,
      model: node.model,
      effort: resolveSeatEffort(node).effective ?? undefined,
      advisor: node.advisor ?? undefined,
      startupPolicyHash: startup.hash,
      supersededSessionIds,
      ...(input.recap === true ? { recap: this.sessionRecap(launch.session.id) } : {}),
      warnings: resultWarnings,
    };
  }

  private sessionRecap(sessionId: string): SessionRecap | "unknown" {
    try {
      return ((this.db.prepare("SELECT recap FROM sessions WHERE id = ?").get(sessionId) as { recap: SessionRecap | null } | undefined)?.recap) ?? "unknown";
    } catch { return "unknown"; }
  }

  /**
   * OPR.0.7.0.5 — restart one Codex seat in place so it reads its home's current account: same conversation,
   * same pane, the settings it is running with now. `plan` runs every gate read-only. Activity (mid-turn,
   * needs input) and child processes are reported for the operator to judge, not refused. Identity, typing
   * guard, adopted sessions, unreadable tmux and settings drift are named refusals before any signal.
   */
  restartInPlace(input: { seatRef: string; reason?: string; plan?: boolean; operator?: string | null; nodeId?: string; codexOnly: true }): Promise<CodexRestartInPlaceResult>;
  restartInPlace(input: { seatRef: string; reason?: string; plan?: boolean; operator?: string | null; nodeId?: string;
    /** #3766, Claude seats: the plan the CLI showed, and whether to restart when there's nothing to change. */
    fingerprint?: string | null; restartAnyway?: boolean } & FleetRestartOptions): Promise<RestartInPlaceResult>;
  async restartInPlace(input: { seatRef: string; reason?: string; plan?: boolean; operator?: string | null; nodeId?: string;
    fingerprint?: string | null; restartAnyway?: boolean; codexOnly?: boolean } & FleetRestartOptions): Promise<RestartInPlaceResult> {
    if (!input.plan) {
      const required = this.requireReason(input.reason ?? "");
      if (required) return required;
    }
    const resolved = this.resolveSeat(input.seatRef);
    // #3625: a caller that selected the seat by its node (an assignment) passes it, so a name that now resolves to another
    // seat, to more than one (another rig took it meanwhile), or to none (its rig was archived), restarts nothing, and is
    // refused as a name that no longer reaches that seat alone.
    if (input.nodeId !== undefined && "code" in resolved && resolved.code === "seat_ambiguous") {
      return { ok: false, code: "seat_name_shared", message: `"${input.seatRef}" now names more than one seat, not only the one this restart was for; nothing was restarted.` };
    }
    // The same when the node is gone by the time its target is read (a removal held the seat's lease first).
    const gone = <T,>(r: T | SeatRefusal): T | SeatRefusal => input.nodeId !== undefined && typeof r === "object" && r !== null
      && "code" in r && r.code === "seat_not_found"
      ? { ok: false, code: "seat_name_shared", message: `"${input.seatRef}" no longer names the seat this restart was for, or any seat; nothing was restarted.` }
      : r;
    if ("code" in resolved) return gone(resolved);
    if (input.nodeId !== undefined && resolved.nodeId !== input.nodeId) {
      return { ok: false, code: "seat_name_shared", message: `"${input.seatRef}" now names the seat in rig ${resolved.entry.rigName} (${resolved.entry.rigId}), not the one this restart was for; nothing was restarted.` };
    }
    const fleet = input.fleetRun !== undefined || input.idleCheck !== undefined;
    const runtime = fleet || !input.codexOnly ? this.seatRuntime(resolved) : null;
    // #3766 fleet: a fleet run plans Claude seats only, and its fingerprint and idle check are a Claude restart's. A seat
    // whose runtime changed by its turn is refused here, before either restart path; a single-seat request is unchanged.
    if (fleet && runtime !== "claude-code") {
      return { ok: false, code: "not_claude", message: `${input.seatRef} isn't a Claude Code seat now (${runtime ?? "runtime unknown"}); a fleet run restarts Claude Code seats only, so nothing was restarted.` };
    }
    if (!input.codexOnly && runtime === "claude-code") return this.restartClaudeInPlace(resolved, input, gone);
    const prepared = this.inPlaceRestarter();
    if ("code" in prepared) return prepared;
    if (input.plan) {
      const target = gone(await this.inPlaceTarget(resolved, input.seatRef));
      return "code" in target ? target : prepared.plan(target);
    }
    // Recorded before waiting for the lease: a restart that ran meanwhile refuses this one (no repeat
    // on a slow reply).
    const seenStartedSeq = prepared.latestStartedSeq(resolved.nodeId);
    const run = async (): Promise<RestartInPlaceResult> => {
      const target = gone(await this.inPlaceTarget(resolved, input.seatRef));
      if ("code" in target) return target;
      return prepared.execute(target, { reason: input.reason ?? "", operator: input.operator ?? null, seenStartedSeq });
    };
    const guard = this.tmuxAdapter.deliveryGuard;
    return guard && !guard.ownsLifecycle(resolved.nodeId) ? guard.lifecycle([resolved.nodeId], run) : run();
  }

  /** `--verify`: report `moved` only with a completed tool turn since the restart and account-specific evidence. */
  async verifyRestartInPlace(input: { seatRef: string; expectAccount?: string | null; /** #3766 fleet: verify this run's restart only. */ fleetRun?: string;
    /** #3766 fleet: the node it restarted. A name that now reaches another seat, several or none is refused as the restart
     *  refuses it (#3625); without one the name is read, as before. */ nodeId?: string }): Promise<VerifyRestartInPlaceResult> {
    const resolved = this.resolveSeat(input.seatRef);
    if (input.nodeId !== undefined && "code" in resolved && resolved.code === "seat_ambiguous") {
      return { ok: false, code: "seat_name_shared", message: `"${input.seatRef}" now names more than one seat, not only the one this restart was for; nothing was verified.` };
    }
    // No seat by the name, or the node gone by the time its target is read: the same as the restart's `gone`.
    const gone = <T,>(r: T | SeatRefusal): T | SeatRefusal => input.nodeId !== undefined && typeof r === "object" && r !== null
      && "code" in r && r.code === "seat_not_found"
      ? { ok: false, code: "seat_name_shared", message: `"${input.seatRef}" no longer names the seat this restart was for, or any seat; nothing was verified.` }
      : r;
    if ("code" in resolved) return gone(resolved);
    if (input.nodeId !== undefined && resolved.nodeId !== input.nodeId) {
      return { ok: false, code: "seat_name_shared", message: `"${input.seatRef}" now names the seat in rig ${resolved.entry.rigName} (${resolved.entry.rigId}), not the one this restart was for; nothing was verified.` };
    }
    if (this.seatRuntime(resolved) === "claude-code") {
      const claude = this.claudeRestarter();
      if ("code" in claude) return claude;
      const target = gone(await this.claudeInPlaceTarget(resolved, input.seatRef));
      return "code" in target ? target : claude.verify(target, input.fleetRun !== undefined ? { fleetRun: input.fleetRun } : {});
    }
    const prepared = this.inPlaceRestarter();
    if ("code" in prepared) return prepared;
    const target = gone(await this.inPlaceTarget(resolved, input.seatRef));
    return "code" in target ? target : prepared.verify(target, { expectAccount: input.expectAccount ?? null });
  }

  private seatRuntime(resolved: ResolvedSeat): string | null {
    const seat = this.describe(resolved);
    return this.rigRepo.getRig(seat.rigId)?.nodes.find((candidate) => candidate.id === seat.nodeId)?.runtime ?? null;
  }

  /** #3766: a Claude seat's in-place restart. The plan is read-only; a restart takes the plan's fingerprint and runs
   *  under the seat's lifecycle lease, where the plan is observed again and compared before any effect. */
  private async restartClaudeInPlace(resolved: ResolvedSeat, input: { seatRef: string; reason?: string; plan?: boolean; operator?: string | null;
    fingerprint?: string | null; restartAnyway?: boolean } & FleetRestartOptions, gone: <T>(r: T | SeatRefusal) => T | SeatRefusal): Promise<RestartInPlaceResult> {
    const prepared = this.claudeRestarter();
    if ("code" in prepared) return prepared;
    if (input.plan) {
      const target = gone(await this.claudeInPlaceTarget(resolved, input.seatRef));
      return "code" in target ? target : prepared.plan(target, input.siblingReads ? { siblingReads: input.siblingReads } : {});
    }
    // Recorded before waiting for the lease: a restart that ran meanwhile refuses this one.
    const seenStartedSeq = prepared.latestStartedSeq(resolved.nodeId);
    const run = async (): Promise<RestartInPlaceResult> => {
      const target = gone(await this.claudeInPlaceTarget(resolved, input.seatRef));
      if ("code" in target) return target;
      return prepared.execute(target, { reason: input.reason ?? "", operator: input.operator ?? null, seenStartedSeq,
        fingerprint: input.fingerprint ?? null, restartAnyway: input.restartAnyway === true,
        ...(input.fleetRun ? { fleetRun: input.fleetRun } : {}), ...(input.idleCheck ? { idleCheck: input.idleCheck } : {}) });
    };
    const guard = this.tmuxAdapter.deliveryGuard;
    return guard && !guard.ownsLifecycle(resolved.nodeId) ? guard.lifecycle([resolved.nodeId], run) : run();
  }

  private claudeRestarter(): ClaudeInPlaceRestart | SeatRefusal {
    const adapter = this.runtimeAdapters["claude-code"] as (RuntimeAdapter & Partial<InPlaceClaudeLauncher>) | undefined;
    if (!adapter?.buildRestartCommand || !adapter.sendRestartCommand || !adapter.verifyRestartInPane || !adapter.restartSelections || !adapter.restartRoleMcp) {
      return { ok: false, code: "runtime_adapter_missing", message: "The Claude runtime adapter with in-place restart is unavailable in this daemon." };
    }
    const activity = this.activityOracle?.getSeatState ? this.activityOracle as { getSeatState(nodeId: string): ArbitratedSeatState | null } : null;
    return new ClaudeInPlaceRestart({
      db: this.db, sessionRegistry: this.sessionRegistry, eventBus: this.eventBus, tmux: this.tmuxAdapter,
      claude: adapter as InPlaceClaudeLauncher, activity, listProcesses: this.listProcesses,
      ...(this.claudeRestartIo ? { io: this.claudeRestartIo } : {}),
      ...(this.hookBridge ? { hookBridge: this.hookBridge } : {}),
      ...(this.inPlaceRestartTiming ? { timing: this.inPlaceRestartTiming } : {}),
      ...(this.inPlaceRestartDaemonStartedAt ? { daemonStartedAt: this.inPlaceRestartDaemonStartedAt } : {}),
    });
  }

  private inPlaceRestarter(): CodexInPlaceRestart | SeatRefusal {
    const adapter = this.runtimeAdapters["codex"] as (RuntimeAdapter & Partial<InPlaceCodexLauncher>) | undefined;
    if (!adapter?.buildResumeCommand || !adapter.verifyResumeInPane || !adapter.sendResumeCommand) {
      return { ok: false, code: "runtime_adapter_missing", message: "The Codex runtime adapter with in-place resume is unavailable in this daemon." };
    }
    const activity = this.activityOracle?.getSeatState ? this.activityOracle as { getSeatState(nodeId: string): ArbitratedSeatState | null } : null;
    return new CodexInPlaceRestart({
      db: this.db, sessionRegistry: this.sessionRegistry, eventBus: this.eventBus, tmux: this.tmuxAdapter,
      codex: adapter as InPlaceCodexLauncher, activity, listProcesses: this.listProcesses,
      io: this.inPlaceRestartIo, timing: this.inPlaceRestartTiming, daemonStartedAt: this.inPlaceRestartDaemonStartedAt,
    });
  }

  /** #3766: a Claude seat's target: the shared refusals, then its binding with the seat's own permission selection (which
   *  decides the managed or classic launch shape, as for any launch of it). Saved choices are carried to be shown, and the
   *  saved model to be carried when the running launch has no --model. */
  private async claudeInPlaceTarget(resolved: ResolvedSeat, seatRef: string): Promise<ClaudeRestartTarget | SeatRefusal> {
    const shared = await this.inPlaceSeat(resolved, seatRef, "claude-code");
    if ("code" in shared) return shared;
    const { seat, node, session, binding } = shared;
    let applied: NodeBinding;
    try {
      applied = new NativePermissionStore(this.db).apply({ ...binding, cwd: node.cwd ?? ".",
        claudeMcp: node.claudeMcp ?? undefined,
        ...(node.launchWrapper?.length ? { launchWrapper: node.launchWrapper } : {}) }, "claude-code");
    } catch (error) {
      return { ok: false, code: "permission_selection_refused", message: `Permission selection: ${(error as Error).message}` };
    }
    const savedEffort = resolveSeatEffort(node);
    const couldNotSee: string[] = [];
    return {
      seat, sessionId: session.id, sessionName: session.session_name,
      // The saved permission selection as the Claude mode its next ordinary launch would start in.
      saved: { model: node.model ?? null, effort: savedEffort.effective ?? null,
        posture: (() => {
          try {
            // An explicit mode wins without reading policy, as at launch; keep this restart's binding unchanged.
            const posture = applied.permissionMode !== undefined ? undefined
              : applied.launchPosture
                ?? this.rigRepo.getNodePolicyProvenance(node.id)?.launchPosture
                ?? this.rigRepo.getRigPolicyProvenance(seat.rigId)?.launchPosture
                ?? "floor";
            const flag = claudePostureFlag(process.env, posture, applied.permissionMode, applied.claudeNativeDefault);
            return flag === "--dangerously-skip-permissions" ? "bypassPermissions" : flag === "" ? CLAUDE_DEFAULT_MODE : flag.replace(/^--permission-mode /, "");
          } catch {
            couldNotSee.push("the saved permission selection for the next managed launch (it could not be resolved)");
            return null;
          }
        })() },
      couldNotSee,
      binding: applied,
    };
  }

  /** The refusals every in-place restart shares: the seat's runtime, typing protection, a live launched session and its
   *  bound pane. */
  private async inPlaceSeat(resolved: ResolvedSeat, seatRef: string, runtime: "codex" | "claude-code"): Promise<SeatRefusal
    | { seat: SeatDescriptor; node: NonNullable<ReturnType<RigRepository["getRig"]>>["nodes"][number]; session: LatestSessionRow; binding: NonNullable<ReturnType<SessionRegistry["getBindingForNode"]>> }> {
    const seat = this.describe(resolved);
    const node = this.rigRepo.getRig(seat.rigId)?.nodes.find((candidate) => candidate.id === seat.nodeId);
    if (!node) return { ok: false, code: "seat_not_found", message: `Seat "${seatRef}" no longer exists.`, guidance: SEAT_LOOKUP_GUIDANCE };
    if (node.runtime !== runtime) {
      return { ok: false, code: runtime === "codex" ? "not_codex" : "not_claude", message: `Seat "${seatRef}" runs ${node.runtime ?? "an unknown runtime"}; in-place restart supports Codex and Claude Code seats only.` };
    }
    if (preferenceHoldsLifecycle(this.tmuxAdapter.deliveryGuard?.preference(node.id))) {
      return { ok: false, code: "typing_guard_enabled", message: "Typing protection blocks lifecycle operations for this seat; nothing was restarted." };
    }
    const session = this.latestSession(node.id);
    if (!session || TERMINAL_SESSION_STATUSES.has(session.status)) {
      return { ok: false, code: "no_session", message: `Seat "${seatRef}" has no live managed session to restart (checked: latest sessions row).` };
    }
    if (session.origin === "claimed") {
      return this.earlierHandoverRefusal(node.id, session, "in-place restart refuses it")
        ?? { ok: false, code: "claimed_session", message: `Session "${session.session_name}" was adopted (origin=claimed), not launched by OpenRig; in-place restart refuses it.`,
          guidance: this.claimedRoutes(seat, session.session_name) };
    }
    const probed = await this.probeLiveness(session.session_name, "in-place restart refuses rather than act on an unknown session");
    if ("code" in probed) return probed;
    if (probed.state === "absent") {
      return { ok: false, code: "session_not_live", message: `Session "${session.session_name}" is absent in tmux; there is nothing to restart in place.`,
        // A recoverable seat (#3131) comes back in its saved conversation through the ordinary launch, leaving the rest of the rig alone.
        ...(resolved.entry.lifecycleState === "recoverable"
          ? { guidance: `The seat is recoverable from its saved conversation: rig launch ${shellQuote(seat.rigName)} ${shellQuote(seat.logicalId)} (add --plan to preview).` }
          : {}) };
    }
    const binding = this.sessionRegistry.getBindingForNode(node.id);
    if (!binding?.tmuxSession || binding.tmuxSession !== session.session_name || !binding.tmuxPane) {
      return { ok: false, code: "session_not_live", message: `Seat "${seatRef}" has no bound tmux pane for session "${session.session_name}".` };
    }
    return { seat, node, session, binding };
  }

  /** The shared seat refusals, then the binding the Codex relaunch is built from (the handover's posture rules). */
  private async inPlaceTarget(resolved: ResolvedSeat, seatRef: string): Promise<InPlaceRestartTarget | SeatRefusal> {
    const shared = await this.inPlaceSeat(resolved, seatRef, "codex");
    if ("code" in shared) return shared;
    const { seat, node, session, binding } = shared;
    let permissionOverride: ReturnType<NativePermissionStore["launchOverride"]>;
    try {
      permissionOverride = new NativePermissionStore(this.db).launchOverride(node.id, "codex");
    } catch (error) {
      return { ok: false, code: "permission_selection_refused", message: `Permission selection: ${(error as Error).message}` };
    }
    const launchPosture = permissionOverride.launchPosture
      ?? this.rigRepo.getNodePolicyProvenance(node.id)?.launchPosture
      ?? this.rigRepo.getRigPolicyProvenance(seat.rigId)?.launchPosture
      ?? "floor";
    // OPR.0.7.0.7: an in-place restart is a managed continuation, so it relaunches with the seat's saved effort.
    const savedEffort = resolveSeatEffort(node);
    // The relaunch runs as the seat's current occupant, not as the one the tmux session's environment names. A handover
    // writes its successor there when it commits (#4225), but that write is best-effort (a failed one is a warning), and
    // a seat handed over in place by a daemon from before it still names its predecessor there. A relaunch as that one
    // has its identity hooks refused as an earlier occupant's. An unreadable ledger keeps the session's.
    let launchGeneration: string | undefined;
    try { launchGeneration = this.sessionRegistry.currentOccupantTenure(node.id)?.generationUuid; } catch { /* the session's */ }
    return {
      seat, sessionId: session.id, sessionName: session.session_name,
      saved: { model: node.model ?? null, effort: savedEffort.effective, codexConfigProfile: node.codexConfigProfile ?? null, effortSource: savedEffort.source },
      binding: {
        ...binding, cwd: node.cwd ?? ".",
        ...(launchGeneration ? { launchGeneration } : {}),
        ...(node.model ? { model: node.model } : {}),
        ...(savedEffort.effective ? { effort: savedEffort.effective } : {}),
        ...(node.codexConfigProfile ? { codexConfigProfile: node.codexConfigProfile } : {}),
        ...(node.launchWrapper?.length ? { launchWrapper: node.launchWrapper } : {}),
        ...(permissionOverride.codexPermissions ? { codexPermissions: permissionOverride.codexPermissions } : {}),
        launchPosture, kernelAuthority: permissionOverride.kernelAuthority, teamPermissionDefault: permissionOverride.teamPermissionDefault,
        nonInterruptive: this.rigRepo.getRigNonInterruptive(seat.rigId),
      },
    };
  }

  // -- shared internals --

  /** Shared stop effects; checked calls revalidate at terminal boundaries and before persistence. */
  private async stopManagedTmuxSeat(
    resolved: ResolvedSeat,
    session: LatestSessionRow,
    reason: string,
    operator: string | null | undefined,
    recordStopIntent: boolean,
    checked?: { selection: () => SeatRefusal | null; guard: NonNullable<TmuxAdapter["deliveryGuard"]>;
      /** Fresh evidence observed right before each effect, after the adapter's own reads; the selection follows it. */
      prove?: (phase?: StopEffectPhase) => Promise<SeatRefusal | null>;
      /** The caller's last check, synchronously at the adapter's final point before each standby signal. */
      finalCheck?: (phase?: StopEffectPhase) => SeatRefusal | null;
      /** The caller's awaited proof at that same point, just before finalCheck. */
      finalProof?: (phase?: StopEffectPhase) => Promise<SeatRefusal | null>;
      /** A seat pool's own stop: a request with no effect goes back whatever the row's status, while it carries this attempt. */
      retryable?: boolean },
    stopScopes?: boolean,
    beforeStop?: () => SeatRefusal | null,
  ): Promise<StopSeatResult> {
    if (!stopScopes) return this.stopManagedTmuxSeatSession(resolved, session, reason, operator, recordStopIntent, checked,
      undefined, undefined, beforeStop);
    const pane = this.sessionRegistry.getBindingForNode(resolved.nodeId)?.tmuxPane;
    let scope = pane ? await this.tmuxAdapter.captureSeatScope(pane, resolved.nodeId)
      : { state: "not_scoped" as const, message: "No bound running pane; its old scope cannot be rediscovered." };
    // A failed direct session kill may still be followed by a successful scope stop. Report both parts separately.
    let rechecked = false;
    let sessionStopped = false;
    let targetUnconfirmed = false;
    let result: StopSeatResult;
    try {
      result = await this.stopManagedTmuxSeatSession(resolved, session, reason, operator, recordStopIntent, checked,
        scope.state === "captured" ? async () => {
          rechecked = true;
          if (scope.state === "captured" && !await this.tmuxAdapter.checkSeatScope(scope)) {
            scope = { state: "unverified", unit: scope.unit, message: `Scope ${scope.unit} left alone: the process or terminal changed before the session stop.` };
          }
        } : undefined, kill => {
          sessionStopped ||= kill.ok;
          targetUnconfirmed ||= sessionStopTargetUnconfirmed(kill);
        }, beforeStop);
    } catch (error) {
      // Only this opt-in wrapper changes a thrown failure into a result: its cleanup report must reach JSON callers.
      if (!sessionStopped || error instanceof DeliveryGuardError) targetUnconfirmed = true;
      result = { ok: false, code: "stop_uncertain", message: `Session stop could not complete: ${(error as Error).message}`,
        ...(sessionStopped ? { partialEffect: true, stopPhase: "kill_attempted" } : {}) };
    }
    if (scope.state === "captured" && (!rechecked || targetUnconfirmed)) {
      scope = { state: "unverified", unit: scope.unit,
        message: `Scope ${scope.unit} left alone: the session stop did not confirm its final target check.` };
    }
    if (scope.state === "captured" && !result.ok && recordStopIntent && !sessionStopped) {
      // A no-effect session failure puts its request back. Scope cleanup is a new stop effect: record its intent first,
      // leaving it pending until the terminal's absence is confirmed rather than allowing keep-alive to undo the stop.
      try {
        if (!this.sessionRegistry.requestStop(session.id, randomUUID())) throw new Error("session record missing");
      } catch {
        scope = { state: "failed", unit: scope.unit, message: `Scope ${scope.unit} left alone: its stop request could not be recorded.` };
      }
    }
    const selectedScope = scope;
    const scopeStop = selectedScope.state === "captured" ? await this.tmuxAdapter.stopSeatScope(selectedScope).catch(error => ({
      state: "failed" as const, unit: selectedScope.unit, message: `Scope ${selectedScope.unit} stop failed: ${(error as Error).message}`,
    })) : selectedScope;
    if (result.ok && (scopeStop.state === "failed" || scopeStop.state === "unverified")) {
      return { ok: false, code: "scope_stop_failed", partialEffect: true, scopeStop, message: `Session stopped; ${scopeStop.message}` };
    }
    return { ...result, scopeStop, ...(!result.ok ? { message: `Session stop failed: ${result.message} ${scopeStop.message}`,
      ...(scopeStop.state === "stopped" ? { partialEffect: true } : {}) } : {}) };
  }

  private async stopManagedTmuxSeatSession(
    resolved: ResolvedSeat, session: LatestSessionRow, reason: string, operator: string | null | undefined, recordStopIntent: boolean,
    checked?: { selection: () => SeatRefusal | null; guard: NonNullable<TmuxAdapter["deliveryGuard"]>;
      prove?: (phase?: StopEffectPhase) => Promise<SeatRefusal | null>; finalCheck?: (phase?: StopEffectPhase) => SeatRefusal | null;
      finalProof?: (phase?: StopEffectPhase) => Promise<SeatRefusal | null>; retryable?: boolean },
    beforeScopeEffect?: () => Promise<void>,
    onSessionStop?: (result: TmuxResult) => void,
    beforeStop?: () => SeatRefusal | null,
  ): Promise<StopSeatResult> {
    const seat = this.describe(resolved);
    const refuse = (refusal: SeatRefusal): never => { throw Object.assign(new Error(refusal.message), { code: refusal.code }); };
    const beforeEffect = (checked || beforeScopeEffect || (beforeStop && this.tmuxAdapter.deliveryGuard)) ? (async (phase?: StopEffectPhase) => {
      const unproven = await checked?.prove?.(phase);
      if (unproven) refuse(unproven);
      const changed = checked?.selection();
      if (changed) refuse(changed);
      checked?.guard.checkInput(resolved.nodeId);
      await beforeScopeEffect?.();
      const unavailable = beforeStop?.();
      if (unavailable) refuse(unavailable);
    }) : undefined;
    // Only the checked daemon reaper requests standby. Ordinary operator stops still close the pane.
    const standby = checked && operator === "daemon:seat-reaper" && isStandbyStopReason(reason);
    const binding = standby ? this.sessionRegistry.getBindingForNode(resolved.nodeId) : null;
    const target = binding?.attachmentType === "tmux" && binding.tmuxSession === session.session_name && binding.tmuxPane
      ? { session: session.session_name, pane: binding.tmuxPane, nodeId: resolved.nodeId } : null;
    const standbyPane = target ? await this.tmuxAdapter.standbyPaneIdentity(target, false) : null;
    if (standby && (!standbyPane || !this.db.prepare(`SELECT 1 FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE s.id = ?
      AND COALESCE(n.restore_policy, s.restore_policy, 'resume_if_possible') = 'resume_if_possible'
      AND length(trim(s.resume_token)) > 0 AND s.resume_type <> 'none'`).get(session.id))) {
      return { ok: false, code: "selection_changed", message: "Standby requires the exact bound pane and a resumable conversation." };
    }
    // #2940: a supported stop records its request durably before the first step that stops anything, after the target
    // was resolved under the lifecycle lease. A daemon lost after this point leaves a pending stop, which the startup
    // reconcile confirms once the session is gone; it is never read as a fall.
    let request: { attemptId: string; prev: { flag: number; attempt: string | null } } | null = null;
    if (recordStopIntent) {
      const attemptId = randomUUID();
      const recorded = this.db.transaction((): SeatRefusal | { flag: number; attempt: string | null } | null => {
        const changed = checked?.selection();
        if (changed) return changed;
        return this.sessionRegistry.requestStop(session.id, attemptId);
      })();
      if (recorded && "code" in recorded) return recorded;
      if (recorded) request = { attemptId, prev: recorded };
    }
    // Only a failure proven to have had no effect (nothing was detached or killed) puts back this attempt's request. The
    // revert is refused when the row changed meanwhile (another stop recorded its own attempt, or confirmed one): that
    // request stays recorded, and the result says so. A seat pool's own stop (`retryable`) puts it back whatever the row's
    // status, an already exited one included, so the pool can try again.
    const undoRequest = () => !request || this.sessionRegistry.revertStopRequest(session.id, request.attemptId, request.prev,
      checked?.retryable ? { retryable: true } : undefined);
    const keptNote = " The stop request stays recorded: the row changed meanwhile, so this attempt's request couldn't be put back.";
    // Check immediately before dispatch too: an unguarded adapter has no before-effect callback support.
    const unavailable = beforeStop?.();
    if (unavailable) {
      const kept = !undoRequest();
      return { ...unavailable, message: `${unavailable.message}${kept ? keptNote : ""}`, partialEffect: false, stopPhase: "none" };
    }
    const kill = target && standbyPane
      ? await this.stopStandbyPane(target, standbyPane, beforeEffect, checked?.finalCheck, checked?.finalProof)
      : beforeEffect
      ? await this.tmuxAdapter.killSession(session.session_name, beforeEffect)
      : await this.tmuxAdapter.killSession(session.session_name);
    onSessionStop?.(kill);
    if (!kill.ok && beforeStop && kill.code === "startup_file_missing") {
      const partialEffect = kill.stopPhase !== undefined && kill.stopPhase !== "none";
      const kept = !partialEffect && !undoRequest();
      return { ok: false, code: kill.code, message: `${kill.message}${kept ? keptNote : ""}`, partialEffect, stopPhase: kill.stopPhase };
    }
    // #2940: a keep_alive seat whose session ended before the kill reached it is gone either way. Its stop is confirmed,
    // not undone, so keep-alive leaves it down as the person asked.
    const goneBeforeKill = !kill.ok && kill.code === "session_not_found" && recordStopIntent && request !== null
      && this.holdsKeepAliveSeatDown(resolved.nodeId, session);
    if (checked && !kill.ok && !goneBeforeKill) {
      const partialEffect = kill.stopPhase !== undefined && kill.stopPhase !== "none";
      // Refused before any signal attempt, but its pane option couldn't be confirmed as put back: no stop, said as such.
      if (kill.code === "pane_option_unrestored" && !partialEffect) {
        const kept = !undoRequest();
        return { ok: false, code: "pane_option_unrestored", message: `${kill.message}${kept ? keptNote : ""}`, partialEffect: false, stopPhase: "none" };
      }
      if (kill.code === "selection_changed" || kill.code === "guard_target_changed" || kill.code === "guard_target_unknown") {
        const kept = !partialEffect && !undoRequest();
        return { ok: false, code: "selection_changed", message: `${kill.message}${kept ? keptNote : ""}`, partialEffect, stopPhase: kill.stopPhase };
      }
      // A seat pool's own stop that found the session already gone before any effect had no effect either: its request
      // goes back too. The absence is reported as `tmux_probe_failed` on purpose, not as a confirmed absence: tmux's
      // "no server running" also reads as session_not_found here, and the pool's next evaluation confirms the absence
      // with its own liveness probe.
      if (!partialEffect && (kill.code !== "session_not_found" || checked.retryable)) {
        const kept = !undoRequest();
        return { ok: false, code: "tmux_probe_failed", message: `${kill.message}${kept ? keptNote : ""}` };
      }
      return { ok: false, code: "stop_uncertain", message: `Checked stop did not complete: ${kill.message}${request ? " The stop request stays recorded." : ""}`, partialEffect, stopPhase: kill.stopPhase };
    }
    // The session ended on its own before this stop reached it: the stop had no effect, so its request goes back and
    // the exit stays an unexplained one.
    if (kill && !kill.ok && kill.code === "session_not_found" && !goneBeforeKill) undoRequest();
    if (kill && !kill.ok && kill.code !== "session_not_found") {
      // A timeout or a partial effect is no proof that nothing stopped: the request stays and the result says so.
      const partialEffect = kill.stopPhase !== undefined && kill.stopPhase !== "none";
      const kept = !partialEffect && !undoRequest();
      return {
        ok: false,
        code: "tmux_probe_failed",
        message: `tmux kill-session for "${session.session_name}" failed: ${kill.message ?? kill.code}`
          + (partialEffect && request ? ` It got as far as ${kill.stopPhase}; the stop request stays recorded.` : "")
          + (kept ? keptNote : ""),
        ...(partialEffect ? { partialEffect, stopPhase: kill.stopPhase } : {}),
      };
    }
    let persisted: PersistedEvent | null = null;
    const tx = this.db.transaction((): SeatRefusal | null => {
      if (checked) {
        const changed = checked.selection();
        if (changed) return changed;
        checked.guard.checkInput(resolved.nodeId);
      }
      if ((recordStopIntent && (kill?.ok || goneBeforeKill))
        // #2940: a request the row still carries (an earlier stop's) is confirmed once tmux proves the session gone.
        || ((kill?.ok || (kill && !kill.ok && kill.code === "session_not_found")) && this.stopStillRequested(session.id))) {
        this.sessionRegistry.markIntentionallyStopped(session.id);
      } else {
        // An internal replacement stop or an unconfirmed kill must still affect health.
        this.sessionRegistry.updateStatus(session.id, "exited");
      }
      if (!standbyPane) this.sessionRegistry.clearBinding(resolved.nodeId);
      persisted = this.eventBus.persistWithinTransaction({
        type: "session.stopped",
        rigId: seat.rigId,
        nodeId: seat.nodeId,
        sessionId: session.id,
        sessionName: session.session_name,
        reason: reason.trim(),
        operator: operator ?? null,
        ...(standbyPane ? { standbyPane } : {}),
      });
      return null;
    });
    try {
      const changed = tx();
      if (changed) {
        onSessionStop?.(changed);
        return { ...changed, partialEffect: true, stopPhase: "kill_attempted" };
      }
    } catch (error) {
      if (!checked) throw error;
      if (error instanceof DeliveryGuardError) onSessionStop?.({ ok: false, code: "guard_target_unknown", message: error.message });
      if ((error as { code?: string }).code === "guard_target_changed") {
        onSessionStop?.({ ok: false, code: "guard_target_changed", message: (error as Error).message });
        return { ok: false, code: "selection_changed", message: (error as Error).message, partialEffect: true, stopPhase: "kill_attempted" };
      }
      return { ok: false, code: "stop_uncertain", message: `Session kill completed, but stop state could not be persisted: ${(error as Error).message}`, partialEffect: true, stopPhase: "kill_attempted" };
    }
    try {
      this.tmuxAdapter.deliveryGuard?.rebindLifecycle(resolved.nodeId);
      if (persisted) this.eventBus.notifySubscribers(persisted);
    } catch (error) {
      if (!checked) throw error;
      if (error instanceof DeliveryGuardError) onSessionStop?.({ ok: false, code: "guard_target_unknown", message: error.message });
      return { ok: false, code: "stop_uncertain", message: `Session kill completed, but stop finalization failed: ${(error as Error).message}`, partialEffect: true, stopPhase: "kill_attempted" };
    }
    return { ok: true, seat, sessionName: session.session_name, sessionId: session.id,
      ...(communityHarnessOf(session.community_harness, (this.db.prepare("SELECT runtime FROM nodes WHERE id=?").get(resolved.nodeId) as { runtime: string | null } | undefined)?.runtime) ? { paneOnly: true } : {}) };
  }

  private async stopStandbyPane(target: { session: string; pane: string; nodeId: string }, identity: string,
    beforeEffect?: (phase?: StopEffectPhase) => Promise<void>, finalCheck?: (phase?: StopEffectPhase) => SeatRefusal | null,
    finalProof?: (phase?: StopEffectPhase) => Promise<SeatRefusal | null>): Promise<import("../adapters/tmux.js").TmuxResult> {
    // Whether a signal was attempted (the adapter's onAttempt, past its own last check): only that makes this stop's effect
    // partial. Passing a check before it, a signal the adapter refused, or setting the pane's remain-on-exit isn't one.
    let signalled = false;
    // Whether this stop attempted to set the pane's remain-on-exit (marked before the call: one that fails may still
    // have applied it). Only then is there anything of its own to put back.
    let held = false;
    // The pane's own remain-on-exit before this stop sets it. A stop that can't read it changes nothing: it couldn't put
    // it back. (An adapter with no such read, a test's stand-in, has nothing to put back.)
    const canRestore = typeof this.tmuxAdapter.getPaneLocalOption === "function";
    const priorRemain = canRestore ? await this.tmuxAdapter.getPaneLocalOption(target.pane, "remain-on-exit") : null;
    if (priorRemain === undefined) {
      return { ok: false, code: "standby_unconfirmed", message: "The pane's remain-on-exit couldn't be read, so nothing was changed or signalled.", stopPhase: "none" };
    }
    // A stop refused before any signal attempt puts the pane's remain-on-exit back, only while the pane is still the one
    // this stop read, and checks it's back. Null: the pane is as it was; otherwise why it isn't.
    const undoBeforeSignal = async (): Promise<string | null> => {
      // Only what this stop itself changed: an option changed by someone else before this stop set it is theirs.
      if (signalled || !canRestore || !held) return null;
      try {
        const current = await this.tmuxAdapter.getPaneLocalOption(target.pane, "remain-on-exit");
        if (current === priorRemain) return null;
        if (current === undefined) return "it couldn't be read";
        // Only while it still holds this stop's own value: one someone set since is theirs, and is kept.
        if (current !== "on") return null;
        if (await this.tmuxAdapter.standbyPaneIdentity(target, false) !== identity) return "the pane changed, so it was left as this stop set it";
        const restored = await this.tmuxAdapter.restorePaneOption(target.pane, "remain-on-exit", priorRemain);
        if (!restored.ok) return `putting it back failed: ${restored.message}`;
        return await this.tmuxAdapter.getPaneLocalOption(target.pane, "remain-on-exit") === priorRemain ? null : "it couldn't be read back as restored";
      } catch (error) {
        return `putting it back failed: ${(error as Error).message}`;
      }
    };
    // No signal was attempted, but the pane couldn't be confirmed as the stop found it: said as its own outcome (not a claim
    // that the seat is running: its process may have ended on its own).
    const unrestored = (message: string, why: string): import("../adapters/tmux.js").TmuxResult => ({ ok: false, code: "pane_option_unrestored",
      message: `${message} This stop sent no signal, but the pane's remain-on-exit couldn't be confirmed as put back: ${why}.`, stopPhase: "none" });
    try {
      const processes = await this.tmuxAdapter.observeStandbyProcesses(target.pane);
      if (!processes) return { ok: false, code: "standby_unconfirmed", message: "The pane's foreground runner could not be observed." };
      // The exit check reads every observation this stop accepted before signalling, not just the first: a runner
      // first seen in a later pre-signal look is still required to be gone (only looks after the last signal are out of scope).
      const accepted = [processes];
      const result = await terminatePaneInPlace(this.tmuxAdapter, target.pane,
        { pollMs: 100, timeoutMs: 3_000, sleep: ms => new Promise(resolve => setTimeout(resolve, ms)), ...this.inPlaceRestartTiming },
        "Standby process", target.nodeId, undefined, { witness: { target, identity, processes, observations: accepted,
          // The caller's last check at the adapter's final point before each signal, after its awaited reads.
          ...(finalCheck ? { finalCheck: () => {
            const refusal = finalCheck(signalled ? "signalled" : "before_signal");
            if (refusal) throw Object.assign(new Error(refusal.message), { code: refusal.code });
          } } : {}),
          // The caller's awaited proof (the seat's input box read again) at that same point, after the adapter's own reads.
          ...(finalProof ? { finalProof: async () => {
            const refusal = await finalProof(signalled ? "signalled" : "before_signal");
            if (refusal) throw Object.assign(new Error(refusal.message), { code: refusal.code });
          } } : {}) },
          processesGone: async () => {
            for (const observed of accepted) if (!await this.tmuxAdapter.standbyProcessesGone(observed)) return false;
            return true;
          }, onSignal: () => { signalled = true; }, onHold: () => { held = true; }, beforeEffect: async () => {
          if (await this.tmuxAdapter.standbyPaneIdentity(target, false) !== identity) {
            throw Object.assign(new Error("The standby pane changed before stop."), { code: "selection_changed" });
          }
          // The caller's own check is told whether this stop has already signalled the pane: after TERM, KILL finishes an
          // effect already under way (the pane's identity is still checked above).
          await beforeEffect?.(signalled ? "signalled" : "before_signal");
        } });
      if (result.ok && await this.tmuxAdapter.standbyPaneIdentity(target, true) === identity) return { ok: true };
      const why = result.ok ? null : await undoBeforeSignal();
      if (!result.ok && why) return unrestored(result.message, why);
      return { ok: false, code: "standby_unconfirmed", message: result.ok ? "The stopped pane could not be verified." : result.message,
        stopPhase: signalled ? "kill_attempted" : "none" };
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      const why = await undoBeforeSignal();
      if (why) return unrestored(error.message, why);
      return { ok: false, code: "code" in error && typeof error.code === "string" ? error.code : "standby_unconfirmed",
        message: error.message, stopPhase: signalled ? "kill_attempted" : "none" };
    }
  }

  /** #2940: whether the session row still carries a stop request. */
  private stopStillRequested(sessionId: string): boolean {
    return (this.db.prepare("SELECT intentionally_stopped AS flag FROM sessions WHERE id = ?").get(sessionId) as
      { flag: number | null } | undefined)?.flag === 1;
  }

  /** #2940: a seat that declares keep_alive, whose latest session OpenRig launched (not claimed, not attached from
   *  outside). When its session is already gone, a stop is recorded instead of refused: `rig seat stop` means stay down,
   *  and without the record the supervisor would bring the seat back. Other seats keep the refusal. */
  private holdsKeepAliveSeatDown(nodeId: string, session: LatestSessionRow): boolean {
    if (session.origin === "claimed") return false;
    const binding = this.sessionRegistry.getBindingForNode(nodeId);
    if (seatProcessOwner(resolveSeatKind(binding?.attachmentType)) === "external") return false;
    // Another session of the seat may still be live (an older one under an earlier name), or the binding points
    // elsewhere: that is not a seat that is simply down, so the refusal and its `rig seat clean` guidance stand.
    if (binding?.attachmentType === "tmux" && binding.tmuxSession && binding.tmuxSession !== session.session_name) return false;
    if (this.nonTerminalSessions(nodeId).some((row) => row.id !== session.id)) return false;
    const hasColumn = this.db.prepare("PRAGMA table_info(nodes)").all().some((row) => (row as { name?: string }).name === "keep_alive");
    if (!hasColumn) return false;
    return (this.db.prepare("SELECT keep_alive FROM nodes WHERE id = ?").get(nodeId) as { keep_alive: number | null } | undefined)
      ?.keep_alive === 1;
  }

  /** #2940: record the stop of a keep_alive seat whose session tmux already shows absent, under the lifecycle lease. The
   *  stop is confirmed; a failed relaunch's superseded row keeps its status (restore reads it as occupant history). The
   *  binding is cleared as on any confirmed stop. */
  private recordKeepAliveSeatDown(
    resolved: ResolvedSeat,
    session: LatestSessionRow,
    reason: string,
    operator: string | null | undefined,
    selection?: () => SeatRefusal | null,
    /** Set when the session's name is another seat's now: the event says so, and that name's capture goes on. */
    passed?: { message: string },
  ): StopSeatResult {
    const seat = this.describe(resolved);
    let persisted: PersistedEvent | null = null;
    const changed = this.db.transaction((): SeatRefusal | null => {
      const stale = selection?.();
      if (stale) return stale;
      if (session.status === "superseded") this.sessionRegistry.recordStopIntent(session.id);
      else this.sessionRegistry.markIntentionallyStopped(session.id);
      this.sessionRegistry.clearBinding(resolved.nodeId);
      persisted = this.eventBus.persistWithinTransaction({
        type: "session.stopped",
        rigId: seat.rigId,
        nodeId: seat.nodeId,
        sessionName: session.session_name,
        reason: reason.trim(),
        operator: operator ?? null,
        ...(passed ? { nameHeldElsewhere: true as const } : {}),
      });
      return null;
    })();
    if (changed) return changed;
    this.tmuxAdapter.deliveryGuard?.rebindLifecycle(resolved.nodeId);
    if (persisted) this.eventBus.notifySubscribers(persisted);
    return { ok: true, seat, sessionName: session.session_name, sessionId: session.id, alreadyDown: true,
      message: passed?.message ?? `Session "${session.session_name}" was already gone (checked: tmux has-session, POSITIVE absence evidence). `
        + "The seat declares keep_alive, so the stop is recorded and the seat is now held down until it is started again.",
    };
  }

  private nonTerminalSessions(nodeId: string): LatestSessionRow[] {
    return (this.db.prepare(
      "SELECT id, session_name, status, origin FROM sessions WHERE node_id = ? ORDER BY created_at, id",
    ).all(nodeId) as LatestSessionRow[]).filter((row) => !TERMINAL_SESSION_STATUSES.has(row.status));
  }

  private sessionResumeToken(sessionId: string): string | null {
    const row = this.db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(sessionId) as
      | { resume_token: string | null }
      | undefined;
    return row?.resume_token?.trim() || null;
  }

  readStartupContext(
    nodeId: string,
    cwd: string,
  ): { ok: true; context: ParsedStartupContext } | { ok: false; refusal: SeatRefusal } {
    const row = this.db.prepare(
      "SELECT projection_entries_json, resolved_files_json, startup_actions_json, runtime FROM node_startup_context WHERE node_id = ?",
    ).get(nodeId) as PersistedStartupContextRow | undefined;
    if (!row) {
      return {
        ok: false,
        refusal: {
          ok: false,
          code: "startup_context_missing",
          message: `Persisted startup context is missing for node ${nodeId}; fresh launch refuses to invent an empty startup policy.`,
        },
      };
    }

    let rawEntries: unknown;
    let rawFiles: unknown;
    let rawActions: unknown;
    try {
      rawEntries = JSON.parse(row.projection_entries_json);
      rawFiles = JSON.parse(row.resolved_files_json);
      rawActions = JSON.parse(row.startup_actions_json);
    } catch (error) {
      return this.malformedStartupContext(nodeId, `JSON parse failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!Array.isArray(rawEntries) || !Array.isArray(rawFiles) || !Array.isArray(rawActions) || !row.runtime?.trim()) {
      return this.malformedStartupContext(nodeId, "projection entries, resolved files, and startup actions must be arrays and runtime must be non-empty");
    }

    const entries: ProjectionEntry[] = [];
    for (const raw of rawEntries) {
      if (!isRecord(raw)
        || !isProjectionCategory(raw["category"])
        || !hasStrings(raw, ["effectiveId", "sourceSpec", "sourcePath", "resourcePath", "absolutePath"])
        || !isOptionalString(raw["resourceType"])
        || !isOptionalString(raw["target"])
        || !isOptionalString(raw["fileName"])
        || !isOptionalOneOf(raw["mergeStrategy"], ["managed_block", "append"] as const)
        || !isOptionalOneOf(raw["pluginType"], ["claude", "codex", "auto"] as const)) {
        return this.malformedStartupContext(nodeId, "projection_entries_json contains an invalid entry");
      }
      // S04 owns the live ambient skill set. Replaying the older catalog
      // selection here could reinstall a skill that work-install removed.
      if (raw["category"] === "skill") continue;
      // #261: shipped-spec resources follow the running install.
      entries.push(reanchorShippedProjectionEntry({
        category: raw["category"],
        effectiveId: raw["effectiveId"],
        sourceSpec: raw["sourceSpec"],
        sourcePath: raw["sourcePath"],
        resourcePath: raw["resourcePath"],
        absolutePath: raw["absolutePath"],
        classification: "safe_projection",
        ...(typeof raw["resourceType"] === "string" ? { resourceType: raw["resourceType"] } : {}),
        ...(typeof raw["mergeStrategy"] === "string" ? { mergeStrategy: raw["mergeStrategy"] as ProjectionEntry["mergeStrategy"] } : {}),
        ...(typeof raw["target"] === "string" ? { target: raw["target"] } : {}),
        ...(typeof raw["fileName"] === "string" ? { fileName: raw["fileName"] } : {}),
        ...(typeof raw["pluginType"] === "string" ? { pluginType: raw["pluginType"] as ProjectionEntry["pluginType"] } : {}),
        ...(raw["onRestore"] === "follow_source" ? { onRestore: "follow_source" as const } : {}),
      }));
    }

    const resolvedStartupFiles: ResolvedStartupFile[] = [];
    for (const raw of rawFiles) {
      if (!isRecord(raw)
        || !hasStrings(raw, ["path", "absolutePath", "ownerRoot"])
        || !isOneOf(raw["deliveryHint"], ["auto", "guidance_merge", "skill_install", "send_text"] as const)
        || typeof raw["required"] !== "boolean"
        || !isStringArrayOf(raw["appliesOn"], ["fresh_start", "restore"] as const)
        || !isOptionalOneOf(raw["kind"], ["file"] as const)) {
        return this.malformedStartupContext(nodeId, "resolved_files_json contains an invalid entry");
      }
      // #261: recognized built-in startup files follow the running install.
      resolvedStartupFiles.push(reanchorBuiltinStartupFile({
        path: raw["path"],
        absolutePath: raw["absolutePath"],
        ownerRoot: raw["ownerRoot"],
        deliveryHint: raw["deliveryHint"],
        required: raw["required"],
        appliesOn: raw["appliesOn"],
        ...(raw["kind"] === "file" ? { kind: "file" as const } : {}),
      }));
    }

    const startupActions: StartupAction[] = [];
    for (const raw of rawActions) {
      if (!isRecord(raw)
        || !isOneOf(raw["type"], ["slash_command", "send_text", "startup_proof"] as const)
        || typeof raw["value"] !== "string"
        || !isOneOf(raw["phase"], ["after_files", "after_ready"] as const)
        || !isStringArrayOf(raw["appliesOn"], ["fresh_start", "restore"] as const)
        || typeof raw["idempotent"] !== "boolean"
        || !isOptionalOneOf(raw["builtin"], ["session_identity"] as const)) {
        return this.malformedStartupContext(nodeId, "startup_actions_json contains an invalid entry");
      }
      startupActions.push({
        type: raw["type"],
        value: raw["value"],
        phase: raw["phase"],
        appliesOn: raw["appliesOn"],
        idempotent: raw["idempotent"],
        ...(raw["builtin"] === "session_identity" ? { builtin: "session_identity" as const } : {}),
      });
    }

    try {
      resolveStartupProof(startupActions, "fresh_start");
    } catch (err) {
      return this.malformedStartupContext(nodeId, (err as Error).message);
    }

    // The plan and the delivery share one list, so a selection saved before the context-entry floor gets it delivered
    // and then recorded by the launch. Reading the saved row doesn't change it.
    const deliveredFiles = withContextEntryFloor(resolvedStartupFiles);
    const startupFiles = deliveredFiles.map((file) => ({
      kind: file.kind,
      path: file.path,
      deliveryHint: file.deliveryHint,
      required: file.required,
      appliesOn: file.appliesOn,
    }));
    const plan: ProjectionPlan = {
      runtime: row.runtime,
      cwd,
      entries,
      startup: { files: startupFiles, actions: startupActions },
      conflicts: [],
      noOps: [],
      diagnostics: [],
    };
    const hash = createHash("sha256")
      .update(JSON.stringify([row.projection_entries_json, row.resolved_files_json, row.startup_actions_json, row.runtime]))
      .digest("hex");
    return { ok: true, context: { plan, resolvedStartupFiles: deliveredFiles, startupActions, runtime: row.runtime, hash } };
  }

  private malformedStartupContext(
    nodeId: string,
    detail: string,
  ): { ok: false; refusal: SeatRefusal } {
    return {
      ok: false,
      refusal: {
        ok: false,
        code: "startup_context_malformed",
        message: `Persisted startup context is malformed for node ${nodeId}: ${detail}.`,
      },
    };
  }

  private async compensateFailedFreshLaunch(input: {
    seat: SeatDescriptor;
    launch: Extract<Awaited<ReturnType<NodeLauncher["launchNode"]>>, { ok: true }>;
    supersededSessionIds: string[];
    retiringGeneration: string | null;
    newGeneration: string | null;
    startupPolicyHash: string;
    model: string | null;
    effort?: string | null;
    advisor?: string | null;
    reason: string;
    operator?: string | null;
    errors: string[];
  }): Promise<"zero" | "attention"> {
    const kill = await this.tmuxAdapter.killSession(input.launch.sessionName);
    const stopped = !kill || kill.ok || kill.code === "session_not_found";
    const errors = stopped
      ? input.errors
      : [...input.errors, `tmux kill-session failed: ${kill.message ?? kill.code}`];
    let persisted: PersistedEvent | null = null;
    const tx = this.db.transaction(() => {
      if (stopped) {
        this.sessionRegistry.updateStatus(input.launch.session.id, "exited");
        this.sessionRegistry.setContinuity(input.launch.session.id, "failed");
        this.sessionRegistry.clearBinding(input.seat.nodeId);
        this.db.prepare(
          "UPDATE nodes SET occupant_lifecycle = 'unknown', continuity_outcome = 'failed' WHERE id = ?",
        ).run(input.seat.nodeId);
      } else {
        this.sessionRegistry.updateStartupStatus(input.launch.session.id, "attention_required");
        this.sessionRegistry.setContinuity(input.launch.session.id, "fresh");
        this.db.prepare(
          "UPDATE nodes SET occupant_lifecycle = 'active', continuity_outcome = 'fresh' WHERE id = ?",
        ).run(input.seat.nodeId);
      }
      persisted = this.eventBus.persistWithinTransaction({
        type: "seat.fresh_launch_failed",
        rigId: input.seat.rigId,
        nodeId: input.seat.nodeId,
        logicalId: input.seat.logicalId,
        sessionName: input.launch.sessionName,
        sessionId: input.launch.session.id,
        supersededSessionIds: input.supersededSessionIds,
        retiringGeneration: input.retiringGeneration,
        newGeneration: input.newGeneration,
        model: input.model,
        effort: input.effort ?? null,
        advisor: input.advisor ?? null,
        startupPolicyHash: input.startupPolicyHash,
        reason: input.reason.trim(),
        operator: input.operator ?? null,
        errors,
      });
    });
    tx();
    if (persisted) this.eventBus.notifySubscribers(persisted);
    return stopped ? "zero" : "attention";
  }

  /**
   * The ONE liveness read both mutating verbs share (fix r1, row 9baac99f):
   * the CLASSIFIED probeSession, never the collapsed hasSession view.
   *   present / absent        → returned for the verb to act on (absent is
   *                             POSITIVE tmux evidence, per OPR.0.5.4.2).
   *   transport_unavailable   → an INDETERMINATE refusal: session existence was
   *                             NOT determined, so neither verb may act — and the
   *                             refusal never routes the operator to a
   *                             destructive verb.
   *   unexpected probe throw  → the same indeterminate refusal (fail closed).
   */
  private async probeLiveness(
    sessionName: string,
    refusalConsequence: string,
    seen?: (probe: SessionProbe) => void,
  ): Promise<{ state: "present" | "absent" } | SeatRefusal> {
    let probe: SessionProbe;
    try {
      probe = await this.tmuxAdapter.probeSession(sessionName);
    } catch (err) {
      return {
        ok: false,
        code: "tmux_probe_failed",
        message: `tmux liveness probe for "${sessionName}" failed (${err instanceof Error ? err.message : String(err)}) — liveness is INDETERMINATE, so ${refusalConsequence}.`,
      };
    }
    seen?.(probe);
    if (probe.state === "transport_unavailable") {
      return {
        ok: false,
        code: "tmux_probe_failed",
        message: `tmux transport unavailable probing "${sessionName}" (${probe.cause}) — session existence was NOT determined (checked: classified tmux probe), so ${refusalConsequence}. Retry when the tmux transport is back.`,
      };
    }
    return { state: probe.state };
  }

  private requireReason(reason: string): SeatRefusal | null {
    if (!reason?.trim()) {
      return { ok: false, code: "missing_reason", message: "An audit reason is required (--reason)." };
    }
    return null;
  }

  /** The claimed-session routes for this seat's rig (see claimedSessionRoutes). */
  private claimedRoutes(seat: SeatDescriptor, sessionName: string): string {
    return claimedSessionRoutes(seat.rigName, sessionName,
      seatProcessOwner(resolveSeatKind(this.sessionRegistry.getBindingForNode(seat.nodeId)?.attachmentType)) === "external");
  }

  async setStartupText(input: { seatRef: string; inspect?: boolean; clearOverride?: boolean; overrideIndex?: unknown; layer: unknown; recipeIndex: unknown; contextIndex: unknown; value: unknown; expectedRevision?: unknown }): Promise<ReturnType<typeof editSavedStartupText> | ReturnType<typeof inspectSavedStartupText> | ReturnType<typeof clearStartupTextOverride> | SeatRefusal | { ok: false; code: string; message: string }> {
    if (!input.inspect && ((!input.clearOverride && (!(["rig", "pod", "member", "context"] as unknown[]).includes(input.layer)
      || !Number.isInteger(input.recipeIndex) || (input.recipeIndex as number) < 0 || typeof input.value !== "string" || !input.value))
      || (input.clearOverride && input.overrideIndex !== undefined ? !Number.isInteger(input.overrideIndex) || (input.overrideIndex as number) < 0 : !Number.isInteger(input.contextIndex) || (input.contextIndex as number) < 0)
      || (input.expectedRevision !== undefined && (typeof input.expectedRevision !== "string" || !input.expectedRevision)))) {
      return { ok: false as const, code: "invalid_startup_text", message: "Supply a layer, two nonnegative action indexes, nonempty text, and an expected revision when applying." };
    }
    const resolved = this.resolveSeat(input.seatRef);
    if ("code" in resolved) return resolved;
    const guard = this.tmuxAdapter.deliveryGuard;
    if (guard && !guard.ownsLifecycle(resolved.nodeId)) return guard.lifecycle([resolved.nodeId], () => this.setStartupText(input));
    if (input.inspect) return inspectSavedStartupText(this.db, resolved.nodeId, resolved.entry.logicalId,
      await this.inspectStartupActions?.(resolved.entry.rigId, resolved.nodeId));
    if (input.clearOverride) return clearStartupTextOverride(this.db, { nodeId: resolved.nodeId, logicalId: resolved.entry.logicalId,
      contextIndex: input.contextIndex as number, ...(typeof input.overrideIndex === "number" ? { overrideIndex: input.overrideIndex } : {}), ...(typeof input.expectedRevision === "string" ? { expectedRevision: input.expectedRevision } : {}) });
    return editSavedStartupText(this.db, { nodeId: resolved.nodeId, logicalId: resolved.entry.logicalId,
      layer: input.layer as StartupTextLayer, recipeIndex: input.recipeIndex as number, contextIndex: input.contextIndex as number,
      value: input.value as string, ...(typeof input.expectedRevision === "string" ? { expectedRevision: input.expectedRevision } : {}) });
  }

  private describe(resolved: ResolvedSeat): SeatDescriptor {
    return {
      rigId: resolved.entry.rigId,
      rigName: resolved.entry.rigName,
      logicalId: resolved.entry.logicalId,
      nodeId: resolved.nodeId,
    };
  }

  private latestSession(nodeId: string): LatestSessionRow | null {
    const row = this.db.prepare(
      `SELECT id, session_name, status, startup_status, origin, created_at, ${sessionCommunityHarnessSelect(this.db, "sessions")} AS community_harness FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1`,
    ).get(nodeId) as LatestSessionRow | undefined;
    return row ?? null;
  }

  /** Migration 200 repairs established earlier successors. A released one still reads claimed; explain that case only
   *  from the same positive evidence, never merely because this node had some earlier handover. */
  private earlierHandoverRefusal(nodeId: string, session: { id: string; session_name: string }, refuses: string): SeatRefusal | null {
    const handover = this.db.prepare(
      `SELECT continuity_outcome, handover_at FROM (${earlierHandoverSuccessorQuery}) WHERE session_id = ? AND node_id = ?`,
    ).get(session.id, nodeId) as { continuity_outcome: string; handover_at: string | null } | undefined;
    if (!handover) return null;
    return {
      ok: false,
      code: "claimed_session",
      message: `Session "${session.session_name}" is recorded as adopted (origin=claimed). The seat's last handover `
        + `(${handover.continuity_outcome}${handover.handover_at ? ` at ${handover.handover_at}` : ""}) is one OpenRig launches, but a `
        + `successor from before OpenRig 0.7.9 keeps the adopted origin — ${refuses}.`,
      guidance: "It keeps that origin until its next launched handover or managed launch.",
    };
  }

  private settingTargetLabel(target: SeatSettingTarget): string {
    return target.nodeId === undefined ? target.seatRef : target.nodeId;
  }

  private resolveSettingTarget(target: SeatSettingTarget): ResolvedSeat | SeatRefusal {
    if (target.nodeId === undefined) return this.resolveSeat(target.seatRef);
    const nodeId = target.nodeId.trim();
    if (!nodeId) return { ok: false, code: "seat_ref_required", message: "node ID is required", guidance: SEAT_LOOKUP_GUIDANCE };
    const row = this.db.prepare(`SELECT n.rig_id FROM nodes n JOIN rigs r ON r.id = n.rig_id
      WHERE n.id = ? AND r.archived_at IS NULL`).get(nodeId) as { rig_id: string } | undefined;
    const entry = row && getNodeInventory(this.db, row.rig_id).find(candidate => candidate.nodeId === nodeId);
    if (!entry) return { ok: false, code: "seat_not_found", message: `Node "${nodeId}" not found in an active rig.`, guidance: SEAT_LOOKUP_GUIDANCE };
    return { entry, nodeId };
  }

  /** #4420 `rig seat move-work`: one seat by canonical session name or logical id, as every seat verb resolves it. */
  resolveSeatForMove(seatRef: string): import("./seat-move-work.js").SeatResolution {
    const resolved = this.resolveSeat(seatRef);
    if (!("entry" in resolved)) return { ok: false, code: resolved.code, message: resolved.message };
    // A declared seat that has never started has no session yet; its canonical name is the one its first launch takes.
    return { ok: true, seat: { nodeId: resolved.nodeId, rigName: resolved.entry.rigName, logicalId: resolved.entry.logicalId,
      canonicalSessionName: resolved.entry.canonicalSessionName ?? deriveCanonicalFromEntry(resolved.entry) } };
  }

  /** The ONE resolution path, mirroring SeatStatusService.findMatches semantics
   *  (seat-status-service.ts) so every seat verb resolves identically: a canonical
   *  `name@rig` ref scopes to that rig's inventory; a bare ref scans all rigs;
   *  matches are by canonicalSessionName or logicalId; >1 match is a listed
   *  ambiguity, never a pick. A name that parse places nowhere is read through
   *  its current binding, the step status reads first (SeatStatusService.currentSeat):
   *  a self-attached tmux session keeps its own name, whose "@" part needn't be its
   *  rig, and status finds the seat by it. Only such a name reads it, so a name
   *  that found a seat here before still finds that seat. */
  private resolveSeat(seatRef: string): ResolvedSeat | SeatRefusal {
    const ref = seatRef?.trim() ?? "";
    if (!ref) {
      return { ok: false, code: "seat_ref_required", message: "seat reference is required", guidance: SEAT_LOOKUP_GUIDANCE };
    }

    const parsed = this.findMatches(ref);
    const current = parsed.length === 0 ? new SeatStatusService({ rigRepo: this.rigRepo }).currentSeat(ref) : null;
    const matches = current ? [current] : parsed;
    if (matches.length === 0) {
      return {
        ok: false,
        code: "seat_not_found",
        message: `Seat "${ref}" not found (checked: canonical session names and logical ids across ${parseSessionName(ref).kind === "canonical" ? "the named rig" : "all rigs"}).`,
        guidance: SEAT_LOOKUP_GUIDANCE,
      };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        code: "seat_ambiguous",
        message: `Seat "${ref}" matched multiple nodes`,
        guidance: SEAT_LOOKUP_GUIDANCE,
        matches: matches.map((entry) => ({
          rig_name: entry.rigName,
          logical_id: entry.logicalId,
          current_occupant: entry.canonicalSessionName,
        })),
      };
    }

    const entry = matches[0]!;
    const nodeRow = this.db.prepare(
      "SELECT id FROM nodes WHERE rig_id = ? AND logical_id = ?",
    ).get(entry.rigId, entry.logicalId) as { id: string } | undefined;
    if (!nodeRow) {
      return { ok: false, code: "seat_not_found", message: `Seat "${ref}" resolved to a node that no longer exists.`, guidance: SEAT_LOOKUP_GUIDANCE };
    }
    return { entry, nodeId: nodeRow.id };
  }

  private findMatches(ref: string): NodeInventoryEntry[] {
    const parsed = parseSessionName(ref);
    if (parsed.kind === "canonical") {
      const localRef = parsed.member;
      const rigs = this.rigRepo.findUnarchivedRigsByName(parsed.rig);
      return rigs.flatMap((rig) => getNodeInventory(this.db, rig.id).filter((entry) =>
        entry.canonicalSessionName === ref
        || deriveCanonicalFromEntry(entry) === ref
        || entry.logicalId === localRef,
      ));
    }
    return this.rigRepo.listRigs().flatMap((rig) =>
      getNodeInventory(this.db, rig.id).filter((entry) =>
        entry.canonicalSessionName === ref || entry.logicalId === ref,
      ),
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasStrings<T extends string>(value: Record<string, unknown>, keys: readonly T[]): value is Record<T, string> & Record<string, unknown> {
  return keys.every((key) => typeof value[key] === "string" && value[key].trim().length > 0);
}

function isProjectionCategory(value: unknown): value is ProjectionEntry["category"] {
  return isOneOf(value, ["skill", "guidance", "subagent", "plugin", "runtime_resource"] as const);
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && allowed.includes(value as T);
}

function isOptionalOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T | undefined {
  return value === undefined || isOneOf(value, allowed);
}

function isStringArrayOf<T extends string>(value: unknown, allowed: readonly T[]): value is T[] {
  return Array.isArray(value) && value.every((entry) => isOneOf(entry, allowed));
}

/** One line naming where the four values agree, and where they can't be seen. */
function effortSummary(saved: EffortResolution, emitted: EffortReport["emitted"], observed: EffortReport["observed"], runtime: string): string {
  const savedText = saved.effective ? `${saved.effective} (${saved.source === "seat_choice" ? "seat choice" : "authored"})` : "no flag (the runtime's own default)";
  if (emitted.state !== "observed") {
    // Only a Pi launch value that can't be read back unambiguously leaves the native turn readable.
    const native = observed.state === "observed" ? `${observed.value} (${observed.source}, ${observed.at})` : "NOT VERIFIED";
    return `Saved: ${savedText}. Launch: unknown (${emitted.detail}) Native effort: ${native}.`;
  }
  const launch = emitted.value ?? "no flag";
  // A Pi saved value the launch guard leaves out never applies, so it isn't reported as pending.
  const launchNote = runtime === "pi" && saved.effective && !piThinkingValue(saved.effective) ? " The saved value isn't sent: it doesn't pass the check set-effort uses (a letter, then up to 31 letters, digits, - or _)."
    : emitted.matchesSaved ? "" : " This differs from the saved value: it applies at the seat's next managed continuation.";
  if (observed.state !== "observed") return `Saved: ${savedText}. Launch sent: ${launch}.${launchNote} Native effort: NOT VERIFIED (${observed.detail})`;
  const sent = observed.matchesEmitted !== false ? observed.value
    : runtime === "pi" ? `${observed.value}, not the ${launch} sent at launch (Pi caps a level the model doesn't offer, ignores one it doesn't know, and the level can change inside the session)`
    : `${observed.value}, not the ${launch} the launch sent (changed or overridden inside the session)`;
  const verdict = observed.outcome === "accepted" ? "accepted by the service for that turn"
    : observed.outcome === "rejected" ? `REJECTED (${observed.detail})`
    : observed.outcome === "failed" || observed.outcome === "interrupted" ? (observed.detail ?? "not judged").replace(/\.$/, "")
    : observed.outcome === "pending" ? "its turn hasn't finished, so not yet known whether it was taken"
    : runtime === "pi" ? "applied level NOT VERIFIED (Pi records the level it requested, not what the provider ran)"
    : "applied level NOT VERIFIED (whether this is after any model fallback isn't shown)";
  return `Saved: ${savedText}. Launch sent: ${launch}.${launchNote} The session sent ${sent} with its latest turn (${observed.source}, ${observed.at}): ${verdict}.`;
}
