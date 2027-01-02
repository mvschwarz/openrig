import { refreshStartupSelection, type ResolveStartupSelection, type RefreshedStartupSelection } from "./startup-selection.js";
import { applyStartupTextOverrides } from "./seat-startup-text.js";
import { captureClaudeContinuation, resolveContinuationModel, withoutSideloadedOptions, type ClaudeContinuationLaunch } from "./claude-continuation-launch.js";
import { codexGuidanceWarning, recordCodexGuidanceWrite, type CodexGuidanceObservation } from "./codex-guidance-budget.js";
import type { HarnessNotStartedReport } from "./harness-not-started-notice.js";
import { observeSolePane } from "./pane-binding-observation.js";
import { automaticRestoreOverrides, type AutomaticSeatReplacement } from "./existing-rig-restore.js";
import { DeliveryGuardError } from "./seat-delivery-guard.js";
import { captureKernelRestoreWitness, probeInterruptedKernelRestore, seatWasReleased, type InterruptedKernelRestore, type KernelRestoreSeat, type KernelRestoreWitness } from "./kernel-restore-recovery.js";
import { restoreRuntimeCompatibilityError } from "./restore-runtime-compatibility.js";
import { leftAttachedReason, restorePermissionSeat } from "./restore-plan-preview.js";
import { planRestorePermission, type RestorePermissionPreview } from "./permission-account.js";
import { assessSnapshotCurrentOccupants, followCurrentSeatSession, sameSessionMovedOn, stoppedSnapshotReason } from "./rehydrate-eligibility.js";
import { nonInterruptiveNotice, nonInterruptiveSummary } from "../adapters/non-interruptive.js";
import { planModelAliasNotice } from "../adapters/yolo-mode.js";
import { effortPrecedence, readSeatEffort, type LaunchEffortSelection } from "./seat-effort.js";
import { checkpointFileName } from "./seat-checkpoint-path.js";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { folderPresent, insideMissingFolder } from "./cwd-resolution.js";
import { SEAT_SKILLS_BOOTSTRAP_BLOCK_ID, ensureSeatSkillPlugin, followSeatSkills, hasFollowingSeatSkills, hasSeatSkillRecords, rehydrateSeatSkills, seatSkillPaths, seatSkillPathsForNode, seatCatalogKeptNote, seatSkillRejectionNotes, seatSkillReplay, writeSeatSkillCatalog, type SeatSkillRehydration, type SeatSkillSelection, writeSeatSkillRouter, seatRouterKeptNote } from "./seat-skill-storage.js";
import type Database from "better-sqlite3";
import { NativePermissionStore } from "./native-permission-store.js";
import { readSeatClaudeMcp, type ClaudeMcp } from "./claude-mcp.js";
import { isLaunchWrapperRuntime, readSeatLaunchWrapper } from "./launch-wrapper.js";
import type { RigRepository } from "./rig-repository.js";
import { storedPoolAdvisories } from "./seat-pool-spec.js";
import { resolvePersistedRestorePosture } from "./permission-policy/persisted-restore-posture.js";
import { claudeResumeRotation, SessionAddressConflict, type SessionRegistry } from "./session-registry.js";
import type { EventBus } from "./event-bus.js";
import { carriesDownSeatResumeSources, type SnapshotRepository } from "./snapshot-repository.js";
import type { SnapshotCapture } from "./snapshot-capture.js";
import type { CheckpointStore } from "./checkpoint-store.js";
import { NO_TERMINAL_LAUNCH_CODES, NOTHING_STOPPED_LAUNCH_CODES, type NodeLauncher } from "./node-launcher.js";
import { noticeLine, type TmuxAdapter } from "../adapters/tmux.js";
import type { ClaudeResumeAdapter } from "../adapters/claude-resume.js";
import type { CodexResumeAdapter } from "../adapters/codex-resume.js";
import { seatRuntimeHome } from "./seat-runtime-home.js";
import { readFreshOccupantRelations } from "./fresh-occupant-relation.js";
import type { PiResumeAdapter } from "../adapters/pi-resume.js";
import type { OmpTuiResumeAdapter } from "../adapters/omp-tui-resume.js";
import type { OmpResumeAdapter } from "../adapters/omp-resume.js";
import type { TranscriptStore } from "./transcript-store.js";
import { claudeForkForResume, forkReopenResult, forkUnavailableMessage, recordForkReopen, type ClaudeForkSession } from "./claude-fork-reopen.js";
import { assessNativeResumeProbe, outputAfterStagedLaunch } from "./native-resume-probe.js";
import { resumeProbeEvidence, type NativeResumeProbeEvidence } from "./native-resume-probe-evidence.js";
import { isVersionFile, resolveClaudeLauncher } from "./claude-launch-record.js";
import { readNativeProcessLaunch, type NativeProcessLaunch } from "./native-process-arguments.js";
import { observeClaudeDelivery, observeClaudeResumeLaunch, processArgv, verifyClaudePaneProcess, verifyClaudePaneRuntime, verifyPaneEmptyShell, verifyPaneIdleShell, type ClaudeLaunchedProcess, type NativeProcessRow } from "./native-process-lineage.js";
import type { NodeBinding } from "./runtime-adapter.js";
import { readNativeExecutablePaths } from "./native-process-executable.js";
import { reanchorBuiltinStartupFile, reanchorShippedProjectionEntry, withContextEntryFloor } from "./builtin-startup-files.js";
import { absentGuidanceBlocks, applySeatSkillsLineRule, seatGuidance, restoreMissingGuidance, missingGuidanceBlocks, guidanceFileSharedByLink, lstatLinkInfo, locatedGuidanceContext } from "./restore-guidance.js";
import { decideManagedBlock, managedBlockRecords } from "./managed-block-records.js";
import type { DesiredClaudeActivityHooks } from "./desired-claude-activity-hooks.js";
import { readFootprintAnswer } from "./footprint-choice.js";
import { SettingsStore } from "./user-settings/settings-store.js";
import type { ResolveClaudeFragments } from "./projection-planner.js";
import type {
  RestoreOutcome,
  RestoreRigResult,
  RestoreResult,
  RestoreNodeResult,
  KeptModel,
  SnapshotData,
  NodeWithBinding,
  Edge,
  Session,
  Checkpoint,
  RestoreSnapshotSelection,
  NodeStartupSnapshot,
  RestoreExcludedNode,
  RestoreKeptDownNode,
  RestoreLeftInPlaceNode,
  RestoreNotStartedNode,
  RestoreValidationBlocker,
  NodeInventoryEntry,
} from "./types.js";
import { AppliedLaunchObservationStore } from "./applied-launch-observation-store.js";
import { isShellForeground } from "./shell-classifier.js";
import { rebindAndVerifyPaneIdentity } from "./seat-attention-reconciler.js";
import { SeatIdentityStore } from "./seat-identity-store.js";
import { SEAT_STARTUP_BLOCKERS, resumingConversationSeats, validatePreRestore } from "./restore-preconditions.js";
import { describePartners, holdsRecordedConversation, pairableConversation } from "./shared-conversation.js";
import { getNodeInventoryForRigs } from "./node-inventory.js";
import { resolveSnapshotRestoreTopology } from "./restore-topology.js";
import { snapshotWithCurrentSeatNames } from "./seat-rename-snapshot.js";
import { hasPendingSeatRenamePaths } from "./seat-rename-paths.js";

// Codex 0.173.0 reports this bounded workspace-discovery failure out of account/read during TUI bootstrap.
const CODEX_WORKSPACE_ROUTING_TIMEOUT = /^Error: account\/read failed(?: during TUI bootstrap)?: (?:account\/read failed: )?workspace routing discovery timed out \(code -32603\)[ \t\r]*$/m;

// L3: result shape for runtime-truth reconciliation. A reconciliation that
// does NOT meet all four evidence preconditions is a no-op with a missing
// reason, NOT an error. Decision 3: terminal post-reconciliation outcome is
// `operator_recovered`; `ready` is forbidden.
export type ReconcileNodeResult =
  | {
      ok: true;
      attemptId: number;
      from: "failed" | "attention_required";
      to: "operator_recovered";
      evidence: import("./runtime-recovery.js").RecoveryEvidence;
    }
  | {
      ok: false;
      code:
        | "node_not_found"
        | "no_attempt"
        | "outcome_not_upgradable"
        | "tmux_session_missing"
        | "binding_mismatch"
        | "process_lineage_mismatch"
        | "fg_process_not_runtime"
        | "resume_token_not_used"
        | "pane_not_usable"
        | "proof_superseded"
        | import("./runtime-recovery.js").RunnerRecoveryFailureCode;
      detail: string;
      probe?: NativeResumeProbeEvidence;
      attemptId?: number;
    };

// Only these edge kinds constrain launch order
const LAUNCH_DEPENDENCY_KINDS = new Set(["delegates_to", "spawned_by"]);
/** A subset launch's refusal (selection_changed) for a saved seat no current seat matches by both id and logical id. */
const SNAPSHOT_SEAT_CHANGED = "A snapshot seat was removed or recreated. Select history for the current seat.";
/** A Claude resume that failed with its conversation saved: a newer Claude Code can resume some conversations an older one
 *  reports as not found, so updating comes before a fresh start, which leaves the saved conversation unused. */
const CLAUDE_UPDATE_AND_RETRY = "If this Claude Code may be older than the one that saved the conversation, update it and retry the restore.";

// OPR.0.5.7.1 consumer alignment: the four-way active-occupant ladder lives
// in the pure leaf module active-occupant.ts, shared with preview, snapshot
// usability, and lifecycle projection. Imported and re-exported here so the
// existing export surface and the execution call sites below are unchanged.
import { resolveActiveSnapshotSession, activeOccupantAmbiguityError, absentSeatResumeHistory, absentSeatResumeHistoryError, freshSeatLaunchCommand, seatStopCommand } from "./active-occupant.js";
import { readStandbyStop, type StandbyStop } from "./seat-standby.js";
import { shellWord } from "../adapters/shell-quote.js";
import { resumeTypeForRuntime } from "./resume-token-validation.js";
import { effectiveRestorePolicy, isOrdinaryTerminalSeat, type RestoreSeatFacts, communityLaunchOnlyRestoreReason } from "./restore-policy.js";
import { communityHarnessOf } from "./built-in-runtimes.js";
import { communityHarnessStopsRestore } from "./community-harness-presets.js";
import { seatAdapter } from "../adapters/community-harness-runtime-adapter.js";
import { claudeSideloadEnabled, pluginPathsOf, sideloadOffExtraSkillsRoots } from "./claude-core-plugin-env.js";
import { seatLaunchAdditionsForLaunch, systemPromptPendingNoteForNode, type SeatLaunchAdditions } from "./seat-launch-additions.js";
import { resolveSeatKind, seatProcessOwner } from "./seat-kinds.js";
import { readRestorePoolState } from "./seat-pool-slots.js";
import { seatEverStarted, stopBeforeStart } from "./seat-stop-before-start.js";
import { piWrittenConversation } from "./pi-written-conversation.js";
import { parseSqliteUtcMs } from "./sqlite-time.js";
export { resolveActiveSnapshotSession } from "./active-occupant.js";
export type { ActiveSnapshotSessionResolution } from "./active-occupant.js";

/** Internal startup-only choice. The caller keeps the opaque review revision;
 * execution keeps the immutable source and node, never rewrites occupancy. */
export interface SelectedRestoreHistory {
  nodeId: string;
  historySessionId: string;
  /** Only the banked-original operation uses current cwd/effort instead of snapshot defaults. */
  currentChoices?: true;
  beforeEffect: () => boolean;
  beforeRegistration: () => boolean;
  beforeNative: (resultSessionId?: string, bindingId?: string) => boolean;
}


/** Restore outcomes that leave a session running (or parked on a prompt), the seats whose continuity notice is armed again. */
const CONTINUITY_ARMED_STATUSES: ReadonlySet<RestoreNodeResult["status"]> = new Set(["resumed", "rebuilt", "fresh-primed", "attention_required", "operator_recovered"]);

/** A seat restored although its tmux liveness probe failed: a failed probe isn't proof of a live seat, so the restore goes on
 *  and says so (subset launch and whole-rig restore alike; the whole-rig restore names the seat's own result). */
/** How many times a whole-rig restore chooses its seat leases before it reports what its re-check found (LeaseChoiceChanged). */
const LEASE_CHOICE_TRIES = 3;

/** Thrown inside the leases, before any change, when the re-check disagrees with the lease choice: restore chooses again. */
class LeaseChoiceChanged extends Error {
  /** `unknownNodeIds`: custody seats whose re-check probe failed, to lease for writing on the next choice. */
  constructor(readonly unknownNodeIds: string[] = []) { super("The seats' state changed between the lease choice and the re-check; choosing the leases again."); }
}

function probeUnknownWarning(logicalId: string, outcome?: string): string {
  // A whole-rig restore reports it after the seat's restore, with what that restore did (a launch, or no session started).
  if (outcome !== undefined) return `liveness_probe_unknown: restore went ahead for '${logicalId}' despite a failed tmux liveness probe; its result: ${outcome}. Verify no live seat was squatted.`;
  return `liveness_probe_unknown: launched '${logicalId}' despite a failed tmux liveness probe — verify no live seat was squatted`;
}

export function rollupRestoreRigResult(nodes: RestoreNodeResult[]): RestoreRigResult {
  if (nodes.length === 0) return "failed";
  // L3: `attention_required` is non-terminal failure (alive but blocked on
  // operator action). It rolls up as `partially_restored`. `operator_recovered`
  // is a clean post-reconciliation outcome and rolls up like `resumed`.
  // A seat left in its external attachment wasn't launched, so it doesn't soften a restore whose every launch failed.
  const launched = nodes.filter((node) => node.status !== "left_attached");
  if (launched.length > 0 && launched.every((node) => node.status === "failed")) return "failed";
  // A seat running without part of its guidance keeps its own status; the rig isn't fully restored.
  if (nodes.some((node) => (node.guidanceGaps?.length ?? 0) > 0)) return "partially_restored";
  // A seat left in its external attachment wasn't restored here: the rig isn't fully restored, and the seat says why.
  if (nodes.some((node) => node.status === "left_attached")) return "partially_restored";
  // Same for an unhealed restore gap (e.g. a current-selection re-apply
  // that was skipped, failed, or threw): the seat runs, but the restore was not whole.
  if (nodes.some((node) => (node.restoreGaps?.length ?? 0) > 0)) return "partially_restored";
  // A fresh launch loses a seat's conversation, except for a terminal seat, which has none.
  const lostConversation = (node: RestoreNodeResult) => (node.status === "fresh" || node.status === "fresh-primed") && !node.noConversation;
  if (nodes.some((node) => lostConversation(node) || node.status === "awaiting-decision" || node.status === "failed" || node.status === "attention_required")) {
    return "partially_restored";
  }
  return "fully_restored";
}

/** OPR.0.4.3.20 FR-7 — restore/launch statuses that mean NO session is running and
 *  the operator must act, or (`left_attached`) that nothing was launched in an external seat's place.
 *  The launch API + CLI must NOT report these as a successful
 *  launch (a subset/single launch that lands `awaiting-decision` is not "Launched"). */
export const NON_RUNNING_LAUNCH_STATUSES: ReadonlySet<string> = new Set([
  "awaiting-decision",
  "attention_required",
  "failed",
  "left_attached",
]);

/** True when a restore/launch status means a session is actually running (a real
 *  successful launch): resumed / rebuilt / fresh / fresh-primed / operator_recovered. */
export function launchStatusIsRunning(status: string): boolean {
  return !NON_RUNNING_LAUNCH_STATUSES.has(status);
}

/** The folder a restore resumes a seat in, as passed to its runtime (Codex's -C): the planned node's cwd, else the live
 *  seat's, else "." for the daemon's own working directory, which the seat's terminal, started with no folder, inherits.
 *  The original-only review reports this same value as the cwd its resume applies. */
export function restoreLaunchCwd(planned: string | null | undefined, live?: string | null): string {
  return planned ?? live ?? ".";
}

/** The facts effectiveRestorePolicy reads for one saved seat: its saved runtime, the runtime it has now, and its recorded sessions. */
function seatFacts(data: SnapshotData, nodeId: string, savedRuntime: string | null, currentRuntime: string | null, declaredRestorePolicy?: string | null): RestoreSeatFacts {
  return { declaredRestorePolicy: declaredRestorePolicy ?? data.nodes.find(node => node.id === nodeId)?.restorePolicy, savedRuntime, currentRuntime, recordedSessions: data.sessions.filter((session) => session.nodeId === nodeId) };
}

/** Whether an automatic periodic carry is still the seat's current resumable session when `rig launch` uses it: capture-time
 *  eligibility can have expired without another tick, and a conversation a fresh launch retired is never resumed. */
export function periodicCarryIsCurrent(db: Database.Database, rigSessions: readonly Session[], rigId: string, nodeId: string,
  carried: Session, liveRuntime: string | null | undefined, savedRuntime: string | null | undefined, declaredRestorePolicy?: string | null): boolean {
  const newest = rigSessions.filter(row => row.nodeId === nodeId)
    .reduce<Session | null>((latest, row) => !latest || row.id > latest.id ? row : latest, null);
  const fresh = readFreshOccupantRelations(db, rigId);
  return !(!absentSeatResumeHistory([carried], nodeId, declaredRestorePolicy) || !newest || newest.id !== carried.id
    || (declaredRestorePolicy ?? newest.restorePolicy ?? "resume_if_possible") !== "resume_if_possible" || newest.status === "superseded"
    || liveRuntime !== savedRuntime
    || (!!newest.resumeToken?.trim() && (newest.resumeToken !== carried.resumeToken || newest.resumeType !== carried.resumeType))
    || (Object.hasOwn(fresh, nodeId) && fresh[nodeId] !== carried.id));
}

/** What `rig launch` does for this node from this snapshot without --fresh, read as the restore path reads it: the
 *  occupant, then the pre-launch stop-and-ask check, then the resume decision (restoreNodeWithCompensation and the
 *  resume step after it). An exited agent's message offers stop-then-launch as a resume only when this says so. */
export function snapshotLaunchOutcome(data: SnapshotData, nodeId: string, runtime: string | null, savedRuntime: string | null, resumePeriodicCarry = false, declaredRestorePolicy?: string | null,
  /** #5224: whether the occupant's own launch named a session file Pi has written, which restore resumes though no token
   *  was stored (pi-written-conversation.ts). */
  writtenConversation?: (session: Session, runtime: string | null) => boolean):
  { kind: "resume"; writtenFile?: true } | { kind: "fresh" | "decision" | "unrecoverable"; why: string } {
  const occupant = resolveActiveSnapshotSession(data, nodeId);
  if (occupant.kind === "ambiguous") return { kind: "unrecoverable", why: "can't tell which saved session is this seat's" };
  const session = occupant.kind === "resolved" ? occupant.session
    : occupant.kind === "none" && resumePeriodicCarry ? data.periodicResumeSourcesByNode?.[nodeId] ?? null : null;
  if (session && session.nodeId !== nodeId) return { kind: "decision", why: "the periodic resume source belongs to another agent" };
  const runtimeError = restoreRuntimeCompatibilityError(runtime,
    data.nodeStartupContext?.[nodeId]?.runtime);
  if (runtimeError) return { kind: "decision", why: runtimeError };
  const facts = seatFacts(data, nodeId, savedRuntime, runtime, declaredRestorePolicy);
  const policy = effectiveRestorePolicy(facts, session?.restorePolicy);
  if (!session) {
    // The restore's own rule for a seat stopped at capture whose earlier occupant left a token.
    const prior = occupant.kind === "none" && policy === "resume_if_possible"
      ? data.periodicResumeSourcesByNode?.[nodeId] ?? absentSeatResumeHistory(data.sessions, nodeId, facts.declaredRestorePolicy) : null;
    return prior
      ? { kind: "decision", why: `had no running occupant for this seat when it was taken, but an earlier occupant left a '${prior.resumeType}' resume token` }
      : { kind: "fresh", why: "saves no session for this seat" };
  }
  if (policy !== "resume_if_possible") return { kind: "fresh", why: `saves this seat with restore policy '${policy}'` };
  if (communityHarnessOf(session.communityHarness, runtime) && communityHarnessStopsRestore(runtime, session.resumeType, session.resumeToken)) {
    return { kind: "decision", why: "is a community harness whose preset can't resume this seat's saved conversation (launch-only, or the id isn't this harness's own)" };
  }
  if (!session.resumeToken) {
    // As restore's pre-launch stop does: a tokenless built-in Pi occupant resumes the session file Pi wrote for it.
    return occupant.kind === "resolved" && writtenConversation?.(session, runtime) ? { kind: "resume", writtenFile: true }
      : { kind: "decision", why: "has no resume token for this seat" };
  }
  if (!session.resumeType || session.resumeType === "none") return { kind: "fresh", why: "records no resume source for this seat" };
  return { kind: "resume" };
}

/** #2940: how a keep_alive relaunch refused for a daemon shutdown undid what it started. `compensated`: every shell it
 *  started was stopped (tmux confirmed it) and the seat's prior state was put back. `unconfirmed`: the name of a shell
 *  whose stop tmux didn't confirm, left in place with its session record and binding. */
type ShutdownRollback = { compensated: boolean; unconfirmed?: string };
/** A seat's session as it was before a launch changed it, so a launch that doesn't go ahead can put it back exactly. */
type PriorSession = { id: string; status: string; endedAt: string | null };

export interface NarrowLaunchResult {
  ok: boolean;
  planOnly?: boolean;
  code?: string;
  message?: string;
  launched?: RestoreNodeResult[];
  held?: Array<{ nodeId: string; logicalId: string; reason: string }>;
  alreadyRunning?: Array<{ nodeId: string; logicalId: string }>;
  /** The notice for targets this launch left as bare shells: who was told, and the seats with no single destination. */
  harnessNotStarted?: HarnessNotStartedReport;
  failedTargets?: Array<{ nodeId: string; logicalId: string; reason: string }>;
  /** In a plan, each target's `permission`: what this launch will start it with (absent for a seat it leaves attached). */
  targetNodes?: Array<{ nodeId: string; logicalId: string; permission?: RestorePermissionPreview }>;
  unmatchedIds?: string[];
  warnings?: string[];
  snapshotSelection?: RestoreSnapshotSelection;
  nonTargetEffects?: {
    mode: "unchanged" | "detach_and_hold";
    reason: string | null;
    affected: Array<{ nodeId: string; logicalId: string; reason: string }>;
    condition?: string;
  };
}

export interface RestoreOrchestratorDeps {
  db: Database.Database;
  rigRepo: RigRepository;
  sessionRegistry: SessionRegistry;
  eventBus: EventBus;
  snapshotRepo: SnapshotRepository;
  snapshotCapture: SnapshotCapture;
  checkpointStore: CheckpointStore;
  nodeLauncher: NodeLauncher;
  tmuxAdapter: TmuxAdapter;
  claudeResume: ClaudeResumeAdapter;
  codexResume: CodexResumeAdapter;
  /** OPR.0.4.6.PI1 FR-6 — optional so older wiring/tests keep working; a Pi
   *  resume without the adapter falls through to the honest no-adapter error. */
  piResume?: PiResumeAdapter;
  ompResume?: OmpResumeAdapter;
  ompTuiResume?: OmpTuiResumeAdapter;
  transcriptStore?: TranscriptStore;
  serviceOrchestrator?: import("./service-orchestrator.js").ServiceOrchestrator;
  listProcesses?: () => Promise<Array<{ pid: number; ppid: number; command: string }>>;
  /** The OS's file for each process (default: read from the OS). A process listing doesn't always name it. */
  readExecutablePaths?: (pids: number[]) => Promise<Map<number, string>>;
  /** A process's launch argv and environment (default: read from the OS; null when unreadable). */
  readProcessLaunch?: (pid: number) => Promise<NativeProcessLaunch | null>;
  /** The pool's already-issued calls after rig down, before restore takes lifecycle leases. No new stop is issued. */
  awaitSeatPoolSettlements?: (rigId: string) => Promise<void>;
  /** Rebuild a deliberate fresh pod-aware launch from its persisted recipe (in `opts.cwdOverride` when this run has one).
   *  #3253: the restore passes "recovery", so a process limit that can't be applied doesn't stop the seat; the notice
   *  comes back in `processLimits`. */
  freshLaunch?: (rigId: string, nodeId: string, opts?: {
    processLimitsMode?: import("../adapters/tmux.js").ProcessLimitsMode;
    cwdOverride?: string;
    /** Keep the restore's bound terminal and scrollback for an in-place fresh launch. */
    keepPane?: string;
    /** The selected retained terminal name, paired with keepPane. */
    sessionName?: string;
    /** #2940: asked just before the native dispatch into the new shell; false dispatches nothing. Absent asks nothing. */
    beforeNativeDispatch?: () => boolean;
    /** Told the new session's id as soon as its row is committed (NodeLauncher's onSessionRegistered). */
    onSessionRegistered?: (sessionId: string) => void;
    /** A model given for this launch only (`keepModel`), launched in place of the seat's own; nothing is saved. */
    model?: string;
  }) => Promise<{
    status: "launched" | "failed" | "attention_required";
    error?: string;
    warnings?: string[];
    processLimits?: import("../adapters/tmux.js").SeatProcessLimitsNotice;
    /** #4475: startup's own final seat-catalog scan ran in this launch, so its rejection notes are in `warnings`. */
    seatCatalogScanned?: true;
  }>;
  /** Return whether a persisted fresh launch can be attempted without discarding the current pane. */
  freshLaunchAvailable?: (rigId: string, nodeId: string) => boolean;
  /** A seat's skill selection as its spec says today (from its launch recipe), so skills that follow their source
   *  (`on_restore: follow_source`) come back with today's bytes and today's selection. Absent: saved selection only. */
  seatSkillSelection?: (rigId: string, nodeId: string) => Promise<{ ok: true; selection: SeatSkillSelection } | { ok: false; reason: string }>;
  resolveStartupSelection?: ResolveStartupSelection;
  resolveClaudeFragments?: ResolveClaudeFragments;
  /** Arms the seat's continuity notice (its `managed-compaction` or `apprentice-handover` jobs) for the occupant a restore just
   *  started, the way a first start from the spec does, reconciled by the seat's stable address so a repeat leaves one job.
   *  Resolves to a warning to report, or null. Absent: nothing is armed on restore. A failure never fails the restore. */
  armContinuity?: (rigId: string, nodeId: string) => Promise<string | null>;
  /** Where the person's seat-skills line answer is read (default: the OpenRig settings). */
  routerLineSettings?: Pick<SettingsStore, "resolveOne">;
  /** Read-only current authored selection for Claude activity hooks (the
   *  restore-check precedent, shared via desired-claude-activity-hooks).
   *  Absent in older wiring/tests: the current selection is unknown, so a
   *  missing saved marker is reported, never guessed. */
  getDesiredClaudeActivityHooks?: (nodeId: string) => DesiredClaudeActivityHooks;
  /** Tells the resolved escalation owners which seats an attempt left with no agent running: bare shells, and seats whose
   *  failed resume was rolled back (noticeHarnessNotStarted). */
  harnessNotStartedNotice?: (input: { rigId: string; attempt: string; seats: Array<{ nodeId: string; logicalId: string; cause?: string; rolledBack?: true }> }) => Promise<HarnessNotStartedReport>;
  /** Tells a seat restored with its own conversation what OpenRig changed for it since it began (seat-freshness): the blocks
   *  the repair before its launch refreshed or kept, and for a Codex seat the file of OpenRig's current blocks. Called once
   *  the result is known; never awaited by the restore. */
  seatFreshness?: (input: { rigId: string; nodeId: string; logicalId: string; storageKey?: string; runtime: string | null; sessionName: string;
    startupCtx: NodeStartupSnapshot | null; cwd: string | null | undefined;
    guidance?: { file: string; updated: string[]; kept: string[] };
    /** Whether the person answered yes to the seat-skills line, as the restore's own guidance repair reads it. */
    seatSkillsLineYes?: boolean;
    /** The session the resume launched: its own launch record already names the daemon's CLI, so the seat's rig command
     *  before the resume is the launch before it. */
    launchedSessionId?: string }) => Promise<unknown>;
}

/** #4475 r2: startup's own final catalog scan ran and named each file once, so the early scan's notes, exactly as added
 *  to `warnings`, go. When it didn't run, they stand. */
function dropEarlyCatalogRejections(warnings: string[] | undefined, early: string[] | undefined, scanned: boolean | undefined): void {
  if (!scanned || !early?.length || !warnings) return;
  for (const note of early) { const at = warnings.indexOf(note); if (at >= 0) warnings.splice(at, 1); }
}

export class RestoreOrchestrator {
  readonly db: Database.Database;
  private activeRestores = new Set<string>();
  /** #3039: per node, the guidance blocks its resumed launch carried, which the check after the launch doesn't look for in
   *  the repository file. */
  private launchGuidanceBlocks = new Map<string, Set<string>>();
  /** Per node, what the guidance repair before its resumed launch did, for the seat's freshness notice after the launch. */
  private guidanceRepairs = new Map<string, { file: string; updated: string[]; kept: string[] }>();
  private rigRepo: RigRepository;
  private sessionRegistry: SessionRegistry;
  private eventBus: EventBus;
  private snapshotRepo: SnapshotRepository;
  private snapshotCapture: SnapshotCapture;
  private nodeLauncher: NodeLauncher;
  private tmuxAdapter: TmuxAdapter;
  private claudeResume: ClaudeResumeAdapter;
  private codexResume: CodexResumeAdapter;
  private piResume: PiResumeAdapter | null;
  private ompTuiResume: OmpTuiResumeAdapter | null;
  private ompResume: OmpResumeAdapter | null;
  private transcriptStore: TranscriptStore | null;
  private serviceOrchestrator: import("./service-orchestrator.js").ServiceOrchestrator | null;
  private listProcesses: (() => Promise<Array<{ pid: number; ppid: number; command: string }>>) | undefined;
  private readExecutablePaths: (pids: number[]) => Promise<Map<number, string>>;
  private readProcessLaunch: (pid: number) => Promise<NativeProcessLaunch | null>;
  private freshLaunch: RestoreOrchestratorDeps["freshLaunch"];
  private freshLaunchAvailable: RestoreOrchestratorDeps["freshLaunchAvailable"];
  private seatSkillSelection: RestoreOrchestratorDeps["seatSkillSelection"];
  private resolveStartupSelection: ResolveStartupSelection | undefined;
  private resolveClaudeFragments: RestoreOrchestratorDeps["resolveClaudeFragments"];
  private armContinuity: RestoreOrchestratorDeps["armContinuity"];
  private routerLineSettings: Pick<SettingsStore, "resolveOne"> | undefined;
  private getDesiredClaudeActivityHooks: RestoreOrchestratorDeps["getDesiredClaudeActivityHooks"];
  private appliedLaunchStore: AppliedLaunchObservationStore;
  private harnessNotStartedNotice: RestoreOrchestratorDeps["harnessNotStartedNotice"];
  private seatFreshness: RestoreOrchestratorDeps["seatFreshness"];
  private awaitSeatPoolSettlements: RestoreOrchestratorDeps["awaitSeatPoolSettlements"];

  constructor(deps: RestoreOrchestratorDeps) {
    if (deps.db !== deps.rigRepo.db) {
      throw new Error("RestoreOrchestrator: rigRepo must share the same db handle");
    }
    if (deps.db !== deps.sessionRegistry.db) {
      throw new Error("RestoreOrchestrator: sessionRegistry must share the same db handle");
    }
    if (deps.db !== deps.eventBus.db) {
      throw new Error("RestoreOrchestrator: eventBus must share the same db handle");
    }
    if (deps.db !== deps.snapshotRepo.db) {
      throw new Error("RestoreOrchestrator: snapshotRepo must share the same db handle");
    }
    if (deps.db !== deps.checkpointStore.db) {
      throw new Error("RestoreOrchestrator: checkpointStore must share the same db handle");
    }
    if (deps.db !== deps.snapshotCapture.db) {
      throw new Error("RestoreOrchestrator: snapshotCapture must share the same db handle");
    }
    if (deps.db !== deps.nodeLauncher.db) {
      throw new Error("RestoreOrchestrator: nodeLauncher must share the same db handle");
    }

    this.db = deps.db;
    this.awaitSeatPoolSettlements = deps.awaitSeatPoolSettlements;
    this.rigRepo = deps.rigRepo;
    this.sessionRegistry = deps.sessionRegistry;
    this.eventBus = deps.eventBus;
    this.snapshotRepo = deps.snapshotRepo;
    this.snapshotCapture = deps.snapshotCapture;
    this.nodeLauncher = deps.nodeLauncher;
    this.tmuxAdapter = deps.tmuxAdapter;
    this.claudeResume = deps.claudeResume;
    this.codexResume = deps.codexResume;
    this.piResume = deps.piResume ?? null;
    this.ompTuiResume = deps.ompTuiResume ?? null;
    this.ompResume = deps.ompResume ?? null;
    this.transcriptStore = deps.transcriptStore ?? null;
    this.serviceOrchestrator = deps.serviceOrchestrator ?? null;
    this.listProcesses = deps.listProcesses;
    this.readExecutablePaths = deps.readExecutablePaths ?? readNativeExecutablePaths;
    this.readProcessLaunch = deps.readProcessLaunch ?? readNativeProcessLaunch;
    this.freshLaunch = deps.freshLaunch;
    this.freshLaunchAvailable = deps.freshLaunchAvailable;
    this.seatSkillSelection = deps.seatSkillSelection;
    this.resolveClaudeFragments = deps.resolveClaudeFragments;
    this.resolveStartupSelection = deps.resolveStartupSelection;
    this.armContinuity = deps.armContinuity;
    this.getDesiredClaudeActivityHooks = deps.getDesiredClaudeActivityHooks;
    this.harnessNotStartedNotice = deps.harnessNotStartedNotice;
    this.seatFreshness = deps.seatFreshness;
    this.routerLineSettings = deps.routerLineSettings;
    this.appliedLaunchStore = new AppliedLaunchObservationStore(deps.db);
  }

  /** Read-only structural adapter check for a recorded native resume identity.
   * Launch preparation and native existence checks remain on the execution path. */
  canAttemptRecordedResume(runtime: string | null, resumeType: string | null, resumeToken: string | null): boolean {
    if (typeof resumeToken !== "string" || !resumeToken.trim()) return false;
    if (runtime === "openshell-claude") return resumeType === "community:openshell-claude";
    if (runtime === "codex") return resumeType === "codex_id" && this.codexResume.canResume(resumeType, resumeToken);
    if (runtime === "claude-code") return this.claudeResume.canResume(resumeType, resumeToken);
    return false;
  }

  async restore(snapshotId: string, opts?: {
    adapters?: Record<string, import("./runtime-adapter.js").RuntimeAdapter>;
    fsOps?: { exists(path: string): boolean };
    /**
     * OPR.0.3.4.2 — operation B opt-in: logical ids the operator explicitly
     * asked to fresh-prime (`rig up --existing <rig> --fresh <seat...>`).
     * Listed seats skip the resume attempt and launch a deliberate
     * blank-slate session, reported as `fresh-primed`. Unlisted unresumable
     * resume-policy seats STOP as `awaiting-decision` instead.
     */
    freshLogicalIds?: string[];
    /** Explicit existing-rig up only: include proved original-occupant stops. */
    preserveStoppedInitial?: boolean;
    /** Internal unattended entry; explicit requests coordinate before taking seat leases. */
    automatic?: boolean;
    /** Internal: this call runs inside the seat leases restore itself chose (below), so it doesn't choose them again. */
    leasesTaken?: boolean;
    /** Seats that took their lease inside the leased restore (added while the leases were taken), each once. */
    lateLeased?: string[];
    /** The last lease choice, after its move budget: nothing asks for another choice, and a late seat takes only custody. */
    leaseFinal?: boolean;
    /** Seats a lease choice's look found live, for the words about a seat whose re-check then failed. */
    leaseSeenLive?: string[];
    /** Internal: a later lease choice is still possible, so a re-check that disagrees with this one asks for it (LeaseChoiceChanged). */
    leaseChoiceRetry?: boolean;
    /** Internal: seats the guard refused to write to (input present or unreadable); a failed re-check probe doesn't ask to
     *  write them again. */
    leaseGuardRefused?: string[];
    /** Exact automatic attempt selected after startup reconciliation. */
    interruptedKernelRestore?: InterruptedKernelRestore;
    /** Internal exact occupants selected after the unattended attempt has settled. */
    automaticReplacements?: AutomaticSeatReplacement[];
    /** Explicit rig launch choice; persisted only after restore preconditions pass. */
    nonInterruptive?: boolean;
    /** `rig up <rig> --existing --cwd <dir>`: every seat this restore launches starts there, for this run only (the
     *  seats' saved directories stay as they are), as `--cwd` does for a new launch. */
    cwdOverride?: string;
    /** Selection evidence from an automatic caller. Direct restore defaults
     * to explicit because its public door names the snapshot id. */
    snapshotSelection?: RestoreSnapshotSelection;
    /**
     * L3: fired with the persisted `restore.started` event seq as soon as the
     * orchestrator commits to running per-node restore. Routes use this to
     * return `attemptId` to the client immediately while per-node work
     * continues in the background.
     */
    onAttemptStarted?: (attemptId: number) => void;
    /** Told each session this restore launches, as soon as its row is committed. */
    onSessionLaunched?: (nodeId: string, sessionId: string) => void;
  }): Promise<RestoreOutcome> {
    // 1. Load snapshot
    const snapshot = this.snapshotRepo.getSnapshot(snapshotId);
    if (!snapshot) {
      return { ok: false, code: "snapshot_not_found", message: `Snapshot ${snapshotId} not found` };
    }

    snapshot.data = snapshotWithCurrentSeatNames(this.db, snapshot.data);
    const rigId = snapshot.rigId;
    let rig = this.rigRepo.getRig(rigId);
    if (!rig) {
      return { ok: false, code: "rig_not_found", message: `Rig ${rigId} not found` };
    }
    const guard = this.tmuxAdapter.deliveryGuard;
    // #4095's late comeback stops its own session. Wait for that existing call before taking any lifecycle lease:
    // its compensating stop needs the same lease. The recursive leased restore must not await it again.
    const insideLease = guard && rig.nodes.some(node => guard.ownsCustody(node.id));
    if (this.awaitSeatPoolSettlements && !insideLease) {
      try { await this.awaitSeatPoolSettlements(rigId); }
      catch (error) { console.warn("[restore] pool settlement wait failed; checking current sessions", error); }
      rig = this.rigRepo.getRig(rigId);
      if (!rig) return { ok: false, code: "rig_not_found", message: `Rig ${rigId} not found` };
    }
    if (!opts?.automatic && !opts?.automaticReplacements) {
      const overrides = await automaticRestoreOverrides({ rigRepo: this.rigRepo, snapshotRepo: this.snapshotRepo }, rigId, opts);
      if (overrides.refusal) return { ok: false, code: "rig_not_stopped", message: overrides.refusal };
      opts = { ...opts, automaticReplacements: overrides.replacements };
    }
    const replacements = opts?.automaticReplacements ?? [];
    const selectedIds = new Set(replacements.map(target => target.nodeId));
    // Only this invocation's resume input changes; historical snapshots remain immutable.
    if (replacements.length) {
      snapshot.data = structuredClone(snapshot.data);
      snapshot.data.topologyRoster = { version: 1, source: "operator_explicit", intendedNodeIds: [...selectedIds] };
      for (const target of replacements.filter(target => target.corrected)) {
        const active = resolveActiveSnapshotSession(snapshot.data, target.nodeId);
        if (active.kind !== "resolved") return { ok: false, code: "restore_error", message: "Corrected seat has no unambiguous snapshot occupant; nothing replaced." };
        active.session.resumeType = target.resumeType;
        active.session.resumeToken = target.resumeToken;
      }
    }
    const guardedIds = rig.nodes.filter(node => !replacements.length || selectedIds.has(node.id)).map(node => node.id);
    // Inside the leased restore, a seat added while the leases were taken (a member added, or a seat recreated under its
    // logical id) holds none. It takes its own here, as the choice below would have given it, before anything writes to it;
    // the guard's lifecycle() leaves the leases already held alone. It runs once per lease choice: a seat that appears again after
    // it (something recreating it during every lease call brings a new id each time) holds no lease and isn't launched (below).
    const unleased = guard && opts?.leasesTaken && !replacements.length && !opts?.lateLeased
      ? guardedIds.filter(id => !guard.ownsLifecycle(id) && !guard.ownsCustody(id)) : [];
    if (guard && unleased.length) {
      const look = await this.liveNodeIds(rigId);
      const custodyOnly = unleased.filter(id => opts?.leaseFinal || look.live.has(id) || (opts?.leaseGuardRefused ?? []).includes(id));
      return guard.lifecycle(unleased.filter(id => !custodyOnly.includes(id)),
        () => this.restore(snapshotId, { ...opts, lateLeased: [...(opts?.lateLeased ?? []), ...unleased] }), custodyOnly);
    }
    if (guard && !opts?.leasesTaken && guardedIds.some(id => !guard.ownsLifecycle(id))) {
      // Only the seats this restore may launch get a writing lease. A seat whose session is live now is only recorded (left in
      // place, below), so it gets a custody lease, which never types: a draft-aware or paused live seat doesn't refuse the
      // whole restore. The classification runs again under the leases, and a seat that changed meanwhile is handled as that
      // re-check finds it. An explicit replacement keeps its writing leases on every selected seat.
      // When the re-check disagrees with this choice before any change (a custody seat no longer live), or the guard refuses a
      // writing lease (a draft-aware seat that came up since the look), the leases are given back and chosen again, up to
      // LEASE_CHOICE_TRIES times. After the last, the re-check's findings are reported as they are.
      // A seat whose last re-check under a custody lease was a failed probe isn't proven live, so it isn't left down
      // unrestored: the next choice gives it a writing lease whatever the look says (`writeUnknown`), and it goes through the
      // ordinary restore with the probe warning. Only the guard refusing to write to that seat (draft-aware, its input present
      // or unreadable) keeps it out: that seat alone goes back to custody (`guardRefused`) and is named. Each seat moves each
      // way at most once.
      // Each choice reads the rig's seats again, so a seat added while an earlier choice's leases were taken joins this one with
      // the same state (writeUnknown, guardRefused) as any other seat.
      // Those moves are bounded by a fixed budget set here, two for each seat the restore started with (the most its own seats
      // can use), since a seat recreated during every lease call brings a new id each time. When it's spent, one last choice
      // (`final`) gives every seat that wasn't there at the start, or is live, or was refused, a custody lease, and asks for no
      // further choice: an unknown seat is named as not started and its peers restore. In that choice only the starting seats
      // hold writing leases, so a refusal there moves one of them to custody, at most once each.
      const writeUnknown = new Set<string>(), guardRefused = new Set<string>();
      const startingIds = new Set(guardedIds), seenLive = new Set<string>();
      let tries = LEASE_CHOICE_TRIES, moves = 2 * startingIds.size, final = false;
      for (let first = true; ; first = false) {
        if (!first && !replacements.length) {
          const current = this.rigRepo.getRig(rigId);
          if (current) guardedIds.splice(0, guardedIds.length, ...current.nodes.map(node => node.id));
        }
        const look = replacements.length ? { live: new Set<string>(), unknown: new Set<string>() } : await this.liveNodeIds(rigId);
        for (const id of look.live) seenLive.add(id);
        const liveNow = new Set([...look.live].filter(id => !writeUnknown.has(id)).concat([...guardRefused]));
        const custody = (id: string) => liveNow.has(id) || (final && !startingIds.has(id));
        try {
          return await guard.lifecycle(guardedIds.filter(id => !custody(id)),
            () => this.restore(snapshotId, { ...opts, leasesTaken: true, ...(replacements.length ? {} : {
              ...(final ? { leaseFinal: true } : tries > 1 ? { leaseChoiceRetry: true } : {}), leaseGuardRefused: [...guardRefused], leaseSeenLive: [...seenLive] }) }),
            guardedIds.filter(custody));
        } catch (error) {
          if (replacements.length || (final && error instanceof LeaseChoiceChanged)) throw error;
          // A seat moves to a writing lease once; a retry that names only seats already moved counts as an ordinary try.
          if (error instanceof LeaseChoiceChanged && error.unknownNodeIds.some(id => !writeUnknown.has(id) && !guardRefused.has(id))) {
            for (const id of error.unknownNodeIds) if (!guardRefused.has(id)) writeUnknown.add(id);
            if (--moves <= 0) final = true;
            continue;
          }
          if (error instanceof LeaseChoiceChanged && tries > 1) { tries--; continue; }
          // The last ordinary try still found an unknown seat under custody: one last choice, which asks for no other.
          if (error instanceof LeaseChoiceChanged) { final = true; continue; }
          if (error instanceof DeliveryGuardError && error.code === "draft_aware_lifecycle") {
            // The refusal names its seat: only that one goes to custody, and the rest keep their writing leases. A refusal
            // that names none (an older guard) can be about any seat whose liveness couldn't be read, so those go instead.
            const refused = error.nodeId ? (guardRefused.has(error.nodeId) ? [] : [error.nodeId])
              : [...new Set([...writeUnknown, ...look.unknown])].filter(id => !guardRefused.has(id));
            if (refused.length) {
              for (const id of refused) { guardRefused.add(id); writeUnknown.delete(id); }
              // In the last choice only starting seats hold writing leases, so a refusal moves on only when it moves one of them;
              // one that names late seats alone (an unnamed refusal) spends the ordinary tries below.
              if (!final) { if (--moves <= 0) final = true; continue; }
              if (refused.some(id => startingIds.has(id))) continue;
            }
            if (tries > 1) { tries--; continue; }
          }
          throw error;
        }
      }
    }
    const selectionOutcome = opts?.snapshotSelection ? null : this.snapshotRepo.selectRestoreUsable(rigId, snapshotId);
    if (selectionOutcome && !selectionOutcome.ok) return selectionOutcome;
    const snapshotSelection = opts?.snapshotSelection ?? selectionOutcome?.selection;

    // Classify DB-running sessions against tmux reality WITHOUT mutating DB.
    // This determines whether the rig is safe to restore before any state
    // changes occur — critical for pre_restore snapshot ordering (snapshot
    // must capture original DB state, not post-reconciliation state).
    const classification = await this.classifyRunningSessions(rigId, replacements.length ? selectedIds : undefined);
    // An explicit replacement of startup's exact occupants keeps its own check: any other live or unknown session refuses it.
    if (replacements.length && (classification.unknown.length > 0 || classification.live.some(id => !replacements.some(target => target.sessionId === id)))) {
      return { ok: false, code: "rig_not_stopped", message: `Rig ${rigId} has live sessions. Stop the rig with 'rig down' before restoring, or use the latest auto-pre-down snapshot.` };
    }
    // A whole-rig restore doesn't stop for one seat. A seat whose session is confirmed live is left as it is, named, and
    // not launched, detached or stopped; a live terminal isn't proof its agent runs, so it isn't reported as restored or
    // running. A seat whose liveness probe failed goes through the ordinary restore, as a subset launch does, with a warning
    // (probeUnknownWarning): a failed probe isn't proof of a live seat.
    const rigSessions = new Map(this.sessionRegistry.getSessionsForRig(rigId).map(session => [session.id, session]));
    const leftInPlace: RestoreLeftInPlaceNode[] = [];
    if (!replacements.length) {
      for (const sessionId of classification.live) {
        const session = rigSessions.get(sessionId);
        const node = session && rig.nodes.find(current => current.id === session.nodeId);
        if (!session || !node || leftInPlace.some(seat => seat.nodeId === node.id)) continue;
        leftInPlace.push({ nodeId: node.id, logicalId: node.logicalId, sessionName: session.sessionName, reason: "its session is live, so restore left it as it is" });
      }
    }
    const leftInPlaceIds = new Set(leftInPlace.map(seat => seat.nodeId));
    // A seat that was live when the leases were chosen holds only a custody lease. If the re-check no longer finds it live,
    // restore asks for a new lease choice before any change while one is left (above). After the last, it doesn't launch the
    // seat on that lease: a confirmed-absent session is marked detached, as a subset launch marks a dead non-target, and a
    // failed probe leaves it as it is. Either way the seat is named, and the rig isn't read as fully restored.
    // A seat with no lease at all (it appeared after this choice's late-lease step) is handled the same way: it isn't written to.
    const endedBeforeLease = guard && !replacements.length
      ? rig.nodes.filter(node => !guard.ownsLifecycle(node.id) && !leftInPlaceIds.has(node.id)) : [];
    const unknownNodeIds = new Set(classification.unknown.flatMap(sessionId => rigSessions.get(sessionId)?.nodeId ?? []));
    if (endedBeforeLease.length && opts?.leaseChoiceRetry) throw new LeaseChoiceChanged();
    // After the last ordinary choice, a custody seat whose re-check probe failed asks for one more choice with a writing lease,
    // unless the guard has already refused to write to it.
    const guardRefusedIds = new Set(opts?.leaseGuardRefused ?? []);
    const unknownUnderCustody = endedBeforeLease.filter(node => unknownNodeIds.has(node.id) && !guardRefusedIds.has(node.id));
    if (unknownUnderCustody.length && !opts?.leaseFinal) throw new LeaseChoiceChanged(unknownUnderCustody.map(node => node.id));
    const endedBeforeLeaseIds = new Set(endedBeforeLease.map(node => node.id));
    // Restore plans from the snapshot's node ids and launches by logical id, so the seats it leaves alone are matched by logical
    // id too: a seat recreated after the snapshot, under a new node id, is still the same seat.
    const untouchedLogicalIds = new Set([...leftInPlace.map(seat => seat.logicalId), ...endedBeforeLease.map(node => node.logicalId)]);
    const probeUnknownLogicalIds = [...new Set(classification.unknown.flatMap(sessionId => {
      const nodeId = rigSessions.get(sessionId)?.nodeId;
      const node = nodeId && !leftInPlaceIds.has(nodeId) && !endedBeforeLeaseIds.has(nodeId) ? rig.nodes.find(current => current.id === nodeId) : undefined;
      return node ? [node.logicalId] : [];
    }))];
    const withLeftInPlace = leftInPlace.length > 0 ? { leftInPlace } : {};
    // The seats this restore leaves down without starting are recorded per seat, with why, as well as named in a warning.
    const notStarted: RestoreNotStartedNode[] = endedBeforeLease.map(node => ({ nodeId: node.id, logicalId: node.logicalId,
      reason: unknownNodeIds.has(node.id) ? (guardRefusedIds.has(node.id) ? "guard_refused" : "probe_failed") : "ended" }));
    const withNotStarted = notStarted.length > 0 ? { notStarted } : {};
    // Recheck the interrupted attempt with the seat leases held, before any restore mutation.
    let kernelRecovery: KernelRestoreWitness | undefined;
    if (opts?.interruptedKernelRestore) {
      const probe = await probeInterruptedKernelRestore(this.db, this.rigRepo, this.sessionRegistry, rigId,
        name => this.tmuxAdapter.probeSession(name));
      if (!opts.automatic || probe.kind !== "ready" || probe.attempt.attemptId !== opts.interruptedKernelRestore.attemptId
        || probe.attempt.snapshotId !== snapshotId) {
        return { ok: false, code: "rig_not_stopped", message: "The interrupted kernel restore no longer owns the same seats or their terminal absence is unconfirmed." };
      }
      const interrupted = probe.attempt;
      const sessions = new Map(this.sessionRegistry.getSessionsForRig(rigId).map(session => [session.id, session]));
      if (interrupted.seats.some(seat => {
        const saved = resolveActiveSnapshotSession(snapshot.data, seat.nodeId);
        const current = sessions.get(seat.sessionId);
        return saved.kind !== "resolved" || !current || saved.session.id !== current.id
          || saved.session.resumeType !== current.resumeType || saved.session.resumeToken !== current.resumeToken;
      })) {
        return { ok: false, code: "restore_error", message: "The interrupted kernel restore's snapshot no longer matches the recorded conversations." };
      }
      kernelRecovery = { version: 1, retryOf: interrupted.attemptId, seats: interrupted.seats };
    }

    // Per-rig concurrency lock
    if (this.activeRestores.has(rigId)) {
      return { ok: false, code: "restore_in_progress", message: `Restore already in progress for rig ${rigId}` };
    }
    this.activeRestores.add(rigId);

    try {
      const currentRuntimes = Object.fromEntries((this.rigRepo.getRig(rigId)?.nodes ?? []).map((current) => [current.logicalId, current.runtime]));
      // One observation of the seat records for the shared-conversation report, before any restore mutation: the
      // validation and the partner check below name every agent from it, so a stale session this restore then marks
      // detached is not "running" in one warning and "detached" in the other (the maintainer's 3rd review of #3250).
      // The sessions the classification above already found stale are named detached, the status this restore gives them.
      const observed = this.observeConversationRecords(rigId, snapshot.data, opts?.freshLogicalIds, currentRuntimes, classification.stale);
      // #3395: a seat pool agent the pool drained stays down. Restore doesn't start it and names it in `keptDown`, outside
      // the node results, so the rig's result is the rest of the rig's. Restore launches a seat by its logical id, so the
      // match is by logical id: a snapshot that saved the seat under an earlier node id still keeps it down.
      // The pool read runs on every restore, pool or not: a seat whose read fails is restored as an ordinary seat and named
      // in a warning, so that read alone doesn't fail the restore. Every other read here still fails it.
      const { drainedByLogicalId, warnings: poolWarnings } = readRestorePoolState(this.db, this.rigRepo.getRig(rigId)?.nodes ?? []);
      // A seat a person stopped before its first start is kept down the same way, unless this restore names it
      // with --fresh or replaces it. It's matched by its live node, so a replacement sharing the name isn't kept down.
      const stoppedBeforeStart = new Map<string, string>();
      const stoppedAfterStart = new Map<string, string>();
      const stoppedCurrent = opts?.preserveStoppedInitial
        ? assessSnapshotCurrentOccupants(this.db, rig, snapshot, true).keptDownNodeIds : new Set<string>();
      for (const current of this.rigRepo.getRig(rigId)?.nodes ?? []) {
        if (drainedByLogicalId.has(current.logicalId) || selectedIds.has(current.id) || opts?.freshLogicalIds?.includes(current.logicalId)) continue;
        if (stopBeforeStart(this.db, current.id)) stoppedBeforeStart.set(current.logicalId, current.id);
        else if (stoppedCurrent.has(current.id)) stoppedAfterStart.set(current.logicalId, current.id);
      }
      // Daemon start brings back what a reboot took down, not a seat someone unclaimed: launching it would resume a
      // conversation OpenRig was told to let go of. A person's own restore of the stopped rig still brings it back.
      const unclaimed = new Map<string, string>();
      if (opts?.automatic) {
        for (const current of this.rigRepo.getRig(rigId)?.nodes ?? []) {
          if (seatWasReleased(this.db, this.sessionRegistry, current.id)) unclaimed.set(current.logicalId, current.id);
        }
      }
      const keptDownByLogicalId = new Map([...drainedByLogicalId, ...stoppedBeforeStart, ...stoppedAfterStart, ...unclaimed]);
      const keptLogicalIds = [...keptDownByLogicalId.keys()];
      // The shared-conversation reports compare the tokens this restore will launch on (the same-session rule), not the stored ones.
      const reportData = snapshotSelection?.mode === "automatic" ? this.launchTokenView(rigId, snapshot.id, snapshot.data) : snapshot.data;
      const freshStartup = new Map<string, RefreshedStartupSelection>();
      const selectionWarnings: string[] = [];
      const validationData = { ...reportData, nodeStartupContext: { ...reportData.nodeStartupContext } };
      for (const node of Array.isArray(reportData.nodes) ? reportData.nodes : []) {
        if (!opts?.freshLogicalIds?.includes(node.logicalId)) continue;
        const saved = reportData.nodeStartupContext?.[node.id];
        if (!saved || !Array.isArray(saved.resolvedStartupFiles) || !Array.isArray(saved.projectionEntries) || !Array.isArray(saved.startupActions)) continue;
        const currentId = rig.nodes.find(current => current.logicalId === node.logicalId)?.id ?? node.id;
        const selected = await refreshStartupSelection({
          plan: { runtime: saved.runtime, cwd: node.cwd ?? ".", entries: saved.projectionEntries as import("./projection-planner.js").ProjectionEntry[],
            startup: { files: saved.resolvedStartupFiles, actions: saved.startupActions }, conflicts: [], noOps: [], diagnostics: [] },
          resolvedStartupFiles: saved.resolvedStartupFiles, startupActions: saved.startupActions,
        }, this.resolveStartupSelection, rigId, currentId, selectionWarnings);
        freshStartup.set(node.logicalId, selected);
        validationData.nodeStartupContext[node.id] = { ...saved, resolvedStartupFiles: selected.resolvedStartupFiles, projectionEntries: selected.plan.entries };
      }
      const checked = validatePreRestore(validationData, {
        fsOps: opts?.fsOps,
        servicesRecord: this.rigRepo.getServicesRecord(rigId),
        freshLogicalIds: opts?.freshLogicalIds,
        currentRuntimes,
        currentRestorePolicies: Object.fromEntries((this.rigRepo.getRig(rigId)?.nodes ?? []).map(current => [current.logicalId, current.restorePolicy])),
        currentCodexProfiles: Object.fromEntries((this.rigRepo.getRig(rigId)?.nodes ?? [])
          .filter((current) => current.codexConfigProfile !== undefined)
          .map((current) => [current.logicalId, current.codexConfigProfile!])),
        ...(opts?.cwdOverride ? { cwdOverride: opts.cwdOverride } : {}),
        currentStatuses: observed.currentStatuses,
        // A kept-down agent is not among the seats this restore resumes; it is compared as an agent outside it.
        attachedLogicalIds: observed.attachedLogicalIds,
        keptDownLogicalIds: keptLogicalIds,
        leftInPlaceLogicalIds: [...untouchedLogicalIds],
      });
      const validation = { blockers: checked.blockers, warnings: [...poolWarnings, ...selectionWarnings, ...checked.warnings] };
      const topology = resolveSnapshotRestoreTopology(snapshot.data);
      // A seat that is still a node of this rig but isn't in the snapshot's intended roster isn't started by this restore:
      // one claimed with rig bind or rig attach after the rig's topology was recorded, or one added or claimed after this
      // snapshot was taken, so it isn't in the snapshot at all. It's named as skipped rather than filed as historical or left
      // out, and the rig isn't fully restored. A roster the operator narrowed on purpose keeps the rest out without reading
      // as a skip.
      const liveNodes = this.rigRepo.getRig(rigId)?.nodes ?? [];
      const liveNodeIds = new Set(liveNodes.map((current) => current.id));
      const snapshotNodeIds = new Set(snapshot.data.nodes.map((node) => node.id));
      const intendedLiveIds = new Set(liveNodes.filter(current => topology.intendedRoster.some(intended => intended.logicalId === current.logicalId))
        .map(current => current.id));
      const narrowedRoster = snapshot.data.topologyRoster?.source === "operator_explicit";
      // A kept-down agent this restore would otherwise name as skipped is kept down the same way.
      const skippedDrained = (excluded: RestoreExcludedNode) =>
        excluded.reason === "current_seat_not_in_intended_roster" && keptDownByLogicalId.get(excluded.logicalId) === excluded.nodeId;
      const notIntended: RestoreExcludedNode[] = [
        ...topology.excludedNodes.map((excluded) => !narrowedRoster && liveNodeIds.has(excluded.nodeId)
          ? { ...excluded, reason: "current_seat_not_in_intended_roster" as const } : excluded),
        ...(narrowedRoster ? [] : liveNodes.filter((current) => !snapshotNodeIds.has(current.id) && !intendedLiveIds.has(current.id)).map((current) => ({
          nodeId: current.id, logicalId: current.logicalId, reason: "current_seat_not_in_intended_roster" as const,
        }))),
      ];
      const excludedNodes = notIntended.filter((excluded) => !skippedDrained(excluded));
      const planned = this.computeRestorePlan(snapshot.data).filter(entry => !replacements.length || selectedIds.has(entry.node.id));
      const keptDownIds = new Set([
        ...notIntended.filter(skippedDrained).map((excluded) => excluded.nodeId),
        ...planned.flatMap((entry) => keptDownByLogicalId.get(entry.node.logicalId) ?? []),
      ]);
      const keptDown: RestoreKeptDownNode[] = liveNodes.filter((current) => keptDownIds.has(current.id) && !leftInPlaceIds.has(current.id))
        .map((current) => ({ nodeId: current.id, logicalId: current.logicalId,
          reason: stoppedBeforeStart.has(current.logicalId) ? "stopped before its first start, not started"
            : stoppedAfterStart.has(current.logicalId) ? "deliberately stopped, not started"
            : unclaimed.has(current.logicalId) ? "unclaimed, not started" : "drained pool agent, not started",
          ...(stoppedAfterStart.has(current.logicalId) ? { restoreCommand: `rig launch ${rigId} ${current.id}` } : {}) }));
      const withKeptDown = keptDown.length > 0 ? { keptDown } : {};
      const skippedSeats = excludedNodes.filter((excluded) => excluded.reason === "current_seat_not_in_intended_roster" && !leftInPlaceIds.has(excluded.nodeId));
      // A required startup file that is missing holds only its own seat. That seat isn't launched, because it would start
      // without its startup content; it's reported failed with the reason, and the rest of the rig restores. Any other
      // blocker, or holds on every seat this restore would launch, still stops the whole restore before any mutation.
      const heldForStartup = new Map<string, string>();
      for (const blocker of validation.blockers) {
        if (!SEAT_STARTUP_BLOCKERS.has(blocker.code) || !blocker.nodeId) continue;
        // A seat joined with `rig attach` as an external CLI isn't launched, so its startup files don't hold it.
        if (seatProcessOwner(resolveSeatKind(this.sessionRegistry.getBindingForNode(blocker.nodeId)?.attachmentType)) === "external") continue;
        const reason = `${blocker.message} ${blocker.remediation}`;
        heldForStartup.set(blocker.nodeId, heldForStartup.has(blocker.nodeId) ? `${heldForStartup.get(blocker.nodeId)} ${reason}` : reason);
      }
      const planIds = planned.filter(entry => !keptDownByLogicalId.has(entry.node.logicalId) && !untouchedLogicalIds.has(entry.node.logicalId)).map(entry => entry.node.id);
      const rigWide = validation.blockers.some((blocker) => !SEAT_STARTUP_BLOCKERS.has(blocker.code) || !blocker.nodeId);
      // A selection whose every seat is kept down has nothing to launch: not a validation failure, but a restore that
      // keeps them down (below). A rig-wide blocker still fails it first.
      const nothingToLaunch = planIds.length === 0 && (keptDown.length > 0 || untouchedLogicalIds.size > 0);
      if (rigWide || (!nothingToLaunch && planIds.every((id) => heldForStartup.has(id)))) {
        const result: RestoreResult = {
          snapshotId,
          preRestoreSnapshotId: null,
          rigResult: "not_attempted",
          nodes: [],
          warnings: validation.warnings,
          blockers: validation.blockers,
          snapshotSelection,
          intendedRoster: topology.intendedRoster,
          excludedNodes,
          ...withKeptDown,
          ...withLeftInPlace,
          ...withNotStarted,
        };
        return {
          ok: false,
          code: "pre_restore_validation_failed",
          message: "Restore pre-validation failed; no restore mutation was attempted.",
          result,
        };
      }

      // 2. Capture pre-restore snapshot BEFORE any DB mutations —
      // DB still reflects original session state (running for stale sessions)
      const preRestoreSnapshot = this.snapshotCapture.captureSnapshot(rigId, "pre_restore");

      if (opts?.nonInterruptive !== undefined) this.rigRepo.setRigNonInterruptive(rigId, opts.nonInterruptive);

      // 2b. NOW mark stale sessions as detached (safe: we've captured the
      // pre-restore snapshot; live sessions are left in place, and unknown ones aren't stale). Only a seat this restore holds a lease
      // on: one that appeared after its leases were taken holds none, so nothing about it is changed (its session and grants stay).
      for (const sessionId of classification.stale) {
        const nodeId = rigSessions.get(sessionId)?.nodeId;
        if (guard && !replacements.length && nodeId && !guard.ownsCustody(nodeId)) continue;
        this.sessionRegistry.markDetached(sessionId);
      }
      if (opts?.automatic) kernelRecovery ??= captureKernelRestoreWitness(this.db, this.sessionRegistry, rig);

      // 3. Emit restore.started — the persisted event seq IS the attempt id
      //    (Decision 1: no separate restore_attempts table).
      const restoreStartedEvent = this.eventBus.emit({
        type: "restore.started",
        rigId,
        snapshotId,
        snapshotSelection,
        intendedRoster: topology.intendedRoster,
        excludedNodes,
        ...(kernelRecovery ? { kernelRecovery } : {}),
      });
      const attemptId = restoreStartedEvent.seq;
      try {
        opts?.onAttemptStarted?.(attemptId);
      } catch {
        // onAttemptStarted is fire-and-forget; never let a route's response
        // logic crash the restore pipeline.
      }

      // 3b. Service gate: boot services before agent restore if this rig has services
      if (this.serviceOrchestrator && replacements.length === 0) {
        const svcRecord = this.rigRepo.getServicesRecord(rigId);
        if (svcRecord) {
          const bootResult = await this.serviceOrchestrator.boot(rigId);
          if (!bootResult.ok) {
            const result: RestoreResult = {
              snapshotId,
              preRestoreSnapshotId: preRestoreSnapshot.id,
              rigResult: "failed",
              nodes: [],
              warnings: [...validation.warnings, `Service boot failed: ${bootResult.error}`],
              snapshotSelection,
              intendedRoster: topology.intendedRoster,
              excludedNodes,
              // A single-seat launch does not rerun this service gate. Keep the facts without recommending it.
              ...(keptDown.length > 0 ? { keptDown: keptDown.map(({ nodeId, logicalId, reason }) => ({ nodeId, logicalId, reason })) } : {}),
              ...withLeftInPlace,
              ...withNotStarted,
            };
            this.eventBus.emit({
              type: "restore.completed",
              rigId,
              snapshotId,
              result,
            });
            return { ok: false, code: "service_boot_failed", message: `Service boot failed before agent restore: ${bootResult.error}. Repair services and retry the full restore${keptDown.length ? " before starting kept-down seats" : ""}.`, result };
          }
        }
      }

      // 4. Compute restore plan
      const plan = this.computeRestorePlan(snapshot.data).filter(entry => !replacements.length || selectedIds.has(entry.node.id));
      const { stoppedNodeIds } = assessSnapshotCurrentOccupants(this.db, rig, snapshot, opts?.preserveStoppedInitial);

      // 5. Execute restore with compensating pattern per node
      const nodeResults: RestoreNodeResult[] = [];
      const restoreWarnings: string[] = [...validation.warnings];
      const heldLogicalIds = snapshot.data.nodes.filter((node) => heldForStartup.has(node.id)).map((node) => node.logicalId);
      restoreWarnings.push(...this.conversationPartners(rigId, reportData, observed, opts?.freshLogicalIds, currentRuntimes,
        [...heldLogicalIds, ...keptLogicalIds, ...untouchedLogicalIds]));
      for (const seat of leftInPlace) {
        restoreWarnings.push(`Restore: ${seat.logicalId} has a live session (${seat.sessionName}), so restore left it as it is. `
          + "A live session doesn't show its agent is running: check it with rig ps.");
      }
      for (const node of endedBeforeLease) {
        restoreWarnings.push(unknownNodeIds.has(node.id) && guardRefusedIds.has(node.id)
          ? `Restore: ${node.logicalId}'s liveness probe failed, and its delivery guard wouldn't let restore write to it (its input is present or couldn't be read), so restore didn't start it or mark its session. Check it with rig ps, then restore the rig again.`
          : unknownNodeIds.has(node.id)
          ? `Restore: ${node.logicalId}'s liveness probe failed while this restore was starting${(opts?.leaseSeenLive ?? []).includes(node.id) ? " (its session was live a moment before)" : ""}, so restore didn't start it or mark its session. Check it with rig ps, then restore the rig again.`
          : `Restore: ${node.logicalId}'s session ended while this restore was starting, so restore didn't start it. Restore the rig again to bring it back.`);
      }
      if (this.rigRepo.getRigNonInterruptive(rigId)) restoreWarnings.push(nonInterruptiveSummary(true));
      else if (opts?.nonInterruptive === false) restoreWarnings.push(nonInterruptiveSummary(false));
      for (const entry of plan) {
        if (keptDownByLogicalId.has(entry.node.logicalId) || untouchedLogicalIds.has(entry.node.logicalId)) continue;
        const held = heldForStartup.get(entry.node.id);
        if (held) {
          nodeResults.push({ nodeId: entry.node.id, logicalId: entry.node.logicalId, status: "failed", error: `Not launched: ${held}` });
          continue;
        }
        const replacement = replacements.find(target => target.nodeId === entry.node.id);
        const kernelSeat = kernelRecovery?.seats.find(seat => seat.nodeId === entry.node.id);
        // OpenRig's own kernel agents come back with the computer, from their startup files: one whose runtime finds no
        // conversation to resume starts fresh, rather than staying at a shell where nothing runs it again.
        const nodeOpts = { ...opts, freshStartup: freshStartup.get(entry.node.logicalId), automaticSnapshot: snapshotSelection?.mode === "automatic",
          ...(kernelSeat ? { kernelSeat: { attemptId, seat: kernelSeat } } : {}),
          ...(rig.rig.name === "kernel" ? { freshOnMissingConversation: true } : {}) };
        const result = await this.restoreNodeWithCompensation(entry, rigId, snapshotId, snapshot.data, nodeOpts, restoreWarnings, stoppedNodeIds.has(entry.node.id));
        nodeResults.push(result);
        if (replacement && (this.db.prepare("SELECT status FROM sessions WHERE id = ?").get(replacement.sessionId) as { status: string } | undefined)?.status === "exited") {
          restoreWarnings.push(`Stopped ${entry.node.logicalId}'s startup occupant for explicit replacement; replacement outcome: ${result.status}.`);
        }
      }

      // A seat restored despite a failed liveness probe: its warning says what its restore did, from its own result.
      for (const logicalId of probeUnknownLogicalIds) {
        const seatResult = nodeResults.find(result => result.logicalId === logicalId);
        if (seatResult) restoreWarnings.push(probeUnknownWarning(logicalId, seatResult.status));
      }
      for (const skipped of skippedSeats) {
        restoreWarnings.push(`Restore: ${skipped.logicalId} was skipped: it's a seat of this rig but not in this snapshot's intended roster (it was added or claimed after that roster was recorded), so restore didn't start it.`);
      }
      const rigName = this.rigRepo.getRig(rigId)?.rig.name ?? snapshot.data.rig.name;
      for (const kept of keptDown.filter((kept) => stoppedBeforeStart.has(kept.logicalId))) {
        restoreWarnings.push(`Restore: ${kept.logicalId} was stopped before its first start, so restore didn't start it. `
          + `Start it with: rig launch ${rigName} ${kept.logicalId}`);
      }
      for (const kept of keptDown.filter((kept) => stoppedAfterStart.has(kept.logicalId))) {
        restoreWarnings.push(stoppedSnapshotReason(kept.logicalId, rigName, kept.restoreCommand));
      }
      // Nothing launched because every selected seat is kept down: the rig is as the pool or person wants it, not a failed
      // restore (the empty rollup is `failed`).
      const drainedKept = keptDown.filter((kept) => drainedByLogicalId.has(kept.logicalId) && !unclaimed.has(kept.logicalId));
      if (nothingToLaunch && drainedKept.length > 0) {
        restoreWarnings.push(`Restore: nothing to launch: ${drainedKept.map((kept) => kept.logicalId).join(", ")} `
          + `${drainedKept.length === 1 ? "is a drained seat pool agent" : "are drained seat pool agents"}, kept down until the pool brings `
          + `${drainedKept.length === 1 ? "it" : "them"} back.`);
      }
      if (nothingToLaunch && keptDown.length === 0 && endedBeforeLease.length === 0) restoreWarnings.push("Restore: nothing needed restoring: every seat has a live session, left as it is.");
      const rolledUp = nothingToLaunch ? "fully_restored" : rollupRestoreRigResult(nodeResults);
      const restoreResult: RestoreResult = {
        snapshotId,
        preRestoreSnapshotId: preRestoreSnapshot.id,
        // A seat this restore didn't start (skipped, or one that changed under its lease) keeps the rig from reading whole.
        rigResult: rolledUp === "fully_restored" && (skippedSeats.length > 0 || endedBeforeLease.length > 0) ? "partially_restored" : rolledUp,
        nodes: nodeResults,
        warnings: restoreWarnings,
        snapshotSelection,
        intendedRoster: topology.intendedRoster,
        excludedNodes,
        ...withKeptDown,
        ...withLeftInPlace,
        ...withNotStarted,
      };
      const notice = await this.noticeBareShells(rigId, `restore attempt ${attemptId}`, nodeResults, restoreWarnings);
      if (notice) restoreResult.harnessNotStarted = notice;

      // 7. Emit restore.completed
      this.eventBus.emit({ type: "restore.completed", rigId, snapshotId, result: restoreResult });

      return { ok: true, result: restoreResult };
    } catch (err) {
      return {
        ok: false,
        code: "restore_error",
        message: err instanceof Error ? err.message : String(err),
      };
    } finally {
      this.activeRestores.delete(rigId);
    }
  }

  async launchNodeSubset(rigId: string, logicalIds: string[], opts?: {
    adapters?: Record<string, import("./runtime-adapter.js").RuntimeAdapter>;
    fsOps?: { exists(path: string): boolean };
    holdReason?: string;
    snapshotId?: string;
    /** The seats a person named (rig launch <rig> --seats a,b): each is launched as launchSingleNode launches it, so with an
     *  automatic snapshot it resumes its current conversation, not an older one the snapshot recorded. */
    namedSeats?: boolean;
  }): Promise<NarrowLaunchResult> {
    const { namedSeats, ...rest } = opts ?? {};
    return this.launchNodeTargets(rigId, logicalIds, { ...rest, ...(namedSeats ? { followNamedSeats: true } : {}), nonTargetMode: "detach_and_hold" });
  }

  planNodeSubset(rigId: string, logicalIds: string[], opts?: {
    holdReason?: string;
    snapshotId?: string;
    nonTargetMode?: "unchanged" | "detach_and_hold";
  }): NarrowLaunchResult {
    const rig = this.rigRepo.getRig(rigId);
    if (!rig) return { ok: false, code: "rig_not_found", message: `Rig ${rigId} not found` };
    const selected = this.snapshotRepo.selectRestoreUsable(rigId, opts?.snapshotId);
    if (!selected.ok) return selected;
    selected.snapshot.data = snapshotWithCurrentSeatNames(this.db, selected.snapshot.data);
    const intendedNodes = resolveSnapshotRestoreTopology(selected.snapshot.data).intendedNodes;
    const targetNodes = intendedNodes.filter((node) => logicalIds.includes(node.logicalId) || logicalIds.includes(node.id));
    const targetIds = new Set(targetNodes.map((node) => node.logicalId));
    const targetNodeIds = new Set(targetNodes.map((node) => node.id));
    if (targetIds.size === 0) {
      return { ok: false, code: "no_matching_nodes", message: `No nodes match logical ids: ${logicalIds.join(", ")}` };
    }
    const nonTargetMode = opts?.nonTargetMode ?? "detach_and_hold";
    const reason = nonTargetMode === "unchanged" ? null : (opts?.holdReason ?? "excluded_from_subset");
    const nonTargetEffects: NarrowLaunchResult["nonTargetEffects"] = nonTargetMode === "unchanged"
      ? { mode: "unchanged", reason: null, affected: [] }
      : {
        mode: "detach_and_hold",
        reason,
        affected: rig.nodes
          .filter((node) => !targetIds.has(node.logicalId) && !targetNodeIds.has(node.id))
          .map((node) => ({ nodeId: node.id, logicalId: node.logicalId, reason: reason! })),
        condition: "applies only to non-target seats proven not live at execution time",
      };
    return {
      ok: true,
      planOnly: true,
      snapshotSelection: selected.selection,
      targetNodes: intendedNodes
        .filter((node) => targetIds.has(node.logicalId))
        .map((node) => {
          // The permission this launch will start the seat with: restore's own posture rule through the launch's resolver.
          // Only the saved seat itself is read, matched as the launch matches it; a seat recreated under the same name
          // (or none) reads unknown with the launch's own refusal, never the replacement's account.
          const live = rig.nodes.find((candidate) => candidate.id === node.id && candidate.logicalId === node.logicalId);
          if (live && seatProcessOwner(resolveSeatKind(live.binding?.attachmentType)) === "external") {
            return { nodeId: node.id, logicalId: node.logicalId };
          }
          const seat = restorePermissionSeat(rig.rig.name, live ?? { id: node.id, logicalId: node.logicalId, runtime: node.runtime ?? null },
            selected.snapshot, node.id);
          return { nodeId: node.id, logicalId: node.logicalId,
            permission: planRestorePermission(this.db, { ...seat, ...(live ? {} : { seatChanged: SNAPSHOT_SEAT_CHANGED }),
              restorePosture: () => this.resolveRestorePosture(seat.nodeId, rigId) }) };
        }),
      unmatchedIds: logicalIds.filter((id) => !targetIds.has(id) && !targetNodeIds.has(id)),
      nonTargetEffects,
    };
  }

  /** Whether a whole-rig restore of this rig is running in this daemon (#2940: the keep_alive supervisor waits for it). */
  restoreInProgress(rigId: string): boolean {
    return this.activeRestores.has(rigId);
  }

  /** Retire a managed shell left by the current Codex startup after workspace routing timed out. Keep-alive owns the
   *  retry. A startup still in progress, another process in the pane, or a stop request all leave the terminal alone. */
  async retireFailedCodexStartup(rigId: string, nodeId: string, sessionId: string, shouldContinue: () => boolean): Promise<boolean> {
    const guard = this.tmuxAdapter.deliveryGuard;
    if (!guard || !shouldContinue()) return false;
    if (!guard.ownsLifecycle(nodeId)) {
      return guard.lifecycle([nodeId], () => this.retireFailedCodexStartup(rigId, nodeId, sessionId, shouldContinue));
    }
    const current = () => this.db.prepare(`SELECT s.id, s.session_name AS name, b.tmux_pane AS pane
      FROM nodes n JOIN sessions s ON s.node_id = n.id JOIN bindings b ON b.node_id = n.id
      WHERE n.id = ? AND n.rig_id = ? AND n.runtime = 'codex' AND n.keep_alive = 1
        AND s.id = (SELECT id FROM sessions WHERE node_id = n.id ORDER BY created_at DESC, id DESC LIMIT 1)
        AND s.status = 'running' AND s.origin = 'launched' AND s.intentionally_stopped = 0
        AND s.startup_status IN ('failed', 'attention_required') AND s.session_name = b.tmux_session
        AND b.attachment_type = 'tmux' AND b.tmux_pane IS NOT NULL`).get(nodeId, rigId) as
      { id: string; name: string; pane: string } | undefined;
    const shell = current();
    if (shell?.id !== sessionId || stopBeforeStart(this.db, nodeId)) return false;
    const typedLine = this.tmuxAdapter.stagedLaunchTypedLine(shell.name);
    if (!typedLine) return false;
    const matches = () => {
      const now = current();
      return shouldContinue() && now?.id === sessionId && now.pane === shell.pane && now.name === shell.name
        && !stopBeforeStart(this.db, nodeId) && this.tmuxAdapter.stagedLaunchTypedLine(shell.name) === typedLine;
    };
    const proven = async () => {
      // The stop ends the whole session, so no other window may contain a pane.
      const pane = await observeSolePane(this.tmuxAdapter, shell.name, { allWindows: true });
      if (!pane.ok || pane.pane !== shell.pane || this.tmuxAdapter.stagedLaunchUnread(shell.name)) return false;
      const screen = await this.tmuxAdapter.capturePaneContent(shell.pane, 20, { joinWrappedLines: true });
      const output = screen && outputAfterStagedLaunch(screen, typedLine);
      return !!output && CODEX_WORKSPACE_ROUTING_TIMEOUT.test(output)
        && await verifyPaneEmptyShell({ target: shell.pane, tmux: this.tmuxAdapter, listProcesses: this.listProcesses }) && matches();
    };
    if (!await proven()) return false;
    const killed = await this.tmuxAdapter.killSession(shell.name, async () => {
      if (!await proven()) throw new Error("Codex startup shell changed before keep-alive could retire it");
    }, { onlyPane: shell.pane });
    if (!killed.ok) return false;
    if (current()?.id === sessionId) this.sessionRegistry.updateStatus(sessionId, "detached");
    guard.rebindLifecycle(nodeId);
    return true;
  }

  /** `keepPane`: the seat is running and is relaunched in its own pane (its process ended in place, the pane and scrollback
   *  kept) instead of a new session; nothing checks whether it is live first, since that is the point. `keepEffort`, with
   *  `keepPane`: launch with that effort (the running process's own, kept by a provider switch) in place of the seat's
   *  saved one, unless the seat has an explicit choice when the launch reads it; it isn't saved as the seat's choice.
   *  `keepClaudeLaunch`, for a token-only provider switch, captures current arguments/environment before stopping.
   *  `onLaunchEffort`, with `keepPane`, hears the effort the launch selected and why, whether or not one was kept.
   *  `keepAlive` (#2940): the keep_alive supervisor's relaunch of a fallen seat. Under the seat's lifecycle lease and
   *  before any effect, it refuses with `stop_requested` when the seat's latest session carries a stop request or the
   *  seat no longer declares keep_alive, so a seat stop or a rig down racing the relaunch wins. With `shouldContinue`,
   *  also read there, again just before the launch's first effect and its shell, and again just before the native dispatch
   *  into that shell, a false answer (the daemon began shutting down while the launch waited for the lease or prepared)
   *  refuses with `shutting_down`, so no recovery starts once shutdown has begun. A refusal after the shell exists rolls
   *  that shell back. The refusal carries the seat's own result in `launched`: `notStarted` when it stopped before its
   *  first effect, `compensated` when every shell it started was stopped (tmux confirmed it) and the seat's prior state
   *  was put back. Without either, its shell may still be running: that result names it, left in place with its session
   *  record and binding. It asks for nothing fresh: the seat comes back as any launch would bring it back.
   *  `keepModel`: launch with that model (the one the seat's original process ran) in place of the seat's saved one, for
   *  this launch only; it isn't saved, and the result's `keptModel` says what it replaced. With `keepPane` and a captured
   *  Claude launch, it replaces the captured --model too (resolveContinuationModel). */
  async launchSingleNode(rigId: string, logicalId: string, opts?: {
    adapters?: Record<string, import("./runtime-adapter.js").RuntimeAdapter>;
    fsOps?: { exists(path: string): boolean };
    snapshotId?: string;
    /** The node already resolved by the caller; a recreated logical seat must not replace it. */
    expectedNodeId?: string;
    keepPane?: boolean;
    keepClaudeLaunch?: boolean;
    keepEffort?: string;
    keepModel?: string;
    onLaunchEffort?: (selected: LaunchEffortSelection) => void;
    selectedHistory?: SelectedRestoreHistory;
    /** Cold start only: park if the snapshot occupant is not the seat's current session (R2). */
    requireCurrentOccupant?: boolean;
    standby?: StandbyStop;
    keepAlive?: boolean | { shouldContinue?: () => boolean };
    /** #888, with `keepPane`: keep_alive's relaunch of a seat whose agent exited into its shell, in this pane, which its
     *  check proved held nothing but that idle shell. The pane is taken over only while it's still that pane and still
     *  holds only its idle shell, read again before anything is stopped. A pane now running something, or one that can't
     *  be read, is left alone. A provider switch passes none and keeps its own takeover. */
    emptyShellPane?: string;
    /** Told each session this launch registers, with its node, as soon as its row is committed (#3395: the seat pool's
     *  comeback stops only the session its own launch produced). */
    onSessionLaunched?: (nodeId: string, sessionId: string) => void;
  }): Promise<NarrowLaunchResult> {
    if (opts?.standby) return this.resumeStandby(rigId, logicalId, opts.standby, opts);
    return this.launchNodeTargets(rigId, [logicalId], { ...opts, namedAgent: true, nonTargetMode: "unchanged" });
  }

  private async resumeStandby(rigId: string, logicalId: string, standby: StandbyStop,
    opts: { adapters?: Record<string, import("./runtime-adapter.js").RuntimeAdapter>; fsOps?: { exists(path: string): boolean } }): Promise<NarrowLaunchResult> {
    const guard = this.tmuxAdapter.deliveryGuard;
    const refused = { ok: false, code: "standby_changed", message: "The recorded standby seat or its preserved pane is no longer available." };
    if (!guard?.ownsLifecycle(standby.nodeId)) return refused;
    const data = this.snapshotCapture.readSnapshotData(rigId, "standby", { intendedNodeIds: [standby.nodeId] });
    const node = data.nodes.find(node => node.id === standby.nodeId && node.logicalId === logicalId);
    const current = readStandbyStop(this.db, standby.nodeId);
    const source = data.sessions.find(row => row.id === standby.sessionId && row.nodeId === node?.id);
    if (!node || current?.stopSeq !== standby.stopSeq || current.sessionId !== standby.sessionId || current.identity !== standby.identity
      || !source) return refused;
    const policy = node.restorePolicy ?? source.restorePolicy ?? "resume_if_possible";
    if (policy === "resume_if_possible" && (!source.resumeToken?.trim() || !source.resumeType || source.resumeType === "none")) return refused;
    // A seat already on standby may now declare a fresh launch. Reuse the validated kept pane without resuming its old conversation.
    data.activeOccupantsByNode = { [node.id]: { kind: "resolved", sessionId: source.id } };
    const snapshotId = `standby:${source.id}`;
    const subsetWarnings: string[] = [];
    const launched = [await this.restoreNodeWithCompensation({ node }, rigId, snapshotId, data,
      { ...opts, keepPane: true, standby, requireCurrentOccupant: true }, subsetWarnings)];
    // A standby resume answers through the same attempt record as any launch. Without it, an attention_required
    // standing pane leaves no restore.subset_completed, so reconcileNodeRuntimeTruth reads no attempt (or an older one).
    const harnessNotStarted = await this.completeSubset(rigId, {
      snapshotId, preRestoreSnapshotId: null, rigResult: rollupRestoreRigResult(launched), nodes: launched, warnings: subsetWarnings,
    }, "standby attempt");
    return { ok: true, launched, alreadyRunning: [], failedTargets: [], unmatchedIds: [],
      ...(subsetWarnings.length > 0 ? { warnings: subsetWarnings } : {}), ...(harnessNotStarted ? { harnessNotStarted } : {}),
      nonTargetEffects: { mode: "unchanged", reason: null, affected: [] } };
  }

  private async launchNodeTargets(rigId: string, logicalIds: string[], opts: {
    adapters?: Record<string, import("./runtime-adapter.js").RuntimeAdapter>;
    fsOps?: { exists(path: string): boolean };
    holdReason?: string;
    snapshotId?: string;
    expectedNodeId?: string;
    keepPane?: boolean;
    keepClaudeLaunch?: boolean;
    keepEffort?: string;
    keepModel?: string;
    onLaunchEffort?: (selected: LaunchEffortSelection) => void;
    selectedHistory?: SelectedRestoreHistory;
    requireCurrentOccupant?: boolean;
    namedAgent?: boolean;
    /** rig launch --seats: follow each named seat's current conversation as a one-seat launch does, where the snapshot
     *  recorded an occupant for it (an older one). A seat the snapshot recorded with no running occupant keeps its decision. */
    followNamedSeats?: boolean;
    keepAlive?: boolean | { shouldContinue?: () => boolean };
    emptyShellPane?: string;
    onSessionLaunched?: (nodeId: string, sessionId: string) => void;
    nonTargetMode: "unchanged" | "detach_and_hold";
  }): Promise<NarrowLaunchResult> {
    const rig = this.rigRepo.getRig(rigId);
    if (!rig) return { ok: false, code: "rig_not_found", message: `Rig ${rigId} not found` };

    const selected = this.snapshotRepo.selectRestoreUsable(rigId, opts.snapshotId);
    // A rig with no usable snapshot yet (a failed first rig up, or before its first periodic one) can't launch a seat from
    // one. Say how to get one, since stop and restore advise this launch for a seat kept down.
    if (!selected.ok && selected.code === "no_usable_snapshot") {
      // The commands name the rig by its id: two rigs may share a name, and both commands take an id, which is never ambiguous.
      const name = rig.rig.name;
      const again = logicalIds.length === 1 ? `rig launch ${rigId} ${opts.expectedNodeId ?? logicalIds[0]}` : "the same launch";
      return { ...selected, message: `Rig ${name} has no usable snapshot, so ${logicalIds.join(", ")} can't be launched from one yet. `
        + `Take one with: rig snapshot ${rigId}, then run ${again} again.` };
    }
    if (!selected.ok) return selected;
    const { snapshot, selection: snapshotSelection } = selected;
    snapshot.data = snapshotWithCurrentSeatNames(this.db, snapshot.data);
    const resumePeriodicCarry = opts.namedAgent === true && carriesDownSeatResumeSources(snapshot.kind)
      && snapshotSelection.mode === "automatic";
    // An explicit relaunch of a seat returns to its current conversation even when the automatic snapshot predates it.
    // Cold start keeps its stop for a decision (requireCurrentOccupant); an explicit snapshot or history keeps the choice.
    const followCurrentSession = (opts.namedAgent === true || opts.followNamedSeats === true) && snapshotSelection.mode === "automatic"
      && !opts.requireCurrentOccupant && !opts.selectedHistory;
    // A --seats launch follows only a snapshot occupant that is older than the seat's current session; a stopped seat (no
    // running occupant in the snapshot) keeps the decision it asks for.
    const followResolvedOnly = followCurrentSession && opts.namedAgent !== true;
    // Every automatic selection, named seat or not, takes the snapshot session's own newer token (sameSessionMovedOn).
    const automaticSnapshot = snapshotSelection.mode === "automatic" && !opts.selectedHistory;
    if (opts.selectedHistory && (opts.snapshotId !== snapshot.id || !opts.selectedHistory.beforeEffect())) {
      return { ok: false, code: "selection_changed", message: "The selected history or seat changed. Refresh the review." };
    }

    const allNodes = rig.nodes;
    const targetNodes = resolveSnapshotRestoreTopology(snapshot.data).intendedNodes
      .filter((node) => logicalIds.includes(node.logicalId));
    const matchedIds = new Set(targetNodes.map((n) => n.logicalId));
    const unmatchedIds = logicalIds.filter((id) => !matchedIds.has(id));
    if (targetNodes.length === 0) return { ok: false, code: "no_matching_nodes", message: `No nodes match logical ids: ${logicalIds.join(", ")}` };
    if (targetNodes.some(saved => !allNodes.some(current => current.id === saved.id && current.logicalId === saved.logicalId))) {
      return { ok: false, code: "selection_changed", message: SNAPSHOT_SEAT_CHANGED };
    }
    if (opts.expectedNodeId && (targetNodes.length !== 1 || targetNodes[0]!.id !== opts.expectedNodeId)) {
      return { ok: false, code: "selection_changed", message: "The requested node is no longer this seat. Refresh before launching." };
    }
    if (opts.selectedHistory && (targetNodes.length !== 1 || targetNodes[0]!.id !== opts.selectedHistory.nodeId
      || !allNodes.some(node => node.id === opts.selectedHistory!.nodeId && node.logicalId === logicalIds[0]))) {
      return { ok: false, code: "selection_changed", message: "The selected node is no longer this seat." };
    }

    const nonTargetNodes = opts.nonTargetMode === "detach_and_hold"
      ? allNodes.filter((node) => !targetNodes.some((target) => target.id === node.id))
      : [];

    // Targets are written to, so they take lifecycle leases. A non-target is only recorded (a dead session marked
    // detached, node.held), so it takes a custody lease in the same sorted pass: a paused or draft-aware seat isn't
    // refused, and its pane, draft, mode and binding stay as they are.
    const guard = this.tmuxAdapter.deliveryGuard;
    const targetIds = targetNodes.map(node => node.id);
    const recordedIds = nonTargetNodes.map(node => node.id);
    if (guard && (targetIds.some(id => !guard.ownsLifecycle(id)) || recordedIds.some(id => !guard.ownsCustody(id)))) {
      return guard.lifecycle(targetIds, () => this.launchNodeTargets(rigId, logicalIds, opts), recordedIds);
    }
    const shouldContinue = opts.keepAlive && typeof opts.keepAlive === "object" ? opts.keepAlive.shouldContinue : undefined;
    const shuttingDown = { ok: false as const, code: "shutting_down", message: "The daemon is shutting down; the seat wasn't relaunched." };
    // Read again just before the launch's first effect and its dispatch: the probes and preparation after this gate wait
    // on tmux and the filesystem, and shutdown can begin meanwhile.
    let refusedForShutdown = false;
    const beforeDispatch = shouldContinue
      ? () => { if (shouldContinue()) return true; refusedForShutdown = true; return false; }
      : undefined;
    if (opts.keepAlive) {
      if (shouldContinue && !shouldContinue()) return shuttingDown;
      for (const node of targetNodes) {
        const refusal = this.keepAliveRefusal(node.id, node.logicalId);
        if (refusal) return { ok: false, code: "stop_requested", message: refusal };
      }
    }

    // Per-target tmux-liveness classification (runtime truth, fail-closed)
    const launched: RestoreNodeResult[] = [];
    const alreadyRunning: Array<{ nodeId: string; logicalId: string }> = [];
    const failedTargets: Array<{ nodeId: string; logicalId: string; reason: string }> = [];
    // Subset-level aggregate of per-node warnings (incl. FR-5 derived-name
    // fallback observability). Previously created per-node inside the loop and
    // discarded, so restore.subset_completed carried warnings: [].
    const subsetWarnings: string[] = [];

    for (const node of targetNodes) {
      if (opts.selectedHistory && !opts.selectedHistory.beforeEffect()) {
        return { ok: false, code: "selection_changed", message: "The selected history or seat changed. Refresh the review." };
      }
      if (opts.keepPane) {
        // followCurrentSession: a keep_alive relaunch in the seat's own pane (#888) resumes its current conversation, as its
        // relaunch in a new terminal does. An explicit snapshot (a provider switch's) never follows.
        // A kept model reaches this branch too: it's the one with captured Claude arguments, where it replaces their --model.
        let keptModel: KeptModel | undefined;
        const result = await this.restoreNodeWithCompensation({ node }, rigId, snapshot.id, snapshot.data,
          { adapters: opts.adapters, fsOps: opts.fsOps, keepPane: true, keepClaudeLaunch: opts.keepClaudeLaunch, resumePeriodicCarry, followCurrentSession, followResolvedOnly, automaticSnapshot,
            ...(opts.emptyShellPane ? { emptyShellPane: opts.emptyShellPane } : {}),
            ...(opts.keepEffort ? { keepEffort: opts.keepEffort } : {}), ...(opts.onLaunchEffort ? { onLaunchEffort: opts.onLaunchEffort } : {}),
            ...(opts.keepModel ? { keepModel: opts.keepModel, onKeptModel: (kept: KeptModel) => { keptModel = kept; } } : {}),
            ...(beforeDispatch ? { beforeDispatch } : {}), ...(opts.onSessionLaunched ? { onSessionLaunched: opts.onSessionLaunched } : {}) }, subsetWarnings);
        launched.push(keptModel ? { ...result, keptModel } : result);
        // The seat's own result goes with the refusal: it says whether the relaunch left anything behind.
        if (refusedForShutdown) return { ...shuttingDown, launched };
        continue;
      }
      // An external CLI's claim has no tmux session to probe; restoreNodeWithCompensation leaves it attached.
      const external = seatProcessOwner(resolveSeatKind(this.sessionRegistry.getBindingForNode(node.id)?.attachmentType)) === "external";
      const sessions = external ? [] : this.sessionRegistry.getSessionsForRig(rigId)
        .filter((s) => s.nodeId === node.id && s.status === "running");

      let isLive = false;
      let isUnknown = false;
      let idleSession: string | undefined;

      for (const session of sessions) {
        try {
          const alive = await this.tmuxAdapter.hasSession(session.sessionName);
          if (alive) {
            // A preserved shell is not a running agent. Reuse the process-lineage
            // check's positive idle-shell evidence; opaque wrappers stay untouched.
            isLive = true;
            const binding = this.sessionRegistry.getBindingForNode(node.id);
            const pane = binding?.tmuxSession === session.sessionName ? binding.tmuxPane : null;
            const runtime = allNodes.find(current => current.id === node.id)?.runtime ?? node.runtime;
            // Launch needs consistent positive evidence: both samples idle with the same fingerprint, and the
            // bound pane still in this session (a recycled pane id could name another session's shell).
            if (pane && (["claude-code", "codex", "pi", "omp", "omp-tui"].includes(runtime ?? "") || communityHarnessOf(session.communityHarness, runtime))
              && isShellForeground(await this.tmuxAdapter.getPaneCommand(pane) ?? "")
              && (await this.tmuxAdapter.listPanes(session.sessionName)).some(candidate => candidate.id === pane)
              && (await observeClaudeDelivery({ target: pane, tmux: this.tmuxAdapter, listProcesses: this.listProcesses }, { unknownKeepsIdle: false })).state === "idle_shell"
              && isShellForeground(await this.tmuxAdapter.getPaneCommand(pane) ?? "")) {
              idleSession = session.sessionName;
              isLive = false;
              continue;
            }
            break;
          }
        } catch {
          isUnknown = true;
        }
      }

      // A live session that isn't proven to be a bare shell. Nothing here shows an agent is running in it, so the pane is
      // kept and reported as a live session, never as a running agent.
      if (isLive) {
        if (opts.selectedHistory) {
          return { ok: false, code: "seat_running", message: "The selected seat has a live session (its agent isn't proven running); no resume was started." };
        }
        alreadyRunning.push({ nodeId: node.id, logicalId: node.logicalId });
        continue;
      }
      if (idleSession) {
        if (opts.selectedHistory) return { ok: false, code: "seat_occupied", message: "The selected seat has a live pane; no resume was started." };
        // Keep the pane/history and the existing per-target failure contract.
        // Choosing a fresh versus resumed conversation belongs to the person. Stopping closes the pane, so
        // stop-then-launch is offered as a resume only when this snapshot can resume the seat; otherwise the
        // message says what that launch would do instead. Only resolved occupants
        // can pin this snapshot; an automatic carry must be selected automatically again.
        const liveNode = allNodes.find(current => current.logicalId === node.logicalId);
        const outcome = snapshotLaunchOutcome(snapshot.data, node.id, liveNode ? liveNode.runtime : node.runtime, node.runtime,
          resumePeriodicCarry && liveNode?.id === node.id, liveNode?.restorePolicy,
          (saved, savedRuntime) => piWrittenConversation(this.db, opts.adapters?.["pi"], { ...saved, runtime: savedRuntime }) !== null);
        const automaticCarry = resumePeriodicCarry
          && resolveActiveSnapshotSession(snapshot.data, node.id).kind === "none"
          && !!snapshot.data.periodicResumeSourcesByNode?.[node.id];
        const launchCommand = `rig launch ${rigId} ${node.logicalId}${automaticCarry ? "" : ` --snapshot-id ${snapshot.id}`}`;
        const relaunch = outcome.kind === "resume"
          ? automaticCarry
            ? `To retry automatic resume: rig seat stop ${idleSession} --reason "<why>", then ${launchCommand} (this closes the pane; launch reselects the latest usable snapshot rather than pinning this one, so the result depends on that new selection). `
            : outcome.writtenFile
              ? `To resume its conversation: rig seat stop ${idleSession} --reason "<why>", then ${launchCommand} (this closes the pane; that snapshot records no resume token, and launch resumes the session file Pi wrote for this occupant). `
              : `To resume its conversation: rig seat stop ${idleSession} --reason "<why>", then ${launchCommand} (this closes the pane, and launch resumes from that snapshot's resume token). `
          : `Stopping it and launching from snapshot ${snapshot.id} won't resume this conversation: that snapshot ${outcome.why}, so launch would `
            + `${outcome.kind === "fresh" ? "start a fresh conversation" : outcome.kind === "decision" ? "start nothing and ask for a decision" : "fail"}. `;
        launched.push({
          nodeId: node.id, logicalId: node.logicalId, status: "attention_required",
          error: `Session alive, agent not running for '${node.logicalId}': tmux session '${idleSession}' holds an idle shell, and its pane and history are preserved. `
            + `The person chooses how to bring the agent back. ${relaunch}`
            + `To start a blank occupant: rig seat launch ${idleSession} --fresh --stop --reason "<why>". `
            + `To keep the pane: attach to tmux session '${idleSession}' and restart the agent there by hand.`,
        });
        continue;
      }
      if (isUnknown) {
        if (opts.selectedHistory) return { ok: false, code: "seat_unverified", message: "The selected seat's terminal could not be verified; no resume was started." };
        // OPR.0.4.3.28 correction — INVERT the fail-closed-on-unknown launch default. A failed tmux
        // liveness probe is NOT positive evidence of a live seat (only isLive, above, is). Deny-by-
        // default here hard-503'd all restore/launch on a transient tmux blip. Instead PROCEED to
        // launch this node (same path as stale/no-session below) and surface the uncertainty as a
        // NON-blocking warning so an operator/agent can verify no live seat was squatted. isLive stays
        // the no-squat guard.
        subsetWarnings.push(probeUnknownWarning(node.logicalId));
      }

      // Stale or no session (or probe-unknown, per the inversion above) — launchable. Accumulate this
      // node's warnings into
      // the subset-level array so they survive to restore.subset_completed + the
      // API result (FR-5 fallback observability must not be discarded here).
      if (opts.selectedHistory && !opts.selectedHistory.beforeEffect()) {
        return { ok: false, code: "selection_changed", message: "The selected history or seat changed during terminal verification. No resume was started." };
      }
      const liveChoice = opts.selectedHistory?.currentChoices
        ? this.rigRepo.getRig(rigId)?.nodes.find(current => current.id === node.id) : undefined;
      const currentEffort = liveChoice ? readSeatEffort(this.db, liveChoice.id) : null;
      const planEntry = { node: liveChoice ? { ...node, cwd: liveChoice.cwd, model: liveChoice.model,
        effort: currentEffort?.effective ?? null, effortChoice: currentEffort?.choice ?? null } : node };
      // #4527: a seat stopped before its first start can hold an id with no conversation behind it (a Claude seat's is
      // assigned at launch), and resuming that id fails. Such a seat still resumes as usual, so a conversation it did start,
      // in whatever home, resumes; it starts fresh only when its runtime itself reports the conversation doesn't exist. A
      // seat that started once keeps today's resume, and so does one with no stop on record (a rig brought from another
      // machine), and a history someone selected. If the records can't be read, the launch goes on as recorded and says so.
      let neverStarted = false;
      if (!opts.selectedHistory) {
        try {
          neverStarted = !seatEverStarted(this.db, node.id) && stopBeforeStart(this.db, node.id) !== null;
        } catch (err) {
          subsetWarnings.push(`${node.logicalId}: couldn't read whether it ever started (${err instanceof Error ? err.message : String(err)}), so it's launched as recorded.`);
        }
      }
      let keptModel: KeptModel | undefined;
      const result = await this.restoreNodeWithCompensation(
        planEntry, rigId, snapshot.id, snapshot.data, { adapters: opts?.adapters, fsOps: opts?.fsOps, selectedHistory: opts.selectedHistory, resumePeriodicCarry, followCurrentSession, followResolvedOnly, automaticSnapshot, requireCurrentOccupant: opts.requireCurrentOccupant,
          ...(neverStarted ? { freshOnMissingConversation: true } : {}),
          ...(opts.keepModel ? { keepModel: opts.keepModel, onKeptModel: (kept: KeptModel) => { keptModel = kept; } } : {}),
          ...(beforeDispatch ? { beforeDispatch } : {}), ...(opts.onSessionLaunched ? { onSessionLaunched: opts.onSessionLaunched } : {}) }, subsetWarnings,
      );
      launched.push(keptModel ? { ...result, keptModel } : result);
      // The seat's own result goes with the refusal: it says whether the relaunch left anything behind.
      if (refusedForShutdown) return { ...shuttingDown, launched };
    }

    // Emit restore.subset_completed for launched targets only
    let harnessNotStarted: HarnessNotStartedReport | undefined;
    if (launched.length > 0) {
      harnessNotStarted = await this.completeSubset(rigId, {
        snapshotId: snapshot.id, preRestoreSnapshotId: null, rigResult: rollupRestoreRigResult(launched),
        nodes: launched, warnings: subsetWarnings, snapshotSelection,
      }, "launch attempt");
    }

    // Emit node.held for non-running held non-targets (tri-state: running/unknown/held)
    const held: Array<{ nodeId: string; logicalId: string; reason: string }> = [];
    const holdReasonText = opts?.holdReason ?? "excluded_from_subset";
    for (const node of nonTargetNodes) {
      // A seat joined with `rig attach` as an external CLI has no tmux session to check, and restore leaves it attached.
      if (seatProcessOwner(resolveSeatKind(this.sessionRegistry.getBindingForNode(node.id)?.attachmentType)) === "external") continue;
      const sessions = this.sessionRegistry.getSessionsForRig(rigId)
        .filter((s) => s.nodeId === node.id && s.status === "running");

      let running = false;
      let unknown = false;
      for (const session of sessions) {
        try {
          if (await this.tmuxAdapter.hasSession(session.sessionName)) { running = true; break; }
        } catch {
          unknown = true;
        }
      }

      if (running || unknown) continue;

      // Clear stale DB-running rows for non-targets proven tmux-dead so
      // inventory projects heldReason honestly (not masked by stale running status).
      for (const session of sessions) {
        this.sessionRegistry.markDetached(session.id);
      }

      this.eventBus.emit({
        type: "node.held",
        rigId,
        nodeId: node.id,
        logicalId: node.logicalId,
        reason: holdReasonText,
      });
      held.push({ nodeId: node.id, logicalId: node.logicalId, reason: holdReasonText });
    }

    return {
      ok: true,
      launched,
      held,
      alreadyRunning,
      failedTargets,
      unmatchedIds: unmatchedIds.length > 0 ? unmatchedIds : undefined,
      warnings: subsetWarnings.length > 0 ? subsetWarnings : undefined,
      snapshotSelection,
      ...(harnessNotStarted ? { harnessNotStarted } : {}),
      nonTargetEffects: {
        mode: opts.nonTargetMode,
        reason: opts.nonTargetMode === "detach_and_hold" ? holdReasonText : null,
        affected: held,
      },
    };
  }

  /** Emit a subset's completion and run the bare-shell notice: the one attempt record every launch path leaves, since
   *  reconcileNodeRuntimeTruth finds an attempt only through restore.started or restore.subset_completed. */
  private async completeSubset(rigId: string, result: RestoreResult, label: string): Promise<HarnessNotStartedReport | undefined> {
    const completed = this.eventBus.emit({ type: "restore.subset_completed", rigId, snapshotId: result.snapshotId,
      // A copy: the notice adds its warnings to the launch's result, not to the event already emitted.
      result: { ...result, warnings: [...result.warnings] } });
    return this.noticeBareShells(rigId, `${label} ${completed.seq}`, result.nodes, result.warnings);
  }

  /** Whether this seat may take `sessionName`, by the launcher's own address check: false when another seat holds it. */
  private addressIsOwn(nodeId: string, sessionName: string): boolean {
    try {
      this.sessionRegistry.assertAddressAvailable(nodeId, sessionName);
      return true;
    } catch (error) {
      if (error instanceof SessionAddressConflict) return false;
      throw error;
    }
  }

  /** Why a keep_alive relaunch of this seat must not happen now (#2940), read under its lifecycle lease: the latest session
   *  records a stop request (a seat stop or a rig down, pending or confirmed), or the seat no longer declares keep_alive.
   *  Null when the relaunch may go on. */
  private keepAliveRefusal(nodeId: string, logicalId: string): string | null {
    const declared = (this.db.prepare("SELECT keep_alive FROM nodes WHERE id = ?").get(nodeId) as { keep_alive: number } | undefined)
      ?.keep_alive === 1;
    if (!declared) return `'${logicalId}' no longer declares keep_alive; it wasn't relaunched.`;
    const latest = this.db.prepare(
      "SELECT intentionally_stopped AS flag FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
    ).get(nodeId) as { flag: number } | undefined;
    if (latest?.flag === 1 || stopBeforeStart(this.db, nodeId)) return `'${logicalId}' was asked to stop; it wasn't relaunched.`;
    return null;
  }

  private captureNodeState(nodeId: string, rigId: string): { binding: import("./types.js").Binding | null; sessions: PriorSession[] } {
    const binding = this.sessionRegistry.getBindingForNode(nodeId);
    const endedAt = this.db.prepare("SELECT ended_at FROM sessions WHERE id = ?");
    const sessions = this.sessionRegistry.getSessionsForRig(rigId)
      .filter((s) => s.nodeId === nodeId && s.status !== "superseded" && s.status !== "exited")
      .map((s) => ({ id: s.id, status: s.status, endedAt: (endedAt.get(s.id) as { ended_at: string | null } | undefined)?.ended_at ?? null }));
    return { binding, sessions };
  }

  /** The nodes whose running session tmux confirms live now, and those whose probe failed, read without mutating anything:
   *  restore chooses its leases from them (a custody lease for a seat it will leave in place), then classifies again under
   *  those leases. */
  private async liveNodeIds(rigId: string): Promise<{ live: Set<string>; unknown: Set<string> }> {
    const { live, unknown } = await this.classifyRunningSessions(rigId);
    const sessions = new Map(this.sessionRegistry.getSessionsForRig(rigId).map(session => [session.id, session.nodeId]));
    return { live: new Set(live.flatMap(id => sessions.get(id) ?? [])), unknown: new Set(unknown.flatMap(id => sessions.get(id) ?? [])) };
  }

  /**
   * Classify ALL DB-running sessions against tmux reality without mutating DB.
   * Scans every session (not just latest-per-node) to catch older live sessions
   * behind newer detached rows. Returns structured classification for the caller
   * to act on: a whole-rig restore leaves a seat with a live session as it is, and
   * an explicit replacement is refused by one; stale sessions get marked detached
   * AFTER the pre_restore snapshot is captured; a seat with an unknown session goes
   * through the ordinary restore with a warning (a replacement is refused by one).
   */
  private async classifyRunningSessions(rigId: string, selectedIds?: Set<string>): Promise<{
    live: string[];
    stale: string[];
    unknown: string[];
  }> {
    const live: string[] = [];
    const stale: string[] = [];
    const unknown: string[] = [];

    for (const session of this.sessionRegistry.getSessionsForRig(rigId)) {
      if (session.status !== "running" || (selectedIds && !selectedIds.has(session.nodeId))) continue;
      // An external CLI's claim has no tmux session; restore leaves it attached (restoreNodeWithCompensation).
      if (seatProcessOwner(resolveSeatKind(this.sessionRegistry.getBindingForNode(session.nodeId)?.attachmentType)) === "external") continue;
      try {
        // Only a confirmed-absent session is stale (marked detached later). tmux that can't be reached is unknown, never ended:
        // hasSession alone says false for both, so the probe is read where the adapter has one.
        const state = typeof this.tmuxAdapter.probeSession === "function"
          ? (await this.tmuxAdapter.probeSession(session.sessionName)).state
          : (await this.tmuxAdapter.hasSession(session.sessionName)) ? "present" : "absent";
        if (state === "present") live.push(session.id);
        else if (state === "absent") stale.push(session.id);
        else unknown.push(session.id);
      } catch {
        // tmux check failed — fail closed: classify as unknown so restore blocks
        unknown.push(session.id);
      }
    }

    return { live, stale, unknown };
  }

  /** Called under a new lifecycle lease, after startup has released its own leases. */
  private async stopAutomaticOccupant(target: AutomaticSeatReplacement): Promise<string | null> {
    const current = (stopped = false) => {
      const row = this.db.prepare(`SELECT s.id, s.status, s.session_name AS name, s.resume_type AS resumeType,
        s.resume_token AS resumeToken, s.resume_provenance AS provenance, s.origin, b.tmux_session AS bound, b.tmux_pane AS pane
        FROM sessions s LEFT JOIN bindings b ON b.node_id = s.node_id
        WHERE s.node_id = ? AND s.status != 'superseded' ORDER BY s.created_at DESC, s.id DESC LIMIT 1`)
        .get(target.nodeId) as { id: string; status: string; name: string; resumeType: string | null; resumeToken: string | null; provenance: string | null; origin: string; bound: string | null; pane: string | null } | undefined;
      return row?.id === target.sessionId && row.status === (stopped ? "exited" : "running") && row.origin !== "claimed" && row.bound === row.name
        && row.resumeType === target.resumeType && row.resumeToken === target.resumeToken
        && (!target.corrected || row.provenance === "operator") ? row : null;
    };
    const row = current();
    if (!row) return "Startup occupant or correction changed; no replacement attempted.";
    const probe = await this.tmuxAdapter.probeSession(row.name);
    if (probe.state !== "present") return "Startup terminal is absent or unknown; no replacement attempted.";
    const observedPane = await observeSolePane(this.tmuxAdapter, row.name);
    if (!observedPane.ok || observedPane.pane !== row.pane) return "Startup terminal pane no longer matches its managed binding; nothing replaced.";
    const afterProbe = current();
    if (!afterProbe || afterProbe.name !== row.name || afterProbe.pane !== row.pane) return "Startup occupant or correction changed during the terminal probe; no replacement attempted.";
    this.tmuxAdapter.deliveryGuard?.checkInput(row.name);
    const killed = await this.tmuxAdapter.killSession(row.name);
    if (!killed.ok) return "Could not stop the startup occupant; no replacement attempted.";
    if (!current()) return "Startup occupant changed during stop; no replacement launched.";
    this.sessionRegistry.updateStatus(target.sessionId, "exited");
    this.tmuxAdapter.deliveryGuard?.rebindLifecycle(target.nodeId);
    // Killing the last session ends tmux's server. Reopen an empty server before proving absence.
    await this.tmuxAdapter.startServer();
    const absent = await this.tmuxAdapter.probeSession(row.name);
    if (absent.state !== "absent") return "Startup terminal absence is unconfirmed; no replacement launched.";
    if (!current(true)) return "Startup occupant changed during stop; no replacement launched.";
    // Retain the name pin; ordinary restore clears it. Compensation sees an exited predecessor.
    return null;
  }

  private clearStaleState(nodeId: string, rigId: string, opts: { keepBinding?: boolean } = {}): void {
    if (!opts.keepBinding) this.sessionRegistry.clearBinding(nodeId);
    const sessions = this.sessionRegistry.getSessionsForRig(rigId);
    for (const sess of sessions) {
      if (sess.nodeId === nodeId && sess.status !== "superseded" && sess.status !== "exited") {
        this.sessionRegistry.markSuperseded(sess.id);
      }
    }
  }

  private restoreNodeState(nodeId: string, priorState: { binding: import("./types.js").Binding | null; sessions: PriorSession[] }): void {
    // Restore prior binding EXACTLY, not as a partial merge. The launch path
    // may have created a binding for this node (NodeLauncher), and
    // updateBinding alone is an upsert MERGE: a null prior binding would
    // leave the launched binding pointing at a killed session, and null
    // prior fields would silently preserve launched-row values. Clear first,
    // then recreate from the prior fields — or leave absent when no prior
    // binding existed. Shared by launch-failure compensation and
    // rollbackToZeroSession so both carry the same exact semantics.
    this.sessionRegistry.clearBinding(nodeId);
    if (priorState.binding) {
      this.sessionRegistry.updateBinding(nodeId, {
        attachmentType: priorState.binding.attachmentType ?? undefined,
        tmuxSession: priorState.binding.tmuxSession ?? undefined,
        tmuxWindow: priorState.binding.tmuxWindow ?? undefined,
        tmuxPane: priorState.binding.tmuxPane ?? undefined,
        externalSessionName: priorState.binding.externalSessionName ?? undefined,
        cmuxWorkspace: priorState.binding.cmuxWorkspace ?? undefined,
        cmuxSurface: priorState.binding.cmuxSurface ?? undefined,
      });
    }
    // Restore prior session statuses, and the end each row had: clearing stale state marked these rows ended, which stamped
    // ended_at (migration 210), and a row put back as not ended must not keep that stamp or its real end would go unrecorded.
    const putBackEnd = this.db.prepare("UPDATE sessions SET ended_at = ? WHERE id = ?");
    for (const sess of priorState.sessions) {
      this.sessionRegistry.updateStatus(sess.id, sess.status);
      putBackEnd.run(sess.endedAt, sess.id);
    }
  }

  /** The snapshot occupant's own session as the same-session rule (sameSessionMovedOn) reads it now: moved on since the
   *  snapshot (a recorded rotation or a later operator repair), unread, or not. `rows` lets a caller read the rig once. */
  private sameSessionSelection(rigId: string, nodeId: string, saved: { id: string; resumeToken?: string | null }, snapshotId: string,
    rows?: readonly Session[]): ReturnType<typeof sameSessionMovedOn> {
    const live = (rows ?? this.sessionRegistry.getSessionsForNodes(rigId, [nodeId]))
      .find(row => row.id === saved.id && row.nodeId === nodeId && row.status !== "superseded");
    return live ? sameSessionMovedOn(this.db, live, saved.resumeToken, snapshotId) : { kind: "none" };
  }

  /** The snapshot as an automatic restore launches it, for its reports only (the shared-conversation comparisons): each
   *  resolved occupant's token as the same-session rule selects it, under the same conditions restoreNodeCore applies.
   *  The stored snapshot is never changed; a copy is made only when a token differs. */
  private launchTokenView(rigId: string, snapshotId: string, data: SnapshotData): SnapshotData {
    let view: SnapshotData | null = null;
    const rows = this.sessionRegistry.getSessionsForRig(rigId);
    const live = new Map((this.rigRepo.getRig(rigId)?.nodes ?? []).map((current) => [current.id, current]));
    for (const node of data.nodes) {
      const current = live.get(node.id);
      if (!current || (current.restorePolicy ?? node.restorePolicy ?? "resume_if_possible") !== "resume_if_possible") continue;
      const active = resolveActiveSnapshotSession(data, node.id);
      if (active.kind !== "resolved") continue;
      const moved = this.sameSessionSelection(rigId, node.id, active.session, snapshotId, rows);
      if (moved.kind !== "rotated" && moved.kind !== "repaired") continue;
      view ??= structuredClone(data);
      const copy = resolveActiveSnapshotSession(view, node.id);
      if (copy.kind !== "resolved") continue;
      copy.session.resumeToken = moved.session.resumeToken;
      copy.session.resumeType = moved.session.resumeType;
    }
    return view ?? data;
  }

  /**
   * #3218 item 3 (B1 of its review; points 3 to 5 of the maintainer's): the agents this restore resumes, compared with
   * the known agents outside it, with their recorded status (in this rig outside a replacement's selection, kept
   * attached to an external CLI or held for startup, or in another rig), from the same rigs rig restore-check reads: the
   * listed ones, archived rigs left out. Named in the restore's warnings; nothing is refused, stopped or picked, and an
   * inventory that cannot be read says the comparison is unavailable. Every status comes from the one observation taken
   * before the restore changed anything (observeConversationRecords).
   */
  private conversationPartners(rigId: string, data: SnapshotData, observed: ConversationRecords, freshLogicalIds: string[] | undefined,
    currentRuntimes: Record<string, string | null | undefined>, heldLogicalIds: string[]): string[] {
    const resuming = resumingConversationSeats(data, { freshLogicalIds, currentRuntimes,
      currentRestorePolicies: Object.fromEntries((this.rigRepo.getRig(rigId)?.nodes ?? []).map(current => [current.logicalId, current.restorePolicy])), currentStatuses: observed.currentStatuses,
      attachedLogicalIds: observed.attachedLogicalIds, heldLogicalIds });
    if (!resuming.some(pairableConversation)) return [];
    if (observed.inventory === null) {
      return [`Restore pre-validation: the shared-conversation comparison with agents outside this restore is unavailable (${observed.unavailable}).`];
    }
    // Left out: only the seats restore launches. One kept attached to an external CLI (left_attached) stays running
    // with its conversation, and one held for startup keeps its current session: both are compared as agents outside
    // the restore (the maintainer's reviews of #3250).
    const launched = new Set(resolveSnapshotRestoreTopology(data).intendedNodes.map((node) => node.logicalId)
      .filter((logicalId) => !observed.attachedLogicalIds.includes(logicalId) && !heldLogicalIds.includes(logicalId)));
    const others = observed.inventory
      .filter((entry) => !(entry.rigId === rigId && launched.has(entry.logicalId)) && holdsRecordedConversation(entry))
      .map((entry) => ({
        seat: entry.canonicalSessionName ?? `${entry.logicalId}@${entry.rigName}`,
        state: entry.sessionStatus ?? "unknown",
        resumeType: entry.resumeType,
        resumeToken: entry.resumeToken,
      }));
    const rigName = data.rig?.name ?? rigId;
    return describePartners(resuming.map((entry) => ({ ...entry, seat: `${entry.seat}@${rigName}` })), others)
      .map((warning) => `Restore pre-validation: ${warning}`);
  }

  /** The one observation of the seat records the shared-conversation report names (#3250, the maintainer's 3rd
   *  review), taken before any restore mutation: the seats kept attached to an external CLI, from their bindings (the
   *  record that makes restore leave them running, left_attached, instead of launching them), and, only when this
   *  restore would resume a seat with a recorded conversation it can pair (pairableConversation), ONE read of the node inventory of the listed rigs and
   *  this rig (an archived rig's restore inclusive): this rig's seats' sessionStatus and the partners' records. A seat of
   *  this rig whose current session is recorded running and was found stale by classifyRunningSessions (no tmux session)
   *  is named detached, the status this restore gives it before it launches anything, so the report never calls it
   *  running. An inventory that cannot be read leaves the partner comparison unavailable; this rig's own statuses then
   *  come from a read of this rig alone ("unknown" when that fails too). */
  private observeConversationRecords(rigId: string, data: SnapshotData, freshLogicalIds: string[] | undefined,
    currentRuntimes: Record<string, string | null | undefined>, staleSessionIds: readonly string[]): ConversationRecords {
    const attachedLogicalIds = (this.rigRepo.getRig(rigId)?.nodes ?? [])
      .filter((node) => seatProcessOwner(resolveSeatKind(this.sessionRegistry.getBindingForNode(node.id)?.attachmentType)) === "external")
      .map((node) => node.logicalId);
    if (!resumingConversationSeats(data, { freshLogicalIds, currentRuntimes,
      currentRestorePolicies: Object.fromEntries((this.rigRepo.getRig(rigId)?.nodes ?? []).map(current => [current.logicalId, current.restorePolicy])), attachedLogicalIds }).some(pairableConversation)) {
      return { currentStatuses: {}, attachedLogicalIds, inventory: [] };
    }
    const staleIds = new Set(staleSessionIds);
    // An inventory entry is its node's newest session (node-inventory's ORDER BY id DESC). It is named detached only
    // when that session is a stale one, not when an older session of the node is.
    const newestByNode = new Map<string, string>();
    for (const session of this.sessionRegistry.getSessionsForRig(rigId)) {
      const newest = newestByNode.get(session.nodeId);
      if (newest === undefined || session.id > newest) newestByNode.set(session.nodeId, session.id);
    }
    const staleNodeIds = new Set([...newestByNode].filter(([, sessionId]) => staleIds.has(sessionId)).map(([nodeId]) => nodeId));
    const labelled = (entry: NodeInventoryEntry): NodeInventoryEntry =>
      entry.rigId === rigId && entry.sessionStatus === "running" && staleNodeIds.has(entry.nodeId) ? { ...entry, sessionStatus: "detached" } : entry;
    const statusesOf = (entries: readonly NodeInventoryEntry[]) => Object.fromEntries(entries.map((entry) => [entry.logicalId, entry.sessionStatus ?? null]));
    try {
      const byRig = getNodeInventoryForRigs(this.db, new Set([...this.rigRepo.listRigs().map((rig) => rig.id), rigId]));
      const inventory = [...byRig.values()].flat().map(labelled);
      return { currentStatuses: statusesOf(inventory.filter((entry) => entry.rigId === rigId)), attachedLogicalIds, inventory };
    } catch (err) {
      let currentStatuses: Record<string, string | null> = {};
      try {
        currentStatuses = statusesOf((getNodeInventoryForRigs(this.db, new Set([rigId])).get(rigId) ?? []).map(labelled));
      } catch { /* every seat "unknown" */ }
      return { currentStatuses, attachedLogicalIds, inventory: null, unavailable: err instanceof Error ? err.message : String(err) };
    }
  }

  private computeRestorePlan(data: SnapshotData): PlanEntry[] {
    const nodes = resolveSnapshotRestoreTopology(data).intendedNodes;
    const edges = data.edges;

    // Build adjacency for launch-dependency edges only
    // For delegates_to: source must launch before target
    // For spawned_by: target must launch before source
    const nodeIds = nodes.map((n) => n.id);
    const inDegree: Record<string, number> = {};
    const adjacency: Record<string, string[]> = {};

    for (const id of nodeIds) {
      inDegree[id] = 0;
      adjacency[id] = [];
    }

    for (const edge of edges) {
      if (!LAUNCH_DEPENDENCY_KINDS.has(edge.kind)) continue;

      let from: string;
      let to: string;

      if (edge.kind === "delegates_to") {
        from = edge.sourceId;
        to = edge.targetId;
      } else {
        // spawned_by: target (parent) must launch before source (child)
        from = edge.targetId;
        to = edge.sourceId;
      }

      if (adjacency[from] && inDegree[to] !== undefined) {
        adjacency[from]!.push(to);
        inDegree[to] = (inDegree[to] ?? 0) + 1;
      }
    }

    // Topological sort with alphabetical tiebreaker by logical_id
    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    const queue = nodeIds
      .filter((id) => (inDegree[id] ?? 0) === 0)
      .sort((a, b) => {
        const na = nodeById.get(a)!.logicalId;
        const nb = nodeById.get(b)!.logicalId;
        return na.localeCompare(nb);
      });

    const order: string[] = [];
    while (queue.length > 0) {
      const current = queue.shift()!;
      order.push(current);

      const neighbors = (adjacency[current] ?? []).slice().sort((a, b) => {
        const na = nodeById.get(a)!.logicalId;
        const nb = nodeById.get(b)!.logicalId;
        return na.localeCompare(nb);
      });

      for (const neighbor of neighbors) {
        inDegree[neighbor] = (inDegree[neighbor] ?? 1) - 1;
        if ((inDegree[neighbor] ?? 0) === 0) {
          // Insert in sorted position
          const logicalId = nodeById.get(neighbor)!.logicalId;
          let inserted = false;
          for (let i = 0; i < queue.length; i++) {
            if (nodeById.get(queue[i]!)!.logicalId.localeCompare(logicalId) > 0) {
              queue.splice(i, 0, neighbor);
              inserted = true;
              break;
            }
          }
          if (!inserted) queue.push(neighbor);
        }
      }
    }

    return order.map((id) => ({
      node: nodeById.get(id)!,
    }));
  }

  /**
   * Restore one planned seat, checking continuity before launching its occupant.
   * Preserve prior state so a failed launch or resume can be compensated.
   */
  /** Restore one seat, then arm its continuity notice when a session is running again. Every restore path (the whole rig, a
   *  subset, a kept pane, a selected history) goes through here, so the notice is armed the same way for all of them. */
  private async restoreNodeWithCompensation(...args: Parameters<RestoreOrchestrator["restoreNodeCore"]>): Promise<RestoreNodeResult> {
    const guidance: CodexGuidanceObservation = {};
    args[4] = { ...args[4], codexGuidance: guidance };
    const result = await this.restoreNodeCore(...args);
    const budgetWarning = codexGuidanceWarning(guidance);
    if (budgetWarning) args[5]?.push(`${result.nodeId}: ${budgetWarning}`);
    if (this.armContinuity && CONTINUITY_ARMED_STATUSES.has(result.status)) {
      try {
        const problem = await this.armContinuity(args[1], result.nodeId);
        if (problem) args[5]?.push(problem);
      } catch (error) {
        args[5]?.push(`continuity policy was not armed for ${result.logicalId}: ${(error as Error).message}`);
      }
    }
    return result;
  }

  /** @internal The restore of one seat; call `restoreNodeWithCompensation`, which also arms its continuity notice. */
  async restoreNodeCore(
    entry: PlanEntry,
    rigId: string,
    snapshotId: string,
    data: SnapshotData,
    opts?: { adapters?: Record<string, import("./runtime-adapter.js").RuntimeAdapter>; fsOps?: { exists(path: string): boolean }; freshStartup?: RefreshedStartupSelection; cwdOverride?: string; freshLogicalIds?: string[]; freshOnMissingConversation?: boolean; onSessionLaunched?: (nodeId: string, sessionId: string) => void; automaticReplacements?: AutomaticSeatReplacement[]; keepPane?: boolean; emptyShellPane?: string; keepClaudeLaunch?: boolean; keepEffort?: string; keepModel?: string; onKeptModel?: (kept: KeptModel) => void; onLaunchEffort?: (selected: LaunchEffortSelection) => void; selectedHistory?: SelectedRestoreHistory; resumePeriodicCarry?: boolean; followCurrentSession?: boolean; followResolvedOnly?: boolean; automaticSnapshot?: boolean; requireCurrentOccupant?: boolean; standby?: StandbyStop; beforeDispatch?: () => boolean; kernelSeat?: { attemptId: number; seat: KernelRestoreSeat }; codexGuidance?: CodexGuidanceObservation },
    warnings?: string[],
    preserveStoppedCurrent = false,
  ): Promise<RestoreNodeResult> {
    // #4475 r2: the early catalog scan's rejection notes, exactly as added to `warnings`.
    let earlyRejections: string[] = [];
    // `--cwd`: the seat launches, resumes and gets its guidance and checkpoint in the given directory, for this run only.
    if (opts?.cwdOverride) entry = { ...entry, node: { ...entry.node, cwd: opts.cwdOverride } };
    // Compare against the live logical target without changing saved post-launch inputs.
    const node = entry.node;
    // Activity-hook restore gaps (#1530) are collected out-of-band: postLaunchRestore
    // has many return points, so they ride alongside `warnings` and are attached below.
    const activityHookGaps: string[] = [];
    const liveNode = this.rigRepo.getRig(rigId)?.nodes.find(current => current.logicalId === node.logicalId
      && (!opts?.selectedHistory || current.id === node.id));
    const nodeId = node.id;
    // #3245: launch.claude_sideload, read once for this seat's restore: its captured arguments, router, launch and resume.
    const sideload = claudeSideloadEnabled();
    // The seat's live state (its binding and sessions) is on the node the launcher uses, found by logical id: a seat
    // recreated after the snapshot runs under a new id. The snapshot's id stays the key for the snapshot's own data.
    const seatNodeId = liveNode?.id ?? nodeId;
    const selectedHistory = opts?.selectedHistory;
    if (selectedHistory && (!liveNode || selectedHistory.nodeId !== nodeId || !selectedHistory.beforeEffect())) {
      return { nodeId, logicalId: node.logicalId, status: "failed", error: "The selected seat or history changed before launch.", notStarted: true };
    }
    // A selected restore that returns before its launch says so, as a known fact for the startup that selected it.
    const notStarted = selectedHistory ? { notStarted: true as const } : {};

    // A seat joined with `rig attach` as an external CLI keeps its attachment: launching here would replace it.
    const external = this.sessionRegistry.getBindingForNode(seatNodeId);
    if (external && seatProcessOwner(resolveSeatKind(external.attachmentType)) === "external") {
      return { nodeId, logicalId: node.logicalId, status: "left_attached", error: leftAttachedReason(external.externalSessionName ?? node.logicalId), ...notStarted };
    }
    // A seat's saved directory that isn't on this machine (a workspace restored onto another home) is named plainly, with
    // the way to launch elsewhere; nothing is refused here, and the launch below goes on as before.
    const savedCwd = node.cwd ?? liveNode?.cwd;
    const launchElsewhere = `To launch this rig's seats in another directory for this run: rig up ${data.rig?.name ?? rigId} --existing --cwd <dir>.`;
    // Where the line is, so that once the launch below has run it can also name the folder the seat started in.
    let missingCwdAt = -1;
    // Only a confirmed absence is named missing (folderPresent): a folder that can't be looked into isn't.
    if (!opts?.cwdOverride && savedCwd && isAbsolute(savedCwd) && opts?.fsOps && !folderPresent(savedCwd) && warnings) {
      missingCwdAt = warnings.push(`Restore: ${node.logicalId}'s working directory ${savedCwd} doesn't exist on this machine. ${launchElsewhere}`) - 1;
    }

    // OPR.0.5.7.1 (bought ordering blocker, baton 0efd154d): D1 present-map
    // ambiguity must be DETECTED before any continuity_state short-circuit —
    // a pod node in 'restoring' otherwise returns a silent status "fresh"
    // (classified running downstream) while the occupant truth is ambiguous,
    // bypassing A1's loud-failure semantics. Resolved/none/legacy states
    // fall through to absent-history classification and the continuity check.
    const selectedRows = selectedHistory ? data.sessions.filter(row => row.nodeId === nodeId && row.id === selectedHistory.historySessionId) : [];
    if (selectedHistory && selectedRows.length !== 1) {
      return { nodeId, logicalId: node.logicalId, status: "failed", error: "The selected history is no longer in this snapshot.", notStarted: true };
    }
    const occupantResolution = selectedHistory
      ? { kind: "resolved" as const, session: selectedRows[0]! }
      : resolveActiveSnapshotSession(data, nodeId);
    if (occupantResolution.kind === "ambiguous") {
      return {
        nodeId,
        logicalId: node.logicalId,
        status: "failed",
        error: activeOccupantAmbiguityError(occupantResolution.candidateIds, occupantResolution.detail),
      };
    }

    const freshRequested = opts?.freshLogicalIds?.includes(node.logicalId) ?? false;
    const declaredRestorePolicy = liveNode?.restorePolicy ?? node.restorePolicy;
    // R2 (#2829 review): a stale snapshot must never silently replace the seat's current
    // conversation. If the snapshot's occupant is not the agent's latest session, park for a
    // decision (an explicit history selection or --fresh deliberately overrides this).
    if (opts?.requireCurrentOccupant && occupantResolution.kind === "resolved" && !selectedHistory && !freshRequested) {
      const latestLive = this.sessionRegistry.getSessionsForRig(rigId)
        .filter(row => row.nodeId === nodeId)
        .reduce<Session | null>((latest, row) => !latest || row.id > latest.id ? row : latest, null);
      if (latestLive && latestLive.id !== occupantResolution.session.id) {
        return { nodeId, logicalId: node.logicalId, status: "awaiting-decision",
          error: `The snapshot's occupant is no longer ${node.logicalId}'s current session. No session was started. Restore the original session manually, or deliberately start only this seat fresh: ${this.freshSeatCommand(rigId, data, node.logicalId)}.`,
          ...notStarted };
      }
    }
    const snapshotCarry = opts?.resumePeriodicCarry && !selectedHistory && !freshRequested
      && (declaredRestorePolicy ?? "resume_if_possible") === "resume_if_possible"
      && occupantResolution.kind === "none" && liveNode?.id === nodeId
      ? data.periodicResumeSourcesByNode?.[nodeId] : undefined;
    // The seat's current session, when the snapshot's choice (its occupant, else its carried source) predates it.
    let currentSession: Session | undefined;
    // A carried source that names another agent is a contradictory record: its own decision below stands.
    if (opts?.followCurrentSession && !(opts.followResolvedOnly && occupantResolution.kind !== "resolved") && !selectedHistory && !freshRequested && liveNode?.id === nodeId
      && (declaredRestorePolicy ?? "resume_if_possible") === "resume_if_possible" && !(snapshotCarry && snapshotCarry.nodeId !== nodeId)) {
      const snapshotSource = occupantResolution.kind === "resolved" ? occupantResolution.session
        : snapshotCarry?.nodeId === nodeId ? snapshotCarry : null;
      const follow = followCurrentSeatSession(this.db, this.sessionRegistry.getSessionsForRig(rigId), rigId, nodeId,
        snapshotSource?.id ?? null, liveNode.runtime ?? node.runtime, snapshotSource?.resumeToken);
      if (follow.kind === "decide") {
        return { nodeId, logicalId: node.logicalId, status: "awaiting-decision",
          error: follow.error(node.logicalId, this.freshSeatCommand(rigId, data, node.logicalId)), ...notStarted };
      }
      if (follow.kind === "resume") {
        currentSession = follow.session;
        warnings?.push(`${node.logicalId}: the selected snapshot predates this seat's current conversation (session ${follow.session.id}), so this launch resumes that conversation, not the snapshot's.`);
      }
    }
    // The snapshot chosen automatically, its own session moved on since: a recorded Claude rotation or a later operator repair
    // (sameSessionMovedOn, the one rule for every automatic selection). This launch uses the session's current token; a
    // snapshot a person named, a selected history and --fresh keep theirs. Evidence that can't be read keeps the snapshot's.
    // Its notice names the selection, not an outcome (the seat's result says whether it resumed), and is said at dispatch,
    // so a return that launches nothing says nothing about it.
    let selectionNotice: string | undefined;
    if (!currentSession && opts?.automaticSnapshot && occupantResolution.kind === "resolved" && !selectedHistory && !freshRequested
      && liveNode?.id === nodeId && (declaredRestorePolicy ?? "resume_if_possible") === "resume_if_possible") {
      const moved = this.sameSessionSelection(rigId, nodeId, occupantResolution.session, snapshotId);
      if (moved.kind === "repaired") {
        currentSession = moved.session;
        selectionNotice = `Restore: ${node.logicalId} was set to resume the conversation an operator recorded for it after this snapshot was taken `
          + `(rig seat set-resume-token), not the one the snapshot saved; its result says whether it resumed. Name a snapshot to use its own.`;
      } else if (moved.kind === "rotated") {
        currentSession = moved.session;
        selectionNotice = `${node.logicalId}: its conversation took a new id after this snapshot was taken, so this launch was set to resume the current one.`;
      } else if (moved.kind === "unread") {
        selectionNotice = `Restore: couldn't read whether an operator set a newer resume token for ${node.logicalId} after this snapshot, `
          + `so it was set to resume the conversation the snapshot saved.`;
      }
    }
    const carried = currentSession ?? snapshotCarry;
    if (!currentSession && carried && carried.nodeId !== nodeId) {
      return { nodeId, logicalId: node.logicalId, status: "awaiting-decision", error: "The periodic resume source belongs to another agent. No session was started." };
    }
    if (carried && !currentSession) {
      // The launch lifecycle lease is held here, before any stale-state cleanup
      // or destination registration. Capture-time eligibility can have expired
      // without another tick; never resume a conversation a fresh launch retired.
      if (!periodicCarryIsCurrent(this.db, this.sessionRegistry.getSessionsForRig(rigId), rigId, nodeId, carried, liveNode?.runtime, node.runtime, declaredRestorePolicy)) {
        return { nodeId, logicalId: node.logicalId, status: "awaiting-decision",
          error: "The periodic resume source is no longer this seat's current resumable session. No session was started. Review its history or deliberately start this seat fresh." };
      }
    }
    // R2b/C (#2829 review): the same protection for a snapshot that has no occupant for
    // the seat. Two ways a cold start would silently replace a conversation the seat had:
    //   R2b — the seat started after the snapshot was taken, so a live session is newer
    //   than everything the snapshot records; and
    //   C — the snapshot explicitly recorded the occupant absent but retained the seat's
    //   conversation history under resume_if_possible with no token, which the
    //   resume-history guard skips. Both park for a decision instead of fresh-launching;
    //   explicit history selection and --fresh deliberately override. An eligible selected
    //   carry is validated above and resumes below, so both parks give way to it
    //   (round 4: C must not park a valid periodic carry).
    if (opts?.requireCurrentOccupant && occupantResolution.kind === "none" && !selectedHistory
      && !freshRequested && !carried) {
      const seatSessions = data.sessions.filter(row => row.nodeId === nodeId);
      const latestLive = this.sessionRegistry.getSessionsForRig(rigId)
        .filter(row => row.nodeId === nodeId)
        .reduce<Session | null>((latest, row) => !latest || row.id > latest.id ? row : latest, null);
      const newestSnapshotId = seatSessions.reduce<string | null>((newest, row) => !newest || row.id > newest ? row.id : newest, null);
      const ranAfterSnapshot = latestLive !== null && (newestSnapshotId === null || latestLive.id > newestSnapshotId);
      const newestSnapshotRow = seatSessions.reduce<(typeof seatSessions)[number] | null>((newest, row) => !newest || row.id > newest.id ? row : newest, null);
      const retainedResumeHistory = !!newestSnapshotRow
        && (declaredRestorePolicy ?? newestSnapshotRow.restorePolicy ?? "resume_if_possible") === "resume_if_possible";
      if (ranAfterSnapshot || retainedResumeHistory) {
        const why = ranAfterSnapshot
          ? `The seat has a session newer than the snapshot's, and the snapshot records no occupant for it.`
          : `The snapshot records no active occupant for the seat but retains its conversation history under resume_if_possible.`;
        return { nodeId, logicalId: node.logicalId, status: "awaiting-decision",
          error: `${why} No session was started. Restore the original session manually, or deliberately start only this seat fresh: ${this.freshSeatCommand(rigId, data, node.logicalId)}.`,
          ...notStarted };
      }
    }
    let resumeSession = currentSession ?? (occupantResolution.kind === "resolved" ? occupantResolution.session : carried ?? null);
    if (occupantResolution.kind === "none" && preserveStoppedCurrent && !freshRequested && !carried) {
      return { nodeId, logicalId: node.logicalId, status: "awaiting-decision", error: stoppedSnapshotReason(node.logicalId, data.rig.name) };
    }
    const runtimeError = restoreRuntimeCompatibilityError(liveNode ? liveNode.runtime : node.runtime,
      data.nodeStartupContext?.[nodeId]?.runtime);
    if (runtimeError) {
      return { nodeId, logicalId: node.logicalId, status: "awaiting-decision", error: runtimeError, ...notStarted };
    }

    // Classify absent-seat history before the continuity short-circuit: a
    // restoring seat must not report fresh while its forecast awaits a decision.
    const priorWithToken = occupantResolution.kind === "none" && !freshRequested && !carried
      && (declaredRestorePolicy ?? "resume_if_possible") === "resume_if_possible"
      ? data.periodicResumeSourcesByNode?.[nodeId] ?? absentSeatResumeHistory(data.sessions, nodeId, declaredRestorePolicy)
      : null;
    if (priorWithToken) {
      return { nodeId, logicalId: node.logicalId, status: "awaiting-decision", error: absentSeatResumeHistoryError(node.logicalId, priorWithToken.resumeType, this.rigRepo.getRig(rigId)?.rig.name ?? data.rig.name) };
    }

    // Consult live continuity state BEFORE clearing stale state, keyed on the live seat and its pod: a pod recreated
    // after the snapshot runs under a new id too.
    const seatPodId = liveNode?.podId ?? node.podId;
    if (seatPodId) {
      const continuityRow = this.db.prepare(
        "SELECT status FROM continuity_state WHERE pod_id = ? AND node_id = ?"
      ).get(seatPodId, seatNodeId) as { status: string } | undefined;
      if (continuityRow) {
        if (continuityRow.status === "restoring") {
          if (selectedHistory) return { nodeId, logicalId: node.logicalId, status: "failed", error: "Continuity recovery already owns this seat.", notStarted: true };
          if (opts?.automaticReplacements?.some(target => target.nodeId === nodeId)) {
            return { nodeId, logicalId: node.logicalId, status: "awaiting-decision", error: "Continuity recovery owns this seat; its startup occupant was left unchanged." };
          }
          warnings?.push(`Node ${node.logicalId}: continuity state is 'restoring', skipping`);
          return { nodeId, logicalId: node.logicalId, status: "fresh" };
        }
        if (continuityRow.status === "degraded") {
          warnings?.push(`Node ${node.logicalId}: continuity state is 'degraded', proceeding with caution`);
        }
      }
    }

    // OPR.0.3.4.2 (A) + OPR.0.4.3.20 FR-7 — PRE-LAUNCH stop-and-ask classification,
    // BEFORE clearStaleState / launchNode, so `awaiting-decision` means ZERO session
    // started and prior state is untouched.
    //
    // FR-7 (Gap 1): a `resume_if_possible` seat that HAD a session (a snapshot
    // session row exists) but has NO usable token stops here — whether or not a
    // resume SOURCE was recorded. The old scope required a recorded source, so a
    // crashed seat with a session row but no captured token silently fresh-primed
    // (identity-replaced while looking healthy). A node with NO session row at all
    // never ran / has nothing to resume → it legitimately fresh-primes (falls
    // through). The ONLY default fresh-prime is now: no prior session, a genuinely
    // non-resume policy (relaunch_fresh / checkpoint_only), or explicit `--fresh`.
    {
      // OPR.0.5.7.1 D1 — the active occupant was RESOLVED once at the top of
      // this function (before the continuity consult); ambiguity already
      // returned there, so only resolved/none reach here.
      const snapSession = resumeSession;
      const policy = effectiveRestorePolicy(seatFacts(data, nodeId, node.runtime, liveNode ? liveNode.runtime : node.runtime, liveNode?.restorePolicy), snapSession?.restorePolicy);
      const resumeSourceRecorded = !!snapSession?.resumeType && snapSession.resumeType !== "none";
      // A community harness that can't resume this seat's token (launch-only, or a former runtime's id) stops here; a seat
      // with no token goes on to the "no resume token" stop below.
      if (policy === "resume_if_possible" && snapSession && !freshRequested && communityHarnessOf(snapSession.communityHarness, node.runtime)
        && communityHarnessStopsRestore(node.runtime, snapSession.resumeType, snapSession.resumeToken)) {
        return {
          nodeId,
          logicalId: node.logicalId,
          status: "awaiting-decision",
          error: communityLaunchOnlyRestoreReason(node.runtime, node.logicalId, this.rigRepo.getRig(rigId)?.rig.name ?? data.rig.name),
        };
      }
      // #5224: a built-in Pi occupant whose own launch named a session file Pi has written resumes it, though no token was
      // stored for it (Pi wrote it while the daemon couldn't take the runner's identity). Positive evidence only.
      const written = policy === "resume_if_possible" && snapSession && !snapSession.resumeToken && !freshRequested
        ? piWrittenConversation(this.db, opts?.adapters?.["pi"], { ...snapSession, runtime: liveNode ? liveNode.runtime : node.runtime })
        : null;
      if (written && snapSession) {
        resumeSession = { ...snapSession, resumeType: "pi_session_file", resumeToken: written };
        warnings?.push(`${node.logicalId}: no resume token was recorded, but the session file Pi wrote for this occupant is on disk, so restore resumes it.`);
      }
      if (policy === "resume_if_possible" && snapSession && !snapSession.resumeToken && !freshRequested && !written) {
        const sourceNote = resumeSourceRecorded
          ? `resume source '${snapSession?.resumeType}' recorded but no token available`
          : `no resume token was captured for this seat`;
        // A fresh launch reads the seat's saved startup context and refuses without one (as restore-check says), so a seat
        // with neither isn't offered one. `rig seat set-resume-token <name>` records on the newest session under that name,
        // for a runtime it has a token type for (its route's own lookup and check), so the reason names it only when that
        // is this seat's session.
        if (!this.db.prepare("SELECT 1 FROM node_startup_context WHERE node_id = ? LIMIT 1").get(seatNodeId)) {
          const tokenTarget = this.sessionRegistry.findResumeContextByName(snapSession.sessionName);
          const recordToken = tokenTarget?.sessionId === snapSession.id && resumeTypeForRuntime(tokenTarget.runtime)
            ? `; to record its resume token, pipe it to: rig seat set-resume-token ${shellWord(snapSession.sessionName)} --token-stdin --reason "<why>"`
            : "";
          return {
            nodeId,
            logicalId: node.logicalId,
            status: "awaiting-decision",
            noStartupContext: true,
            error: `Original session unresumable: ${sourceNote}. The seat has no saved startup context either, so it can't be started fresh. No session was started. Restore the original session manually${recordToken}.`,
          };
        }
        return {
          nodeId,
          logicalId: node.logicalId,
          status: "awaiting-decision",
          error: `Original session unresumable: ${sourceNote}. No session was started. Restore the original session manually, or deliberately start only this seat fresh: ${this.freshSeatCommand(rigId, data, node.logicalId)}.`,
        };
      }
    }

    // Recovery owns the old paths until its recorded moves finish. Complete it under the held lease before any effect.
    try { if (hasPendingSeatRenamePaths(this.db, seatNodeId)) this.nodeLauncher.finishPendingSeatRename(seatNodeId); }
    catch (error) { return { nodeId, logicalId: node.logicalId, status: "failed", notStarted: true,
      error: `Seat path move is unfinished; nothing launched: ${String(error)}` }; }

    // All ordinary per-seat preflight decisions precede the destructive effect.
    const replacement = opts?.automaticReplacements?.find(target => target.nodeId === nodeId);
    if (replacement) {
      const error = await this.stopAutomaticOccupant(replacement);
      if (error) return { nodeId, logicalId: node.logicalId, status: "failed", error };
    }
    // Capture prior state for compensation, including an exited replacement predecessor.
    const priorState = this.captureNodeState(seatNodeId, rigId);
    const keptPane = opts?.keepPane ? priorState.binding?.tmuxPane ?? null : null;
    if (opts?.keepPane && (!keptPane || !priorState.binding?.tmuxSession)) {
      return { nodeId, logicalId: node.logicalId, status: "failed", error: `${node.logicalId} has no bound tmux pane to keep, so nothing was stopped.` };
    }
    // #888: keep_alive's relaunch into a pane whose agent exited goes ahead only while it's the pane its check proved and
    // that pane still holds nothing but its idle shell. Otherwise nothing is done: a person may have started something there.
    if (opts?.emptyShellPane && (keptPane !== opts.emptyShellPane || !await verifyPaneEmptyShell({ target: keptPane, tmux: this.tmuxAdapter,
      ...(this.listProcesses ? { listProcesses: this.listProcesses } : {}) }))) {
      return { nodeId, logicalId: node.logicalId, status: "failed", notStarted: true,
        error: `${node.logicalId}'s pane no longer holds only the shell its agent exited into, so nothing was stopped or started there.` };
    }
    // Read before takeover ends the process. An unavailable witness keeps normal launch resolution unchanged.
    const continuation = keptPane && node.runtime === "claude-code" ? await this.claudeContinuationExecutable(keptPane, sideload, opts?.keepClaudeLaunch, this.sessionRegistry.getBindingForNode(seatNodeId)?.tmuxSession ?? undefined, seatNodeId) : undefined;
    // A model this launch was given (`keepModel`) goes with the captured launch, whose --model it replaces.
    const claudeExecutable = continuation?.executable, claudeLauncher = continuation?.launcher;
    const claudeLaunch = continuation?.launch && opts?.keepModel ? { ...continuation.launch, keepModel: opts.keepModel } : continuation?.launch;
    if (opts?.keepClaudeLaunch && keptPane && node.runtime === "claude-code") warnings?.push(...(claudeLaunch?.warnings ?? ["Running Claude launch capture unavailable; using ordinary launch settings."]));

    // Clear stale state so NodeLauncher doesn't see already_bound. A kept pane keeps its binding through the takeover: the
    // delivery guard resolves the pane through it.
    if (selectedHistory && !selectedHistory.beforeEffect()) {
      return { nodeId, logicalId: node.logicalId, status: "failed", error: "The selected seat or history changed before launch.", notStarted: true };
    }
    // `beforeDispatch` (a keep_alive relaunch, #2940): a false answer here, before the first effect, starts nothing.
    if (opts?.beforeDispatch && !opts.beforeDispatch()) {
      return { nodeId, logicalId: node.logicalId, status: "failed", error: "The daemon is shutting down; the seat wasn't relaunched.", notStarted: true };
    }
    const kernelSeat = opts?.kernelSeat?.seat.nodeId === seatNodeId ? opts.kernelSeat : undefined;
    const kernelClear = kernelSeat && !kernelSeat.seat.cleared ? kernelSeat : undefined;
    if (kernelClear) {
      this.eventBus.withNotifyEnvelope(register => {
        this.clearStaleState(seatNodeId, rigId);
        register(this.eventBus.persistWithinTransaction({
          type: "restore.kernel_seat_cleared", rigId, nodeId: seatNodeId, attemptId: kernelClear.attemptId,
        }));
      });
    } else {
      this.clearStaleState(seatNodeId, rigId, { keepBinding: keptPane !== null });
    }
    this.tmuxAdapter.deliveryGuard?.rebindLifecycle(seatNodeId);

    // Derive canonical session name for pod-aware nodes
    const rig = this.rigRepo.getRig(rigId);
    let launchOpts: { sessionName?: string; cwd?: string; keepPane?: string; emptyShellRecheck?: boolean; keepsBoundSessionName?: boolean } | undefined = node.cwd
      ? { cwd: node.cwd }
      : undefined;
    if (keptPane) launchOpts = { ...launchOpts, keepPane: keptPane, ...(opts?.emptyShellPane ? { emptyShellRecheck: true } : {}) };
    let expectedSessionName: string | undefined;

    // OPR.0.4.3.20 FR-5 — pin the resume target to the DURABLY-BOUND session.
    // priorState.binding was captured (above) BEFORE clearStaleState deleted the
    // binding row, so it is the ONLY surviving copy of the name the seat was
    // ACTUALLY bound to. Pinning it means a rename/reshape between the binding
    // and the crash does not silently retarget resume to a re-derived
    // (wrong/nonexistent) pane — the Class-1 fragility. Setting
    // launchOpts.sessionName (not just expectedSessionName) is required:
    // otherwise the launcher re-derives (node-launcher.ts) and writes the
    // derived name back to the binding, defeating the pin. Selection-only — no
    // identity re-key, no schema/derive-helper change. Fallback to the existing
    // derive (below) is observable, never a silent divergence.
    //
    // The seat's newest session row, on the live node the launch registers on. `rig seat stop`, `rig seat clean` and
    // `rig down` delete the binding row but keep the session rows, and every launch registers its session under the name
    // it binds. So with no binding row the newest session names the address the seat last ran under, a name the person
    // chose included (an adopted name an earlier restore kept, a handover successor's), and a name the seat was given
    // after an older snapshot wins over the snapshot's. Only a session OpenRig launched counts: an adopted one released
    // with `rig unclaim` keeps running under its name as its owner's. A seat with no such row (none, or an adopted
    // newest) derives below; a binding row without a tmux session keeps deriving as before. The startup review reads the
    // same row (routes/startup.ts).
    const latest = this.sessionRegistry.newestSession(seatNodeId);
    const lastLaunchedName = !priorState.binding && latest?.origin === "launched" ? latest.sessionName : null;
    const pinnedTarget = priorState.binding?.tmuxSession ?? kernelSeat?.seat.sessionName ?? lastLaunchedName;
    let pinnedTargetUsed = false;
    let unusablePin: { name: string; problem: string } | null = null;
    if (pinnedTarget) {
      const { boundSessionNameProblem, validateSessionName } = await import("./session-name.js");
      // An adopted seat is bound to its own tmux session's name, which need not follow OpenRig's pattern. It is kept
      // when tmux and OpenRig's addressing both keep it as given, so the seat comes back at the address its peers use.
      const conventional = validateSessionName(pinnedTarget);
      const problem = conventional ? null : boundSessionNameProblem(pinnedTarget);
      if (!problem) {
        expectedSessionName = pinnedTarget;
        launchOpts = { ...launchOpts, sessionName: expectedSessionName, ...(conventional ? {} : { keepsBoundSessionName: true }) };
        pinnedTargetUsed = true;
      } else {
        // Binding present but the bound name can't be launched again as given: the seat gets a derived address, said
        // old to new below.
        unusablePin = { name: pinnedTarget, problem };
      }
    } else {
      // Reached with no launched session to keep (none, or an adopted newest one) or a binding row with no tmux session.
      // A launched seat stopped with a supported stop now keeps its name above, so this quiet case is left to a seat whose
      // newest row OpenRig didn't launch and whose exit was recorded as intentional: it derives without a warning. Keep the
      // warning for unclean/legacy state and incomplete binding rows.
      if (priorState.binding || latest?.status !== "exited" || !latest.intentionallyStopped) {
        warnings?.push(`FR-5: no durably-bound session name for ${node.logicalId}; falling back to a derived session name.`);
      }
    }

    // Derived-name FALLBACK — only when no usable pin. The existing derive,
    // unchanged (pod-aware then legacy); preserves back-compat for partial-data rigs.
    if (!pinnedTargetUsed) {
      if (node.podId && rig) {
        // Pod-aware: derive {pod}-{member}@{rigName} from node identity
        const parts = node.logicalId.split(".");
        if (parts.length >= 2) {
          const podPart = parts[0]!;
          const memberPart = parts.slice(1).join(".");
          const { deriveCanonicalSessionName, deriveSessionName } = await import("./session-name.js");
          expectedSessionName = deriveCanonicalSessionName(podPart, memberPart, rig.rig.name);
          launchOpts = { ...launchOpts, sessionName: expectedSessionName };
        }
      }
      if (!expectedSessionName && rig) {
        const { deriveSessionName } = await import("./session-name.js");
        expectedSessionName = deriveSessionName(rig.rig.name, node.logicalId);
      }
    }
    if (unusablePin) {
      // Said before the launch, so it names the attempt: the launch below may still fail and put the prior state back.
      const planned = expectedSessionName ? `"${expectedSessionName}"` : "a derived session name";
      warnings?.push(`FR-5: restore starts ${node.logicalId} as ${planned}, not "${unusablePin.name}", the session name it was bound to: ${unusablePin.problem}. Once it runs there, peers that address "${unusablePin.name}" need ${planned}.`);
    }

    // Write transcript boundary marker BEFORE launch (before pipe-pane attaches)
    // so the marker appears before any post-restore terminal output.
    // Uses "restore attempt" language — honest even if launch subsequently fails.
    // Only under an address this seat may take: a kept name another seat now runs under is that seat's transcript, and the
    // launch below refuses it (address_conflict) anyway.
    if (this.transcriptStore?.enabled && rig && expectedSessionName && this.addressIsOwn(seatNodeId, expectedSessionName)) {
      const markerOk = this.transcriptStore.writeBoundaryMarker(
        rig.rig.name,
        expectedSessionName,
        `restore attempt from snapshot ${snapshotId}`,
      );
      if (!markerOk) {
        warnings?.push(`Transcript boundary marker failed for ${expectedSessionName}`);
      }
    }

    // OPR.0.7.0.13: a Claude seat's team skills come back before its session starts, because the session's plugin list
    // is set then. `rig down` removed the unchanged files OpenRig wrote but kept the records, so they are put back from
    // their recorded sources (only where those still match) and the seat's plugin is written again. An edited or
    // unprovable file is named, never substituted. Following skills additionally refresh their current selection;
    // Codex receives that selection after resume readiness, without replaying other saved startup content.
    // The rehydration's decisions are carried into the fresh relaunch's replay below, so no later writer undoes them.
    let seatRehydration: SeatSkillRehydration | undefined;
    let restoredSkillCatalog: string | undefined;
    if (node.runtime === "claude-code" || node.runtime === "codex") {
      const seatSkills = seatSkillPaths({ rigId, logicalId: node.logicalId, storageKey: node.seatStorageKey, runtime: node.runtime });
      const launchSkills = liveNode ? seatSkillPaths({ rigId, logicalId: liveNode.logicalId,
        storageKey: liveNode.seatStorageKey, runtime: liveNode.runtime ?? node.runtime }) : seatSkills;
      const savedSkills = hasSeatSkillRecords(seatSkills);
      const sameStorage = seatSkills.root === launchSkills.root;
      if (savedSkills && !sameStorage) warnings?.push(`Restore: saved skills for ${node.logicalId} were left out: the snapshot and current seat use different storage roots; no saved skill files were restored.`);
      if (savedSkills && sameStorage) {
        let followsSources = hasFollowingSeatSkills(seatSkills);
        if (node.runtime === "claude-code") warnings?.push(...ensureSeatSkillPlugin(seatSkills).map((w) => `Restore: ${w}`));
        // Skills whose resource says `on_restore: follow_source` take today's bytes and today's selection, before the
        // saved ones are put back; an edit is still kept. When today's selection can't be read, the saved one stands.
        if (this.seatSkillSelection) {
          const today = await this.seatSkillSelection(rigId, nodeId).catch((error: unknown) => ({ ok: false as const, reason: (error as Error).message }));
          if (today.ok) {
            followsSources ||= today.selection.following.length > 0;
            const followed = followSeatSkills(seatSkills, today.selection);
            const changes = [["refreshed", followed.refreshed], ["added", followed.added], ["removed", followed.removed]] as const;
            const summary = changes.filter(([, ids]) => ids.length > 0).map(([what, ids]) => `${what} ${ids.join(", ")}`);
            if (summary.length > 0) warnings?.push(`Restore: ${node.logicalId} follows its skills' sources (on_restore: follow_source): ${summary.join("; ")}`);
            warnings?.push(...followed.warnings);
          } else if (hasFollowingSeatSkills(seatSkills)) {
            warnings?.push(`Restore: ${node.logicalId} keeps its saved skills: today's selection can't be read (${today.reason})`);
          }
        }
        const rehydrated = rehydrateSeatSkills(seatSkills);
        seatRehydration = rehydrated;
        if (rehydrated.restored.length > 0) warnings?.push(`Restore: put back ${rehydrated.restored.length} skill file(s) for ${node.logicalId} from their recorded sources`);
        for (const file of rehydrated.kept) warnings?.push(`Restore: kept ${file}: it differs from what OpenRig wrote there (an edit is never overwritten)`);
        for (const file of rehydrated.missing) warnings?.push(`Restore: ${file} is missing and its recorded source is gone or has changed; not substituted`);
        for (const file of rehydrated.refused) warnings?.push(`Restore: ${file} is not inside this seat's storage (a link on the way); nothing written there`);
        // The seat's generated router is rebuilt from what is now in its storage, for either runtime.
        try {
          // #3245: with launch.claude_sideload off, as the start writes it: a file to read that lists openrig-core's skills too.
          const saved = data.nodeStartupContext?.[nodeId];
          const router = writeSeatSkillRouter(seatSkills, node.runtime === "claude-code" && !sideload ? { claudeWithoutPlugin: true,
            extraSkillsRoots: sideloadOffExtraSkillsRoots({ id: nodeId, runtime: node.runtime }, this.db, sideload, saved ? pluginPathsOf(saved.projectionEntries) : undefined) } : undefined);
          if (router.kept) warnings?.push(`Restore: ${seatRouterKeptNote(router)}`);
        } catch (error) {
          warnings?.push(`Restore: seat_router_not_written: ${(error as Error).message}`);
        }
        // A Codex seat's catalog is rebuilt from what is now in its storage (its startup text sends it on a fresh start).
        if (node.runtime === "codex") {
          try {
            const catalog = writeSeatSkillCatalog(seatSkills);
            // A file the scan can't index is named here, for a restore that never reaches startup's own catalog write
            // (a legacy resume, an early failure). When that write runs, its notes replace these (#4475 r2).
            earlyRejections = seatSkillRejectionNotes(catalog).map((note) => `Restore: ${note}`);
            warnings?.push(...earlyRejections);
            if (catalog.kept) warnings?.push(`Restore: ${seatCatalogKeptNote(catalog)}; the updated catalog was not sent`);
            else if (followsSources) restoredSkillCatalog = catalog.path;
          } catch (error) {
            warnings?.push(`Restore: seat_catalog_not_written: ${seatSkills.catalogPath}: ${(error as Error).message}`);
          }
        }
      }
    }

    // Attempt launch — compensate ONLY if launch itself fails
    // Preserve the snapshot's selected plugins and record the committed session before launch continues.
    const savedStartup = data.nodeStartupContext?.[nodeId];
    const onSessionLaunched = opts?.onSessionLaunched;
    const compensateLaunch = () => {
      if (!kernelClear) return this.restoreNodeState(seatNodeId, priorState);
      // A restart must see both the prior seat state and the reversal of this attempt's clear.
      this.eventBus.withNotifyEnvelope(register => {
        this.restoreNodeState(seatNodeId, priorState);
        register(this.eventBus.persistWithinTransaction({
          type: "restore.kernel_seat_compensated", rigId, nodeId: seatNodeId, attemptId: kernelClear.attemptId,
        }));
      });
    };
    // Asked again after the skills' preparation, just before dispatch; the stale state cleared above is put back.
    if (opts?.beforeDispatch && !opts.beforeDispatch()) {
      compensateLaunch();
      return { nodeId, logicalId: node.logicalId, status: "failed", error: "The daemon is shutting down; the seat wasn't relaunched.", notStarted: true };
    }
    // And again just before the native dispatch, after the shell exists: a false answer there dispatches nothing.
    let refusedBeforeNative = false;
    const beforeNativeDispatch = opts?.beforeDispatch
      ? () => { if (opts.beforeDispatch!()) return true; refusedBeforeNative = true; return false; }
      : undefined;
    // #3395: a launch from stored state reports the seat's stored pool block that can't be used, once for every restore
    // path (resume, fresh, subset and single), read from the live node: a seat recreated after the snapshot launches there.
    warnings?.push(...storedPoolAdvisories(node.logicalId, this.rigRepo.getNodePool(liveNode?.id ?? nodeId)));
    if (selectionNotice) warnings?.push(selectionNotice);
    const launchResult = await this.nodeLauncher.launchNode(rigId, node.logicalId, {
      ...launchOpts,
      claudeSideload: sideload,
      ...(opts?.standby ? { standby: opts.standby } : {}),
      // #3253: a restore or resume is a recovery: nothing of the seat runs, so a limit that can't be applied doesn't stop
      // it. It goes ahead with a structured warning, and the request stays stored for a fresh launch to apply.
      processLimitsMode: "recovery",
      ...(selectedHistory ? { expectedNodeId: nodeId, beforeEffect: selectedHistory.beforeNative,
        beforeRegistration: selectedHistory.beforeRegistration } : {}),
      ...(savedStartup ? { pluginPaths: pluginPathsOf(savedStartup.projectionEntries) } : {}),
      // Reported on the node the session registers on: a recreated seat's keep_alive budget is its live node's.
      ...(onSessionLaunched ? { onSessionRegistered: (sessionId: string) => onSessionLaunched(seatNodeId, sessionId) } : {}),
    });
    if (!launchResult.ok) {
      // Launch failed — restore prior state (compensating action)
      const compensate = !selectedHistory || (launchResult.code !== "selection_changed_after_creation" && selectedHistory.beforeRegistration());
      if (compensate) compensateLaunch();
      // Known compensation needs a failure that left no terminal: one before its creation, or tmux reporting none was
      // created. An unconfirmed creation, a failed write or a later failure isn't known to have left nothing.
      const compensated = compensate && NO_TERMINAL_LAUNCH_CODES.has(launchResult.code);
      return {
        nodeId,
        logicalId: node.logicalId,
        status: selectedHistory && launchResult.code === "selection_changed_after_creation" ? "attention_required" : "failed",
        error: launchResult.message,
        ...(keptPane && NOTHING_STOPPED_LAUNCH_CODES.has(launchResult.code) ? { nothingStopped: true as const } : {}),
        ...(selectedHistory && compensated ? { compensated: true as const } : {}),
      };
    }

    // Launch succeeded — do NOT compensate on post-launch failures
    // (the new session/binding are now the current state)

    // Its tenure is registered now: an OMP seat's saved guidance file follows the folder this launch runs in, for every
    // reader below (the repair before a resume, the replay and the check after the launch). locatedGuidanceContext.
    if (savedStartup && data.nodeStartupContext) {
      data.nodeStartupContext[nodeId] = (await locatedGuidanceContext(savedStartup, opts?.adapters?.["omp-tui"],
        { ...launchResult.binding, cwd: savedCwd ?? "." })) ?? savedStartup;
    }

    // Propagate launch warnings (includes transcript attach failures)
    if (launchResult.warnings?.length) {
      warnings?.push(...launchResult.warnings);
    }
    // Where the seat started, from its own bound pane only (boundPaneFolder): unread, the line names no folder.
    if (missingCwdAt >= 0 && warnings) {
      const startedIn = await this.boundPaneFolder(launchResult.sessionName, launchResult.binding.tmuxPane);
      if (startedIn && startedIn !== savedCwd) {
        warnings[missingCwdAt] = `Restore: ${node.logicalId}'s working directory ${savedCwd} doesn't exist on this machine, so it started in `
          + `${startedIn}. ${launchElsewhere}`;
      }
    }

    // A folder given with `--cwd` that isn't on this machine is named the same way. Where the seat started is read now,
    // before the harness and its startup are replayed, which can change the pane's folder.
    const givenMissing = opts?.cwdOverride && isAbsolute(opts.cwdOverride) && opts.fsOps && warnings && !folderPresent(opts.cwdOverride)
      ? opts.cwdOverride : null;
    const givenStartedIn = givenMissing ? await this.boundPaneFolder(launchResult.sessionName, launchResult.binding.tmuxPane) : null;

    // A selected launch's own blank rolled back after the shell started (postLaunchRestore has many return points).
    const compensation = { ran: false };
    // A fresh replacement refused for a shutdown undoes its own shells, and says how here.
    const shutdownRollback: { outcome?: ShutdownRollback } = {};
    const restored = await this.postLaunchRestore(entry, rigId, data, launchResult.sessionName, launchResult,
      { ...opts, snapshotId, ...(claudeExecutable ? { claudeExecutable } : {}), ...(claudeLaunch ? { claudeLaunch } : {}), ...(claudeLauncher ? { claudeLauncher } : {}), compensation, ...(earlyRejections.length ? { earlyCatalogRejections: earlyRejections } : {}),
        ...(beforeNativeDispatch ? { beforeNativeDispatch, shutdownRollback } : {}) }, warnings, priorState, seatRehydration, resumeSession,
      activityHookGaps, restoredSkillCatalog);
    if (refusedBeforeNative) {
      // Shutdown began after the shell was created: nothing was dispatched into it, so it is rolled back as a blank one
      // is, and the seat is left as it was. A fresh replacement that retired this shell has already done that.
      let outcome = shutdownRollback.outcome;
      if (!outcome) {
        const { rolledBack, terminalStopped, stopUnconfirmed } = await this.rollbackToZeroSession(launchResult.session.nodeId, launchResult.sessionName,
          launchResult.session.id, priorState, undefined, keptPane !== null);
        outcome = { compensated: rolledBack && terminalStopped, ...(stopUnconfirmed ? { unconfirmed: launchResult.sessionName } : {}) };
      }
      return this.shutdownRefusal(rigId, data, nodeId, node.logicalId, outcome);
    }
    // Whether it's still missing is decided once the launch has run: a fresh launch creates it, and a restore doesn't, so the
    // seat's terminal started in tmux's fallback folder.
    if (givenMissing && warnings && !folderPresent(givenMissing)) {
      warnings.push(`Restore: ${node.logicalId}'s working directory ${givenMissing}, given with --cwd, doesn't exist on this machine`
        + (givenStartedIn && givenStartedIn !== givenMissing ? `, so it started in ${givenStartedIn}. ` : ". ") + launchElsewhere);
    }
    // Saved inputs stay keyed by the snapshot; the result names the seat that the launcher actually registered.
    const checked = { ...this.checkRestoredGuidance(restored, entry.node, rigId, data, warnings), nodeId: launchResult.session.nodeId,
      ...(launchResult.session.nodeId !== node.id ? { intendedNodeId: node.id } : {}),
      ...(activityHookGaps.length > 0 ? { restoreGaps: activityHookGaps } : {}),
      ...(keptPane ? { launchStarted: true as const } : {}),
      // #3253: the provisional shell's notice, unless a replacement retired it and reported its own (the key is set).
      ...(launchResult.processLimits && !("processLimits" in restored) ? { processLimits: launchResult.processLimits } : {}) };
    this.tellSeatWhatChanged(checked, entry.node, rigId, launchResult.sessionName, data, launchResult.session.id);
    if (currentSession) {
      // The seat's current conversation was launched, not the selected snapshot's: say which, so a reader of the result
      // (not only its warnings) gets the identity that runs.
      return { ...checked, sourceSessionId: currentSession.id, resultSessionId: launchResult.session.id,
        followedCurrentSession: { sessionId: currentSession.id, resumeType: currentSession.resumeType ?? null, nativeId: currentSession.resumeToken ?? null } };
    }
    return selectedHistory ? { ...checked, sourceSessionId: selectedHistory.historySessionId, resultSessionId: launchResult.session.id,
      ...(compensation.ran ? { compensated: true as const } : {}) } : checked;
  }

  private async claudeContinuationExecutable(pane: string, sideload: boolean, keepLaunch = false, session?: string, nodeId?: string):
    Promise<{ executable: string; launch?: ClaudeContinuationLaunch; launcher?: NonNullable<NodeBinding["claudeLauncher"]> } | undefined> {
    const native = await verifyClaudePaneRuntime({ target: pane, tmux: this.tmuxAdapter,
      ...(this.listProcesses ? { listProcesses: this.listProcesses } : {}) });
    if (!native) return undefined;
    const argv0 = processArgv(native.process.command)[0];
    const executable = argv0 && isAbsolute(argv0) ? argv0 : native.process.executablePath
      ?? (await this.readExecutablePaths([native.process.pid])).get(native.process.pid);
    try {
      if (!executable || !isAbsolute(executable)) return undefined;
      accessSync(executable, constants.X_OK);
      if (!statSync(executable).isFile()) return undefined;
      const selected = realpathSync(executable);
      const osExecutable = native.process.executablePath ?? (await this.readExecutablePaths([native.process.pid]).catch(() => new Map<number, string>())).get(native.process.pid) ?? null;
      const launcher = await this.claudeContinuationLauncher(nodeId, native.process, osExecutable);
      if (!keepLaunch) return { executable: selected, ...(launcher ? { launcher } : {}) };
      const captured = await captureClaudeContinuation(native.process.pid, selected, session ? env => this.tmuxAdapter.differingSessionEnv(session, env) : undefined);
      // #3245: a token-only provider switch relaunches these arguments, so they leave off what a fresh launch would.
      const launch = sideload ? captured : withoutSideloadedOptions(captured);
      const current = await verifyClaudePaneRuntime({ target: pane, tmux: this.tmuxAdapter,
        ...(this.listProcesses ? { listProcesses: this.listProcesses } : {}) });
      if (!current || current.process.pid !== native.process.pid || current.process.startedAt !== native.process.startedAt) return undefined;
      // Read before the old Claude is stopped: its occupant's record says which deny list OpenRig sent it.
      // An unknown generation has no record of its own: the newest one is the previous occupant's.
      const applied = nodeId && !this.sessionRegistry.isOccupantGenerationUnknown(nodeId) ? this.appliedLaunchStore.readCurrent(nodeId)?.claudeDeniedMcpServers : undefined;
      return { executable: selected, launch: applied === undefined ? launch : { ...launch, appliedDeniedMcpServers: applied },
        ...(launcher ? { launcher } : {}) };
    } catch { return undefined; }
  }

  /** #3766: a kept pane relaunches the running Claude's resolved file, which is no launcher; the installation's launcher is
   *  carried forward for the relaunch's record, so a later restart still sees an update it selects: the running Claude's
   *  launch record when it names that process, else a reconstruction from its command line and PATH, labelled as one. */
  private async claudeContinuationLauncher(nodeId: string | undefined, running: NativeProcessRow, osExecutable: string | null):
    Promise<NonNullable<NodeBinding["claudeLauncher"]> | undefined> {
    if (nodeId && running.startedAt) {
      const record = this.sessionRegistry.claudeLaunchOfProcess(nodeId, { pid: running.pid, startedAt: running.startedAt });
      // A record with no launcher (or, a backstop, one naming a version file) has none to carry.
      if (record) return record.launcher && !isVersionFile(record.launcher)
        ? { path: record.launcher, how: record.launcherHow, reconstructed: record.launcherReconstructed === true } : undefined;
    }
    let read: NativeProcessLaunch | null;
    try { read = await this.readProcessLaunch(running.pid); } catch { read = null; }
    const launch = read?.argv.length ? read : null;
    // No record: its launch found `claude` on its PATH (classic or managed), so that lookup comes first, as a restart's does.
    const found = resolveClaudeLauncher({ argv: launch?.argv ?? processArgv(running.command), env: launch?.env ?? null, cwd: null,
      executablePath: osExecutable, typed: "claude", lookedUpBy: "either" });
    return found.launcher ? { path: found.launcher, how: `reconstructed when the pane was kept, from the previous Claude (${found.how})`, reconstructed: true } : undefined;
  }

  /** #1530 — the saved startup context has no `claude_activity_hooks` entry.
   *  Re-apply the CURRENT selection as a marker when the current spec selects
   *  it. A healed re-apply and an unknown selection are warnings only; a
   *  restore gap is recorded only when a known-selected re-apply was skipped,
   *  failed, or threw. The marker is presence-only: the adapter reconciles
   *  hooks off the entry's existence and reads none of its paths, so no
   *  install path is fabricated and the saved context is never rewritten.
   *  Unknown selections are warned about, never guessed at. Never blocks
   *  the resume. Only absolute `path:` agent refs resolve here; `local:` and
   *  `builtin:` refs resolve to unknown (warn, no gap) because no
   *  authoritative launch root is retained at restore time. A known selection
   *  with no Claude runtime adapter is a gap: the hooks were skipped, not
   *  re-applied, and the skip must be reported rather than silent. */
  private async restoreCurrentActivityHooks(
    node: PlanEntry["node"],
    activityAdapter: import("./runtime-adapter.js").RuntimeAdapter | undefined,
    launchResult: { session: import("./types.js").Session; binding: import("./types.js").Binding },
    warnings: string[] | undefined,
    activityHookGaps: string[] | undefined,
    // The directory the seat was launched in (snapshot cwd, else live node
    // cwd, else "." — resolved by the caller, which owns the live lookup).
    launchCwd: string,
  ): Promise<void> {
    let desired: DesiredClaudeActivityHooks;
    try {
      desired = this.getDesiredClaudeActivityHooks
        ? this.getDesiredClaudeActivityHooks(node.id)
        : { status: "unknown", evidence: "Current desired selection metadata is unavailable" };
    } catch (err) {
      desired = { status: "unknown", evidence: `Current desired selection metadata could not be read: ${(err as Error).message}` };
    }
    if (desired.status === "unknown") {
      const detail = `the current Claude activity-hook selection could not be determined (${desired.evidence}); no hooks were re-applied.`;
      warnings?.push(`Restore activity hooks: ${node.logicalId}: ${detail}`);
      // Unknown is a warning only: nothing is known to be missing, so it
      // must not downgrade the rig to partially_restored.
      return;
    }
    if (!desired.selected) return;
    if (!activityAdapter) {
      // The selection was resolved before requiring the adapter: a known
      // selection with no adapter to project it is a skipped re-apply.
      const gap = `claude_activity_hooks: the current selection could not be re-applied: no Claude runtime adapter was available.`;
      warnings?.push(`Restore activity hooks: ${node.logicalId}: the current selection could not be re-applied: no Claude runtime adapter was available.`);
      activityHookGaps?.push(gap);
      return;
    }
    // Marker-only entry, reconstructed from the current selection: the
    // adapter ignores every path field for this resource type.
    const marker: import("./projection-planner.js").ProjectionEntry = {
      category: "runtime_resource", resourceType: "claude_activity_hooks", effectiveId: "claude_activity_hooks",
      sourceSpec: "current-selection", sourcePath: "", resourcePath: "", absolutePath: "",
      classification: "safe_projection",
    };
    try {
      const result = await activityAdapter.project({
        runtime: "claude-code", cwd: launchCwd, entries: [marker],
        startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [],
      }, { ...launchResult.binding, cwd: launchCwd });
      warnings?.push(...(result.warnings ?? []));
      if (result.projected.includes(marker.effectiveId)) {
        const detail = "saved startup context had no Claude activity-hook selection; the current seat specification selects it, so the current marker was re-applied without replaying startup content.";
        warnings?.push(`Restore activity hooks: ${detail}`);
        // A healed re-apply is a warning only: the agent now has its hooks,
        // so it must not downgrade the rig to partially_restored. A restore
        // gap is recorded only when the re-apply was skipped, failed, or threw.
        return;
      }
      const detail = [
        ...result.skipped.map((skipped) => `skipped ${skipped}`),
        ...result.failed.map((failure) => failure.error),
      ].join("; ") || "the projection was not reported";
      const gap = `claude_activity_hooks: the current selection could not be re-applied: ${detail}.`;
      warnings?.push(`Restore activity hooks: the current selection could not be re-applied: ${detail}.`);
      activityHookGaps?.push(gap);
    } catch (error) {
      // Activity delivery remains best-effort, as on an ordinary fresh launch.
      const gap = `claude_activity_hooks: the current selection could not be re-applied: ${(error as Error).message}.`;
      warnings?.push(`Restore activity hooks: the current selection could not be re-applied: ${(error as Error).message}.`);
      activityHookGaps?.push(gap);
    }
  }

  /** A seat that came back running should also have its role, culture and SOP guidance. If its
   *  guidance file still lacks a managed block it should hold, the seat keeps its true status (a
   *  live resumed session is still running) and the gap is disclosed on the node and in the
   *  warnings, so the rig is reported partially_restored, not fully_restored. */
  /** Whether the person answered yes to the seat-skills line; an unreadable answer isn't a yes. */
  private routerLineAnsweredYes(): boolean {
    try { return readFootprintAnswer(this.routerLineSettings ?? new SettingsStore()).state === "yes"; } catch { return false; }
  }

  /** The recorded guidance file follows the snapshot a seat was exactly resumed from (#2432); nothing else in its saved
   *  startup selection changes. A database from before the column has nothing to record. */
  private recordRestoredGuidanceFile(nodeId: string, file: string | null): void {
    try { this.db.prepare("UPDATE node_startup_context SET guidance_file = ? WHERE node_id = ?").run(file, nodeId); } catch { /* no column */ }
  }

  /** #3039: whether this resume's launch carries the seat's guidance, by the adapter's own fresh-launch rule (a Codex
   *  conversation resume). Anything unanswered or unreadable keeps the repository path. */
  private async resumeLaunchCarriesGuidance(adapter: import("./runtime-adapter.js").RuntimeAdapter | undefined,
    binding: import("./runtime-adapter.js").NodeBinding): Promise<boolean> {
    if (!adapter?.guidanceFileFor) return false;
    try {
      const answer = adapter.guidanceFileFor(binding, { resuming: true, resumingConversation: true });
      return (answer instanceof Promise ? await answer : answer).launchInstructions === true;
    } catch { return false; }
  }

  private checkRestoredGuidance(
    result: RestoreNodeResult,
    node: SnapshotData["nodes"][number],
    rigId: string,
    data: SnapshotData,
    warnings?: string[],
  ): RestoreNodeResult {
    const launchCarried = this.launchGuidanceBlocks.get(node.id);
    this.launchGuidanceBlocks.delete(node.id);
    // Every status with a live session; attention_required keeps its status and gains the disclosure.
    if (!["resumed", "fresh-primed", "fresh", "rebuilt", "attention_required"].includes(result.status)) return result;
    let guidance: ReturnType<typeof seatGuidance>;
    let guidanceCwd: string | null | undefined;
    try {
      // The seat was launched in the snapshot node's cwd when set, else the
      // live node's cwd — the same resolved launch directory the hook
      // projection and startup replay use. Passing node.cwd alone returns
      // no guidance at all when the snapshot node has no cwd. No "." fallback:
      // when neither cwd exists the old skip is kept, so no guidance file is
      // written into the daemon's own working directory.
      guidanceCwd = node.cwd
        ?? this.rigRepo.getRig(rigId)?.nodes.find(current => current.logicalId === node.logicalId)?.cwd;
      guidance = seatGuidance(data.nodeStartupContext?.[node.id] ?? null, guidanceCwd,
        this.rigRepo.getRigClaudeManagedBlockFile(rigId), existsSync, (path) => readFileSync(path, "utf-8"));
    } catch (err) {
      warnings?.push(`Restore: ${node.logicalId}: could not check its guidance: ${(err as Error).message}`);
      return { ...result, guidanceGaps: ["(guidance check failed)"] };
    }
    if (guidance) guidance = applySeatSkillsLineRule(guidance, this.routerLineAnsweredYes()).guidance;
    if (!guidance || guidance.items.length === 0) return result;
    // #2456: blocks the seat runs as they are although they differ from their source (edited by hand, or with no record of
    // OpenRig writing them), named on its result. They aren't gaps: the seat has guidance there.
    const notes = this.keptGuidanceNotes(guidance);
    const noted = notes.length > 0 ? { ...result, guidanceNotes: notes } : result;
    let missing: string[];
    try {
      // #3039: a block the resumed launch carried isn't looked for in the repository file; one it couldn't carry still is.
      missing = missingGuidanceBlocks(guidance, { exists: existsSync, readFile: (path) => readFileSync(path, "utf-8") })
        .filter((id) => !launchCarried?.has(id));
    } catch (err) {
      missing = [`(could not read ${guidance.targetPath}: ${(err as Error).message})`];
    }
    if (missing.length === 0) return noted;
    // A saved folder this machine doesn't have got nothing put back (see postLaunchRestore): say why the blocks are missing.
    const gap = `${node.logicalId} is running without part of its guidance: ${guidance.targetPath} lacks the OpenRig blocks ${missing.join(", ")}`
      + (insideMissingFolder(guidance.targetPath, guidanceCwd, folderPresent) ? `, because ${guidanceCwd} doesn't exist on this machine.` : ".");
    warnings?.push(`Restore: ${gap}`);
    return { ...noted, guidanceGaps: missing };
  }

  /** The seat's freshness notice (seat-freshness), once its restore's result is known: a seat restored with its own
   *  conversation is told what OpenRig changed for it since it began. Not awaited, and it never changes the result. */
  private tellSeatWhatChanged(result: RestoreNodeResult, node: SnapshotData["nodes"][number], rigId: string, sessionName: string, data: SnapshotData,
    launchedSessionId?: string): void {
    const guidance = this.guidanceRepairs.get(node.id);
    this.guidanceRepairs.delete(node.id);
    if (!this.seatFreshness || result.status !== "resumed") return;
    const live = this.rigRepo.getRig(rigId)?.nodes.find((candidate) => candidate.id === result.nodeId);
    try {
      void this.seatFreshness({ rigId, nodeId: result.nodeId, logicalId: node.logicalId, ...(live?.seatStorageKey ? { storageKey: live.seatStorageKey } : {}),
        runtime: live?.runtime ?? node.runtime ?? null, sessionName,
        startupCtx: data.nodeStartupContext?.[node.id] ?? null, cwd: node.cwd ?? live?.cwd, ...(guidance ? { guidance } : {}),
        ...(launchedSessionId ? { launchedSessionId } : {}), seatSkillsLineYes: this.routerLineAnsweredYes() })
        .catch(() => { /* a notice never fails a restore */ });
    } catch { /* a notice never fails a restore */ }
  }

  /** #2456: a note for each block in the seat's guidance file that differs from its source and isn't OpenRig's last write. */
  private keptGuidanceNotes(guidance: NonNullable<ReturnType<typeof seatGuidance>>): string[] {
    let content: string;
    try { content = existsSync(guidance.targetPath) ? readFileSync(guidance.targetPath, "utf-8") : ""; } catch { return []; }
    if (!content) return [];
    const records = managedBlockRecords(this.db);
    const notes: string[] = [];
    for (const item of guidance.items) {
      if (item.unresolved) continue;
      let source: string;
      try { source = readFileSync(item.sourcePath, "utf-8"); } catch { continue; }
      const { note } = decideManagedBlock(content, item.blockId, source, records, guidance.targetPath, { unrecorded: "keep", sourcePath: item.sourcePath });
      if (note) notes.push(note);
    }
    return notes;
  }

  /** OPR.0.3.4.2 (B) — roll a just-launched session back to ZERO sessions for
   *  the awaiting-decision outcome: remove a new blank terminal (preserving a
   *  reused pane), mark its row superseded, and restore the prior state (the existing
   *  launch-failure compensating action). The caller fires this ONLY on a
   *  POSITIVE determination the session is fresh/blank — never for
   *  unknown-but-possibly-valid continuity. When tmux doesn't confirm the stop, the session may still be running, so
   *  its row and binding are left as they are and the result says the stop is unconfirmed. */
  private async rollbackToZeroSession(
    nodeId: string,
    sessionName: string,
    launchedSessionId: string | undefined,
    priorState: { binding: import("./types.js").Binding | null; sessions: PriorSession[] } | undefined,
    assertCurrent?: () => boolean,
    keepPane = false,
  ): Promise<{ rolledBack: boolean; terminalStopped: boolean; stopUnconfirmed?: true }> {
    if (assertCurrent && !assertCurrent()) return { rolledBack: false, terminalStopped: false };
    // Whether tmux confirmed the stop. A kept pane isn't stopped.
    let terminalStopped = false;
    if (!keepPane) {
      try {
        terminalStopped = (await this.tmuxAdapter.killSession(sessionName)).ok === true;
      } catch { /* an unconfirmed stop, the same as a refused one */ }
    }
    if (assertCurrent && !assertCurrent()) return { rolledBack: false, terminalStopped };
    if (!keepPane && !terminalStopped) return { rolledBack: false, terminalStopped, stopUnconfirmed: true };
    if (launchedSessionId) {
      try { this.sessionRegistry.updateStatus(launchedSessionId, "superseded"); } catch { /* best-effort */ }
    }
    if (priorState) {
      // Pane takeover already ended the predecessor; keep its retired status.
      this.restoreNodeState(nodeId, keepPane ? { ...priorState, sessions: [] } : priorState);
    }
    return { rolledBack: true, terminalStopped };
  }

  /** #2940: the result of a keep_alive relaunch refused because the daemon began shutting down after its shell existed.
   *  `compensated` only when every shell it started was stopped (tmux confirmed it) and the seat's prior state was put
   *  back. A shell whose stop wasn't confirmed may still be running: the result names it, left in place with its session
   *  record and binding, and says how to check and stop it. */
  private shutdownRefusal(rigId: string, data: SnapshotData, nodeId: string, logicalId: string, outcome: ShutdownRollback): RestoreNodeResult {
    if (outcome.unconfirmed) {
      const name = outcome.unconfirmed;
      return { nodeId, logicalId, status: "attention_required",
        error: `The daemon is shutting down, so the seat wasn't relaunched, but the session '${name}' this launch started couldn't be confirmed stopped: it may still be running, so its session record and binding were left in place. Check it with rig capture ${name}, and stop it with ${this.stopSeatCommand(rigId, data, logicalId)}.` };
    }
    return { nodeId, logicalId, status: "failed", error: "The daemon is shutting down; the seat wasn't relaunched.",
      ...(outcome.compensated ? { compensated: true as const } : {}) };
  }

  /** The notice for the seats an attempt positively left with no agent running, each with its own cause: a bare shell, or
   *  a failed resume whose blank session was rolled back. Its warnings join the attempt's, and a failure to send it is a
   *  warning too: it never changes or blocks the attempt's own result. Other seats stay in the roll call. */
  private async noticeBareShells(rigId: string, attempt: string, results: RestoreNodeResult[], warnings: string[]): Promise<HarnessNotStartedReport | undefined> {
    const shells = results.filter((n) => n.stage === "harness_not_started" || n.stage === "resume_rolled_back" || n.stage === "harness_rolled_back");
    if (shells.length === 0 || !this.harnessNotStartedNotice) return undefined;
    try {
      // The launcher finds a seat by its logical id in the live rig, so a seat recreated since the snapshot was launched
      // under its live node, while its result keeps the snapshot's node id: the notice reads the node the shell is on.
      const liveNodes = this.rigRepo.getRig(rigId)?.nodes ?? [];
      const seats = shells.map(({ nodeId, logicalId, error, stage }) => ({ nodeId: liveNodes.find((node) => node.logicalId === logicalId)?.id ?? nodeId,
        logicalId, ...(error ? { cause: error } : {}), ...((stage === "resume_rolled_back" || stage === "harness_rolled_back") ? { rolledBack: true as const } : {}) }));
      const report = await this.harnessNotStartedNotice({ rigId, attempt, seats });
      for (const warning of report.warnings ?? []) warnings.push(`Restore: ${warning}`);
      return report;
    } catch (err) {
      warnings.push(`Restore: the notice for the seats left with no agent running wasn't recorded (${err instanceof Error ? err.message : String(err)}).`);
      return undefined;
    }
  }

  /** Restore left this pane as a bare shell, which the launcher registered as a running session. Mark that session, with
   *  the stage that says no harness started, so nothing counts the shell as a running seat. Nothing is stopped. The node
   *  is the session's own: a seat recreated since the snapshot is launched under its live node. */
  private markHarnessNotStarted(rigId: string, nodeId: string, sessionId: string, error: string): void {
    this.sessionRegistry.updateStartupStatus(sessionId, "attention_required");
    this.eventBus.emit({ type: "node.startup_failed", rigId, nodeId, error, sessionId, stage: "harness_not_started" });
  }

  /** tmux starts a terminal whose folder is missing in a fallback folder of its own (its server's HOME), which the launch's
   *  record doesn't hold, so the folder a seat started in is read from the seat's own bound pane, in any window. Another
   *  pane's folder is never named: when that pane isn't listed or can't be read, this is null. */
  private async boundPaneFolder(sessionName: string, pane: string | null | undefined): Promise<string | null> {
    if (!pane) return null;
    try { return (await this.tmuxAdapter.listPanes(sessionName, true)).find((listed) => listed.id === pane)?.cwd ?? null; }
    catch { return null; }
  }

  /** Retire only the provisional session created by this restore attempt. The prior
   * binding must stay cleared while a replacement launch is handed off. */
  private async retireProvisionalSession(nodeId: string, sessionName: string, launchedSessionId: string | undefined): Promise<{ ok: true } | { ok: false; error: string }> {
    let stopped: import("../adapters/tmux.js").TmuxResult;
    try {
      stopped = await this.tmuxAdapter.killSession(sessionName);
    } catch (error) {
      return { ok: false, error: `could not retire provisional session: ${(error as Error).message}` };
    }
    if (!stopped.ok) return { ok: false, error: `could not retire provisional session: ${stopped.message}` };
    if (launchedSessionId) {
      try { this.sessionRegistry.updateStatus(launchedSessionId, "superseded"); } catch { /* best-effort */ }
    }
    // The stop awaited. Clear only the binding this lease still holds: a seat another operation rebound meanwhile keeps
    // its binding. Then rebind the lease to the cleared seat, with no await between, so the fresh launch that follows
    // under this lease owns it.
    const guard = this.tmuxAdapter.deliveryGuard;
    let leased: boolean;
    try { leased = !!guard?.ownsLifecycle(nodeId); }
    catch (error) { return { ok: false, error: `could not retire provisional session: ${(error as Error).message}` }; }
    this.sessionRegistry.clearBinding(nodeId);
    if (leased) guard!.rebindLifecycle(nodeId);
    return { ok: true };
  }

  /** The one-seat command a restore reason names for a seat left awaiting a decision. */
  private freshSeatCommand(rigId: string, data: SnapshotData, logicalId: string): string {
    return freshSeatLaunchCommand(logicalId, this.rigRepo.getRig(rigId)?.rig.name ?? data.rig.name);
  }

  /** The stop a restore reason names first when the rollback kept the seat's pane, so its session is still there. */
  private stopSeatCommand(rigId: string, data: SnapshotData, logicalId: string): string {
    return seatStopCommand(logicalId, this.rigRepo.getRig(rigId)?.rig.name ?? data.rig.name);
  }

  /** Replay the preflight-selected source after launch, keeping native identity and startup checks. */
  private async postLaunchRestore(
    entry: PlanEntry,
    rigId: string,
    data: SnapshotData,
    sessionName: string,
    launchResult: { ok: true; sessionName: string; session: import("./types.js").Session; binding: import("./types.js").Binding;
      claudeSideload: boolean; processLimits?: import("../adapters/tmux.js").SeatProcessLimitsNotice },
    opts?: { adapters?: Record<string, import("./runtime-adapter.js").RuntimeAdapter>; fsOps?: { exists(path: string): boolean }; freshStartup?: RefreshedStartupSelection; cwdOverride?: string; freshLogicalIds?: string[]; freshOnMissingConversation?: boolean; selectedHistory?: SelectedRestoreHistory; claudeExecutable?: string; claudeLaunch?: ClaudeContinuationLaunch; claudeLauncher?: NonNullable<NodeBinding["claudeLauncher"]>; keepPane?: boolean; keepClaudeLaunch?: boolean; keepEffort?: string; keepModel?: string; onKeptModel?: (kept: KeptModel) => void; onLaunchEffort?: (selected: LaunchEffortSelection) => void; compensation?: { ran: boolean }; beforeNativeDispatch?: () => boolean;
      onSessionLaunched?: (nodeId: string, sessionId: string) => void;
      /** #2940: set by a fresh replacement refused for a shutdown, which undoes its own shells (the provisional one it
       *  retired and its replacement's), so the caller doesn't stop the retired shell again. */
      shutdownRollback?: { outcome?: ShutdownRollback };
      /** #4475 r2: the early catalog scan's rejection notes, exactly as added to `warnings`. */
      earlyCatalogRejections?: string[];
      codexGuidance?: CodexGuidanceObservation;
      /** The snapshot this restore reads: a model cleared after it was taken isn't brought back from it. */
      snapshotId?: string },
    warnings?: string[],
    priorState?: { binding: import("./types.js").Binding | null; sessions: PriorSession[] },
    seatRehydration?: SeatSkillRehydration,
    resumeSource?: import("./types.js").Session | null,
    /** Collected out-of-band (this method has many return points): activity-hook
     *  restore gaps the caller attaches to the node result as `restoreGaps`. */
    activityHookGaps?: string[],
    restoredSkillCatalog?: string,
  ): Promise<RestoreNodeResult> {
    const node = entry.node;
    // OPR.0.7.0.7: what this restore launches with when the seat has a saved effort choice is decided by the one
    // precedence seam (latest wins), which also says so when the snapshot held another value.
    let restoreEffort: { effort: string | null } | undefined;
    const effortForRestore = (): string | null => {
      if (!restoreEffort) {
        // The live seat is found by its logical id in this rig: a seat removed and grown back has a new node id,
        // and its latest saved choice still wins over the older snapshot.
        const liveRow = this.db.prepare(selected
          ? "SELECT id FROM nodes WHERE id = ? AND rig_id = ? AND logical_id = ?"
          : "SELECT id FROM nodes WHERE rig_id = ? AND logical_id = ?").get(...(selected ? [node.id, rigId, node.logicalId] : [rigId, node.logicalId])) as
          { id: string } | undefined;
        const live = readSeatEffort(this.db, liveRow?.id ?? node.id);
        // A provider switch's relaunch keeps the effort its seat was running with, unless the seat has an explicit choice
        // by now: read here, at launch, the latest choice wins. A kept effort isn't saved as the seat's choice.
        const kept = opts?.keepEffort && !live?.choice ? opts.keepEffort : undefined;
        const decided: { effort: string | null; warning?: string } = kept ? { effort: kept } : effortPrecedence.restoreLaunchEffort({ snapshot: node, live });
        if (decided.warning) warnings?.push(`Restore: ${node.logicalId}: ${decided.warning}`);
        restoreEffort = decided;
        opts?.onLaunchEffort?.({ effort: decided.effort, source: kept !== undefined ? "kept" : live?.choice ? "seat_choice" : "saved" });
      }
      return restoreEffort.effort;
    };
    // The model `rig seat set-model` saved after the snapshot is the newer choice, and it says so when it differs. A model
    // this launch was given (`keepModel`) wins over both, for this launch only, and names the model it's selected in place of.
    // Selected, not yet dispatched: the seat's status says whether its agent started.
    let restoreModel: string | null | undefined;
    const modelForRestore = (): string | null => {
      if (restoreModel === undefined) {
        // Captured Claude arguments decide the model only on a resume: the adapter uses them only with a resume token.
        const captured = resumeRequested && resumeToken ? opts?.claudeLaunch?.args : undefined;
        const saved = this.liveModel(rigId, node, selected?.nodeId, opts?.snapshotId, warnings);
        const kept = opts?.keepModel;
        // A kept model is in place of what this launch would otherwise run: on that resume, the captured --model, else the
        // seat's saved one (resolveContinuationModel).
        const otherwise = kept && captured ? resolveContinuationModel({ captured, saved }).model : saved;
        restoreModel = kept ?? otherwise;
        if (kept) {
          if (kept !== otherwise) {
            warnings?.push(`Restore: ${node.logicalId}: selected ${kept} for this launch (--keep-model) in place of ${otherwise
              ? `${otherwise}, the model it would otherwise use` : "the model it would otherwise resolve (none is recorded on the seat)"}; the seat's saved model is unchanged.`);
          }
          opts?.onKeptModel?.({ model: kept, insteadOf: otherwise });
        } else if (node.model && restoreModel === null) {
          warnings?.push(`Restore: ${node.logicalId}: the seat's saved model was cleared after the snapshot, so this restore doesn't bring back ${node.model} from it.`);
        } else if (node.model && restoreModel !== node.model && !captured) {
          // On a resume, captured Claude arguments decide their own --model (resolveContinuationModel), and the launch's notes say which.
          warnings?.push(`Restore: ${node.logicalId}: this restore launched the seat's saved model ${restoreModel}, not ${node.model} from the snapshot.`);
        }
      }
      return restoreModel;
    };
    // OPR.0.5.7.1 D1 — the active occupant is RESOLVED, never inferred from
    // row ordering (cite site 2 of 2; "latest = max id" was the incident's
    // defect: a superseded row with a newer ULID defeated the real occupant).
    const selected = opts?.selectedHistory;
    // #2940: a keep_alive relaunch asks too, just before each native dispatch, whether the daemon is still running.
    const nativeAllowed = opts?.beforeNativeDispatch;
    const beforeNative = selected || nativeAllowed
      ? (sessionId?: string, bindingId?: string) => (!selected || selected.beforeNative(sessionId, bindingId)) && (!nativeAllowed || nativeAllowed())
      : undefined;
    /** Rolls this restore's blank session back; null when it did, else the result the restore reports instead. */
    const rollbackOwnBlank = async (failure = "Original session unresumable", unconfirmedStage?: RestoreNodeResult["stage"]): Promise<RestoreNodeResult | null> => {
      // The launched session's node: a seat recreated after the snapshot holds its new binding there.
      const { rolledBack, terminalStopped, stopUnconfirmed } = await this.rollbackToZeroSession(
        launchResult?.session.nodeId ?? node.id, sessionName, launchResult?.session.id, priorState,
        selected ? () => selected.beforeNative(launchResult?.session.id, launchResult?.binding.id) : undefined,
        opts?.keepPane,
      );
      // Known compensation: tmux confirmed the terminal stopped, and the earlier state was put back.
      if (rolledBack && terminalStopped && priorState && !opts?.keepPane && opts?.compensation) opts.compensation.ran = true;
      if (rolledBack) return null;
      return stopUnconfirmed ? { nodeId: node.id, logicalId: node.logicalId, status: "attention_required", ...(unconfirmedStage ? { stage: unconfirmedStage } : {}),
        error: `${failure}, and the blank session this restore launched couldn't be confirmed stopped: it may still be running, so its session record and binding were left in place. Check it with rig capture ${sessionName}, stop it with ${this.stopSeatCommand(rigId, data, node.logicalId)}, then retry the restore.` }
        : { nodeId: node.id, logicalId: node.logicalId, status: "attention_required",
          error: "The selected terminal or source changed during cleanup. Its current owner was preserved; inspect the partial launch before retrying." };
    };
    const selectedRows = selected ? data.sessions.filter(row => row.nodeId === node.id && row.id === selected.historySessionId) : [];
    const sessionResolution = selected
      ? selectedRows.length === 1 ? { kind: "resolved" as const, session: selectedRows[0]! } : { kind: "none" as const }
      : resolveActiveSnapshotSession(data, node.id);
    if (sessionResolution.kind === "ambiguous") {
      return {
        nodeId: node.id,
        logicalId: node.logicalId,
        status: "failed",
        error: activeOccupantAmbiguityError(sessionResolution.candidateIds, sessionResolution.detail),
      };
    }
    const session = resumeSource ?? (sessionResolution.kind === "resolved" ? sessionResolution.session : null);
    const checkpoint = data.checkpoints[node.id] ?? null;
    // A seat the snapshot recorded with no occupant (it was detached at capture, as after a reboot) starts fresh, but
    // still for the app its newest saved session was launched for (#4047): its harness selection is on that row.
    const harnessSelection = (session
      ?? (!selected && sessionResolution.kind === "none"
        ? data.sessions.filter(row => row.nodeId === node.id).reduce<Session | null>((newest, row) => !newest || row.id > newest.id ? row : newest, null)
        : null))?.communityHarness;
    // Relaunching a seat that was launched for a community harness keeps that selection on the session registered
    // for it, whether or not the app can start now: never a fallback to a built-in reading.
    const carriedCommunityHarness = communityHarnessOf(harnessSelection, node.runtime);
    if (carriedCommunityHarness && launchResult?.session?.id) this.sessionRegistry.recordCommunityHarnessSelection(launchResult.session.id, carriedCommunityHarness);

    // Check restore policy. OPR.0.3.4.2: a --fresh-listed seat (operation B)
    // deliberately skips the resume attempt; its launch reports `fresh-primed`.
    const currentNode = this.rigRepo.getRig(rigId)?.nodes.find(current => current.logicalId === node.logicalId
      && (!selected || current.id === node.id));
    const liveRuntime = currentNode?.runtime ?? node.runtime;
    // The seat was launched in the snapshot node's cwd when set; NodeLauncher
    // otherwise falls back to the live node's cwd, and to the daemon's working
    // directory when neither is set (tmux new-session without -c inherits it;
    // "." is the codebase-wide convention for that case). Projecting hooks
    // with the snapshot cwd alone would write another project's settings when
    // the live node moved the seat. currentNode is that live node, read just above.
    const launchCwd = restoreLaunchCwd(node.cwd, currentNode?.cwd);
    const restorePolicy = effectiveRestorePolicy(seatFacts(data, node.id, node.runtime, liveRuntime, currentNode?.restorePolicy), session?.restorePolicy);
    const noConversation = isOrdinaryTerminalSeat(seatFacts(data, node.id, node.runtime, liveRuntime));
    // A terminal's restore is its shell and its saved startup: one whose startup failed wasn't restored whole.
    let startupFailed = false;
    const resumeType = session?.resumeType ?? null;
    const resumeToken = session?.resumeToken ?? null;
    const freshRequested = opts?.freshLogicalIds?.includes(node.logicalId) ?? false;
    const resumeRequested = restorePolicy === "resume_if_possible" && !!resumeType && resumeType !== "none" && !freshRequested;

    // OPR.0.3.4.2 — non-resume launches are DELIBERATE blank-slate launches
    // (policy- or --fresh-driven): named `fresh-primed`, the old conflated
    // `fresh` no longer flows from this pipeline.
    let baseStatus: RestoreNodeResult["status"] = "fresh-primed";

    // Pod-aware nodes: resume via launchHarness (handled in startup orchestrator with skipHarnessLaunch: false)
    // Legacy nodes: resume via old claude-resume/codex-resume helpers
    const isPodAware = !!node.podId;
    const legacyFork = resumeRequested && !isPodAware && liveRuntime === "claude-code" && launchResult
      ? claudeForkForResume(this.db, launchResult.session.nodeId, resumeType, resumeToken) : undefined;
    let forkReady: { fork: ClaudeForkSession; generation: string | undefined; process: ClaudeLaunchedProcess } | undefined;
    const forkGeneration = legacyFork ? this.sessionRegistry.currentOccupantTenure(legacyFork.node_id)?.generationUuid : undefined;

    const startupCtx = data.nodeStartupContext?.[node.id] ?? null;
    // Restore only the saved activity selection before either native resume path.
    // This also heals settings stripped by older restores. The entry is a marker:
    // the adapter uses its current relay/manifest, not the old install's path.
    // #1530: when the saved context has NO hooks entry, the seat may still
    // select them now — a context saved before the selection existed says
    // nothing about the current spec. In that case only, consult the current
    // selection (the restore-check reader, injected; unknown when absent) and
    // re-apply the CURRENT marker, marker-only: no profile-wide resolution,
    // no guidance, skills or startup replay, and the saved context is never
    // rewritten. A seat whose current spec does not select hooks stays silent.
    // The no-context fallback is scoped: it applies only to a legacy
    // (non-pod) agent whose live runtime still matches the snapshot's. A
    // runtime changed after the snapshot would otherwise read the snapshot's
    // runtime and write Claude hooks into another agent's working folder
    // (with a saved context, the compatibility gate already stops that
    // mismatch), and a pod-aware agent must get no write from this recovery
    // at all. With no saved context and a resume token, restore tries its resume
    // on an empty plan (replayCtx below), still without this recovery.
    const activityAdapter = opts?.adapters?.["claude-code"];
    const recoveryRuntime = startupCtx?.runtime
      ?? (!isPodAware && liveRuntime === node.runtime ? node.runtime : null);
    if (resumeRequested && resumeToken && launchResult && recoveryRuntime === "claude-code") {
      if (this.resolveClaudeFragments && activityAdapter?.refreshRuntimeFragments && !activityAdapter.environment) {
        const today: Awaited<ReturnType<ResolveClaudeFragments>> = await this.resolveClaudeFragments(rigId, launchResult.session.nodeId)
          .catch(() => ({ ok: false as const, reason: "could not resolve today's selection" }));
        if (today.ok) {
          const following = today.entries.filter(entry => entry.onRestore === "follow_source");
          if (following.length) {
            try {
              const refresh = activityAdapter.refreshRuntimeFragments(following, { ...launchResult.binding, cwd: launchCwd });
              warnings?.push(...(refresh.warnings ?? []));
            } catch {
              warnings?.push(`Restore: Claude fragments ${following.map(entry => entry.effectiveId).join(", ")} could not be refreshed.`);
            }
          }
        } else if (!today.missingRecipe || startupCtx?.projectionEntries.some(entry =>
          entry.category === "runtime_resource" && entry.onRestore === "follow_source")) {
          warnings?.push("Restore: Today's Claude fragment selection couldn't be resolved. Check the seat's agent spec and launch recipe before the next restore.");
        }
      }
      // The saved hooks resource ships under the install's specs: read it from the running install, as replay does.
      const entries = (startupCtx?.projectionEntries ?? []).filter(e =>
        e.category === "runtime_resource" && e.resourceType === "claude_activity_hooks")
        .map((e) => reanchorShippedProjectionEntry(e, undefined, opts?.fsOps?.exists ?? (() => true)));
      if (entries.length > 0 && activityAdapter) try {
        const result = await activityAdapter.project({
          runtime: "claude-code", cwd: launchCwd,
          entries: entries.map(e => ({ ...e, category: "runtime_resource" as const, classification: "safe_projection" as const,
            mergeStrategy: e.mergeStrategy as import("./projection-planner.js").ProjectionEntry["mergeStrategy"] })),
          startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [],
        }, { ...launchResult.binding, cwd: launchCwd });
        warnings?.push(...(result.warnings ?? []));
        for (const skipped of result.skipped) warnings?.push(`Restore activity hooks: skipped ${skipped}; saved hooks could not be reapplied.`);
        for (const failure of result.failed) warnings?.push(`Restore activity hooks: ${failure.error}`);
        // Saved hooks that couldn't be reapplied are a restore gap, as for the current selection (restoreCurrentActivityHooks),
        // so the rig doesn't read fully restored. Hooks already in the seat's settings may remain: a failed check writes nothing.
        const detail = [...result.skipped.map((skipped) => `skipped ${skipped}`), ...result.failed.map((failure) => failure.error)].join("; ");
        if (detail) activityHookGaps?.push(`claude_activity_hooks: the saved hooks could not be reapplied: ${detail}.`);
      } catch (error) {
        // Activity delivery remains best-effort, as on an ordinary fresh launch.
        warnings?.push(`Restore activity hooks: ${(error as Error).message}`);
        activityHookGaps?.push(`claude_activity_hooks: the saved hooks could not be reapplied: ${(error as Error).message}.`);
      } else if (entries.length === 0) {
        await this.restoreCurrentActivityHooks(node, activityAdapter, launchResult, warnings, activityHookGaps, launchCwd);
      }
    }

    // #3039: a pod-aware resume whose saved choice is the repository file asks the adapter, as startup does, whether its
    // launch carries the guidance (a Codex conversation resume, the fresh launch's rule). Then the saved guidance goes with
    // the resume as developer instructions (the containment below lets only it through), and the repository AGENTS.md
    // gets only #2456's refresh of blocks already there. A legacy resume starts its harness before startNode, so it can't.
    let launchCarriesGuidance = false;
    this.launchGuidanceBlocks.delete(node.id);
    this.guidanceRepairs.delete(node.id);
    if (resumeRequested && resumeToken && launchResult && isPodAware && startupCtx && !startupCtx.guidanceFile) {
      launchCarriesGuidance = await this.resumeLaunchCarriesGuidance(seatAdapter(opts?.adapters, startupCtx.runtime, harnessSelection),
        { ...launchResult.binding, guidanceFile: null, cwd: launchCwd, codexConfigProfile: this.liveCodexProfile(rigId, node, selected?.nodeId) ?? undefined });
    }
    let launchGuidance: import("./runtime-adapter.js").ResolvedStartupFile[] | null = null;

    // A narrow exception to the replay containment below: before either native resume path
    // starts the harness, put back only the MISSING managed guidance blocks from the saved
    // startup selection. Ordinary `rig down` strips them; without this the resumed
    // seat came back with no role, culture or SOP. Existing blocks are never refreshed; nothing
    // reaches the conversation; no action, skill or plugin runs. Never blocks the resume.
    if (resumeRequested && resumeToken && launchResult) {
      let guidance: ReturnType<typeof seatGuidance> = null;
      let guidanceCwd: string | null | undefined;
      try {
        // Same resolved directory as launchCwd, without its "." fallback:
        // when neither the snapshot nor the live node has a cwd, keep the
        // old skip instead of writing guidance into the daemon's folder.
        guidanceCwd = node.cwd
          ?? this.rigRepo.getRig(rigId)?.nodes.find(current => current.logicalId === node.logicalId
            && (!selected || current.id === node.id))?.cwd;
        guidance = seatGuidance(startupCtx, guidanceCwd, this.rigRepo.getRigClaudeManagedBlockFile(rigId), existsSync, (path) => readFileSync(path, "utf-8"));
      } catch (err) {
        // Guidance never blocks the exact resume; the post-launch check discloses the gap.
        warnings?.push(`Restore guidance: ${node.logicalId}: could not read its saved guidance selection: ${(err as Error).message}`);
      }
      if (guidance) {
        const rule = applySeatSkillsLineRule(guidance, this.routerLineAnsweredYes());
        guidance = rule.guidance;
        if (rule.excluded === "linked") warnings?.push(`Restore guidance: ${node.logicalId}: the seat-skills line wasn't put back, because ${guidance.targetPath} is a link.`);
      }
      // #2432: the record names the file this resumed seat uses, the snapshot's choice, which can be older than the
      // database's: an older snapshot restored exactly after a newer launch resumes on its repository file.
      if (startupCtx) this.recordRestoredGuidanceFile(node.id, startupCtx.guidanceFile ?? null);
      // #2432: a recorded file that became a link after its launch gets nothing put back through it; the check after the
      // launch reports the blocks it lacks.
      const linked = startupCtx?.guidanceFile && guidance ? guidanceFileSharedByLink(guidance.targetPath, lstatLinkInfo) : null;
      if (linked && guidance) {
        warnings?.push(`Restore guidance: ${node.logicalId}: ${linked} is now a link, so nothing was put back in ${guidance.targetPath}, which other sessions could read.`);
        guidance = null;
      }
      if (guidance && guidance.items.length > 0 && launchCarriesGuidance && startupCtx) {
        // #3039: a block the file doesn't hold at all goes with the launch instead of being put back, when its source reads
        // now (the writer's own read). Everything else stays with the writer below, as before: a block already there
        // (refreshed or kept and named), a partial one, a source that's gone or can't be read (gaps), and the seat-skills
        // line (the person's yes was for that file). So the launch's own placement writes nothing here: each block it gets is
        // absent from the file. Each goes as an optional startup file, so a read that fails at the launch skips it rather
        // than stopping the resume, and the check after the launch looks only past the blocks the launch reports it sent.
        let absent = new Set<string>();
        try { absent = new Set(absentGuidanceBlocks(guidance, { exists: existsSync, readFile: (path) => readFileSync(path, "utf-8") })); }
        catch { /* unreadable: the writer below reports it */ }
        const reads = (path: string): boolean => { try { readFileSync(path, "utf-8"); return true; } catch { return false; } };
        const carried = guidance.items.filter((item) => absent.has(item.blockId) && !item.unresolved
          && item.blockId !== SEAT_SKILLS_BOOTSTRAP_BLOCK_ID && reads(item.sourcePath));
        launchGuidance = carried.map((item) => ({ path: item.blockId, absolutePath: item.sourcePath, ownerRoot: dirname(item.sourcePath),
          deliveryHint: "guidance_merge" as const, required: false, appliesOn: ["fresh_start" as const, "restore" as const] }));
        guidance = { ...guidance, items: guidance.items.filter((item) => !carried.includes(item)) };
      }
      // A saved folder this machine doesn't have isn't created just to hold the file (insideMissingFolder); a file outside
      // it, such as a Pi agent folder's own AGENTS.md, is read wherever the seat runs. The check after the launch reports
      // the blocks the seat lacks.
      if (guidance && insideMissingFolder(guidance.targetPath, guidanceCwd, folderPresent)) guidance = null;
      if (guidance && guidance.items.length > 0) {
        // #2456: a block OpenRig wrote whose source changed since is refreshed too; an edited one, or one with no record, is
        // left as it is and named (the check after the launch carries the names onto the seat's result).
        const repair = restoreMissingGuidance(guidance, {
          exists: existsSync,
          readFile: (path) => readFileSync(path, "utf-8"),
          writeFile: (path, content) => writeFileSync(path, content, "utf-8"),
          mkdirp: (path) => mkdirSync(path, { recursive: true }),
        }, managedBlockRecords(this.db));
        if (repair.restored.length > 0) {
          warnings?.push(`Restore guidance: ${node.logicalId}: OpenRig put back ${repair.restored.length} missing startup block${repair.restored.length === 1 ? "" : "s"} (${repair.restored.join(", ")}) in ${guidance.targetPath}.`);
        }
        if (repair.refreshed.length > 0) {
          warnings?.push(`Restore guidance: ${node.logicalId}: refreshed blocks ${repair.refreshed.join(", ")} in ${guidance.targetPath} from their current source files.`);
        }
        for (const kept of repair.kept) warnings?.push(`Restore guidance: ${node.logicalId}: ${kept}`);
        for (const gap of repair.gaps) warnings?.push(`Restore guidance: ${node.logicalId}: ${gap}`);
        this.guidanceRepairs.set(node.id, { file: guidance.targetPath, updated: [...repair.refreshed, ...repair.restoredChanged], kept: repair.keptBehind });
        if (startupCtx?.runtime === "codex" && liveRuntime === "codex"
          && resolve(guidance.targetPath) === resolve(launchCwd, "AGENTS.md")) {
          recordCodexGuidanceWrite(opts?.codexGuidance, guidance.targetPath, repair.writtenBytes);
        }
      }
    }

    if (resumeRequested && !isPodAware) {
      // Legacy resume path
      if (legacyFork && forkReopenResult(legacyFork) === "unavailable") {
        { const kept = await rollbackOwnBlank(); if (kept) return kept; }
        return { nodeId: node.id, logicalId: node.logicalId, status: "awaiting-decision",
          stage: "resume_rolled_back", error: forkUnavailableMessage(this.db, legacyFork) };
      }
      if (!resumeToken) {
        // Defense in depth: the pre-launch classification catches this case
        // before any session exists. If it is somehow reached post-launch, the
        // just-created session is a confirmed blank (no resume was possible) —
        // roll back to zero sessions and present the decision honestly.
        { const kept = await rollbackOwnBlank(); if (kept) return kept; }
        return { nodeId: node.id, logicalId: node.logicalId, status: "awaiting-decision", error: `Original session unresumable: resume requested but no token available. No session is running. Restore the original session manually, or deliberately start only this seat fresh: ${this.freshSeatCommand(rigId, data, node.logicalId)}.` };
      } else {
        const launchedSessionId = launchResult?.session.id;
        if (launchedSessionId && this.claudeResume.canResume(resumeType, resumeToken)) {
          // Before the resume: Claude's SessionStart hook can land before attemptResume returns.
          try {
            this.sessionRegistry.recordResumeLaunch(launchedSessionId, resumeToken);
          } catch { /* best-effort: without it a rotation stays unproved, as before */ }
        }
        if (beforeNative && !beforeNative(launchedSessionId, launchResult?.binding.id)) return { nodeId: node.id, logicalId: node.logicalId, status: "attention_required", error: "The selected seat, settings or history changed after shell creation; native resume was not dispatched." };
        // The seat's own settings (permissions, envelope, wrapper, homes, tenure) are read from the node the launcher
        // registered: a seat recreated after the snapshot runs under a new id, which its launch stamps as OPENRIG_NODE_ID.
        const seatNodeId = launchResult?.session.nodeId ?? node.id;
        const resumeOutcome = await this.attemptResume(seatNodeId, sessionName, resumeType, resumeToken, launchCwd, this.liveCodexProfile(rigId, node, selected?.nodeId), modelForRestore(), this.resolveRestorePosture(seatNodeId, rigId), effortForRestore(), warnings, node.advisor,
          beforeNative ? () => beforeNative(launchedSessionId, launchResult?.binding.id) : undefined, opts?.claudeExecutable, opts?.claudeLaunch,
          opts?.codexGuidance?.written ? opts.codexGuidance : undefined, !!legacyFork, launchResult.claudeSideload);
        if (legacyFork && launchedSessionId) {
          const rejected = resumeOutcome.kind === "retry_fresh" && resumeOutcome.claudeReopenRejected;
          recordForkReopen(this.db, legacyFork, launchedSessionId, forkGeneration, rejected ? "unavailable" : "unknown");
          if (rejected) {
            { const kept = await rollbackOwnBlank(); if (kept) return kept; }
            return { nodeId: node.id, logicalId: node.logicalId, status: "awaiting-decision",
              stage: "resume_rolled_back", error: forkUnavailableMessage(this.db, legacyFork) };
          }
          if (resumeOutcome.kind === "resumed" && resumeOutcome.claudeReopenReady && resumeOutcome.launchedProcess) {
            forkReady = { fork: legacyFork, generation: forkGeneration, process: resumeOutcome.launchedProcess };
          }
        }
        if (resumeOutcome.kind === "resumed") {
          baseStatus = "resumed";
          if (launchedSessionId && this.claudeResume.canResume(resumeType, resumeToken)) {
            // The process this resume started, as the launch itself observes it (#1077): the one its
            // identity check proved, else one observed now.
            try {
              const launched = resumeOutcome.launchedProcess ?? await observeClaudeResumeLaunch({ target: sessionName, tmux: this.tmuxAdapter,
                ...(this.listProcesses ? { listProcesses: this.listProcesses } : {}), token: resumeToken });
              if (launched) this.sessionRegistry.recordResumeLaunchProcess(launchedSessionId, resumeToken, launched);
            } catch { /* best-effort: without it a rotation stays unproved, as before */ }
          }
        } else if (resumeOutcome.kind === "attention_required") {
          // L3 Decision 2: Claude resume-selection prompt -> attention_required.
          // Do NOT auto-answer. Reconcile later via reconcileNodeRuntimeTruth
          // when the operator reaches a usable pane state. (Boundary: a LIVE
          // parked session is attention_required, NEVER awaiting-decision.)
          return {
            nodeId: node.id,
            logicalId: node.logicalId,
            status: "attention_required",
            error: resumeOutcome.message,
            attentionEvidence: resumeOutcome.evidence ?? null,
            ...("resumeUnproven" in resumeOutcome && resumeOutcome.resumeUnproven ? { resumeUnproven: true as const } : {}),
          };
        } else {
          // OPR.0.3.4.2 (B): resume CONCLUDED failed — the launched session is
          // a confirmed blank agent (precision guard trigger (i)). Roll back to
          // zero sessions; the stop-and-ask is realized as awaiting-decision.
          { const kept = await rollbackOwnBlank(); if (kept) return kept; }
          if (legacyFork) {
            return { nodeId: node.id, logicalId: node.logicalId, status: "awaiting-decision", stage: "resume_rolled_back",
              error: "OpenRig could not confirm that Claude reopened this fork. The blank session was rolled back. Retry the restore or inspect the saved Claude conversation before choosing a new one." };
          }
          const check = node.runtime === "claude-code" ? `${CLAUDE_UPDATE_AND_RETRY} Otherwise check` : "Check";
          return { nodeId: node.id, logicalId: node.logicalId, status: "awaiting-decision", stage: "resume_rolled_back", error: `Original session unresumable: resume attempted but failed. The blank session was rolled back; no session is running. ${check} the harness state manually, or deliberately start only this seat fresh, which starts a new conversation and leaves the saved one unused: ${this.freshSeatCommand(rigId, data, node.logicalId)}.` };
        }
      }
    } else if (resumeRequested && isPodAware) {
      // Pod-aware restore must preserve the same honesty contract as legacy restore:
      // if resume was requested but continuity state is unavailable, stop loudly
      // instead of silently downgrading to a fresh launch with amnesia.
      if (!resumeToken) {
        // Defense in depth (pre-launch classification catches this first).
        { const kept = await rollbackOwnBlank(); if (kept) return kept; }
        return {
          nodeId: node.id,
          logicalId: node.logicalId,
          status: "awaiting-decision",
          error: `Original session unresumable: resume requested but no token available. No session is running. Restore the original session manually, or deliberately start only this seat fresh: ${this.freshSeatCommand(rigId, data, node.logicalId)}.`,
        };
      }
      // OPR.0.4.3.20 FR-7 (Gap 2b) — a pod-aware resume needs the runtime adapter
      // to verify continuity + relaunch the harness (the startup replay below is
      // gated on opts.adapters). If the adapter for this seat's runtime is absent
      // (e.g. a node-subset launch that did not thread adapters), we CANNOT resume
      // and MUST NOT silently fresh-prime — fail closed to awaiting-decision.
      // Explicit --fresh and non-resume policies stay the only fresh-prime paths.
      const resumeAdapter = seatAdapter(opts?.adapters, node.runtime, harnessSelection);
      if (!resumeAdapter) {
        { const kept = await rollbackOwnBlank(); if (kept) return kept; }
        return {
          nodeId: node.id,
          logicalId: node.logicalId,
          status: "awaiting-decision",
          error: `Original session unresumable: resume requested but runtime continuity could not be verified (no ${node.runtime ?? "runtime"} adapter available). No session is running. Retry the restore with runtime adapters, or deliberately start only this seat fresh: ${this.freshSeatCommand(rigId, data, node.logicalId)}.`,
        };
      }
    }

    // Checkpoint delivery (if not already resumed)
    if (baseStatus !== "resumed" && checkpoint) {
      if (!node.cwd) {
        return { nodeId: node.id, logicalId: node.logicalId, status: "failed", error: "Checkpoint available but node has no cwd" };
      }
      const written = this.writeCheckpointFile(node.cwd, sessionName, checkpoint);
      if (written) {
        baseStatus = "rebuilt";
      } else {
        return { nodeId: node.id, logicalId: node.logicalId, status: "failed", error: "Checkpoint file write failed" };
      }
    }

    // OPR.0.5.7.1 D6a — REPLAY CONTAINMENT, UNCONDITIONAL. An exact resume
    // returns to an EXISTING history: replaying startup/onboarding content
    // into it is the ghost-prompt source (the incident's live specimen:
    // managed CLAUDE.md blocks rewritten mid-"resume"). A resumed history
    // replays no startup content — the saved activity resource was reconciled
    // above before native resume. The launch leg survives untouched (the D2
    // discriminator proved an empty runtime-correct plan resumes fine).
    // There is deliberately NO replay opt-in surface here: D6b restores the
    // explicit+versioned+durable+idempotent contract in the D4 operation-id
    // phase, where its durability primitives live. Deliberate fresh-primed
    // launches are new histories and keep their replay.
    // One narrow exception: MISSING managed guidance blocks are put back before the harness
    // starts (see restoreMissingGuidance above); existing blocks are still never rewritten, and
    // nothing else is replayed. #3039: when the resumed launch carries the guidance instead, only that
    // saved guidance passes, as optional startup files (launchGuidance): no action, skill or other resource.
    const replayContained = resumeRequested && !!resumeToken;
    const startupRuntime = startupCtx?.runtime ?? (resumeRequested ? node.runtime : liveRuntime) ?? null;
    const startupAdapter = seatAdapter(opts?.adapters, startupRuntime, harnessSelection);
    // A seat that only ever resumed or was attached (attach, adopt, reconcile-session, a set resume token) has a resume
    // token but no saved startup context. A resume replays none anyway (replayContained), so restore tries the resume
    // with an empty plan and names the gap, rather than stopping on data the resume doesn't use. Guidance, activity hooks
    // and the guidance record read the saved context only, so no guidance is put back and no startup context is written
    // for this seat; the adapter's ordinary bootstrap and the seat's existing skill restoration still run, as on any resume.
    const resumeWithoutContext = isPodAware && !startupCtx && replayContained && startupRuntime !== null && startupRuntime !== "terminal";
    // A failed context-free pod resume names the missing saved plan; legacy fresh starts have no saved plan to replay.
    const noContextFresh = "This seat has no saved startup context, and no command records one for it yet, so no fresh start is offered here.";
    // Whether a failed context-free resume can be offered a fresh start is read from the seat's live saved context, as the fresh launch
    // reads it (and as the pre-launch check does), never only the snapshot's: a context saved since the snapshot makes that start good.
    // A seat recreated after the snapshot runs under the node its launch registered, so its context is read there.
    const noFreshStart = (): boolean => resumeWithoutContext
      && !this.db.prepare("SELECT 1 FROM node_startup_context WHERE node_id = ? LIMIT 1").get(launchResult?.session.nodeId ?? node.id);
    const legacyFreshWithoutContext = !isPodAware && !startupCtx && !resumeRequested
      && startupRuntime !== null && startupRuntime !== "terminal";
    const replayCtx: NodeStartupSnapshot | null = startupCtx
      ?? ((resumeWithoutContext || legacyFreshWithoutContext) ? { runtime: startupRuntime!, projectionEntries: [], resolvedStartupFiles: [], startupActions: [] } : null);
    if (resumeWithoutContext && startupAdapter && launchResult) {
      warnings?.push(`Restore: ${node.logicalId}: no saved startup context, so restore tries its saved conversation without replaying a saved startup plan.`);
      activityHookGaps?.push("startup_context: no saved startup context; restore tried the saved conversation without replaying a saved startup plan.");
    }
    // New compute has no retained context filesystem. Restore the saved file selection, never conversation actions.
    const restoreEnvironmentContext = replayContained && !!startupAdapter?.environment && !!data.environmentBindingsByNode?.[node.id];

    // A fresh agent needs an adapter; pod-aware agents also need their captured plan or persisted recipe.
    // A shell alone is never a healthy fresh-primed result.
    if (
      (isPodAware || !resumeRequested)
      && launchResult
      && baseStatus !== "resumed"
      && startupRuntime !== null
      && startupRuntime !== "terminal"
      && (!replayCtx || !startupAdapter)
    ) {
      // With no captured plan, a pod-aware fresh start uses its persisted recipe. An ordinary provisional shell is
      // retired; a kept terminal is handed to the same launch in place. A resume keeps its empty replay plan above.
      if (!startupCtx && !resumeRequested && this.freshLaunch) {
        // Keep the usable provisional shell when the callback exists but its
        // recipe/member inputs are unavailable. A callback being present alone
        // is not proof that a fresh launch can actually be attempted.
        if (this.freshLaunchAvailable && !this.freshLaunchAvailable(rigId, launchResult.session.nodeId)) {
          const error = `Harness not started: no usable persisted launch recipe for ${node.logicalId}.`;
          warnings?.push(`Restore: ${error}`);
          this.markHarnessNotStarted(rigId, launchResult.session.nodeId, launchResult.session.id, error);
          return { nodeId: node.id, logicalId: node.logicalId, status: "attention_required", error, stage: "harness_not_started" };
        }
        if (nativeAllowed && !nativeAllowed()) {
          return { nodeId: node.id, logicalId: node.logicalId, status: "failed", error: "The daemon is shutting down; the seat wasn't relaunched." };
        }
        // Keep the terminal for NodeLauncher; retire the provisional row when its replacement commits.
        const retired = opts?.keepPane ? { ok: true as const }
          : await this.retireProvisionalSession(launchResult.session.nodeId, sessionName, launchResult.session.id);
        if (!retired.ok) {
          warnings?.push(`Restore: ${retired.error}`);
          return { nodeId: node.id, logicalId: node.logicalId, status: "attention_required", error: retired.error };
        }
        // The retired provisional shell's process-limits line no longer describes the seat: the replacement reports its
        // own (or none, when it applied the limit), and a replacement that fails to launch runs nothing, so the line
        // goes before the launch is awaited and the same notice is never printed twice.
        const staleLimits = launchResult.processLimits ? noticeLine(launchResult.processLimits) : undefined;
        const stale = staleLimits && warnings ? warnings.lastIndexOf(staleLimits) : -1;
        if (stale >= 0) warnings!.splice(stale, 1);
        const replacementExists = () => this.sessionRegistry.getSessionsForRig(rigId)
          .some((candidate) => candidate.nodeId === launchResult.session.nodeId
            && candidate.status === "running"
            && candidate.id !== launchResult.session.id);
        const restoreBeforeReplacement = () => {
          if (priorState) {
            // Pane takeover already ended the predecessor; the provisional shell still owns the kept terminal.
            this.restoreNodeState(launchResult.session.nodeId, opts?.keepPane ? { ...priorState, sessions: [] } : priorState);
          }
        };
        // Asked again after the retire's await, right before the replacement's native start: a shutdown that began
        // meanwhile wins, and the seat goes back to where it was (the retired shell can't be rolled back any more).
        if (nativeAllowed && !nativeAllowed()) {
          const putBack = !!priorState && !replacementExists();
          if (putBack) restoreBeforeReplacement();
          // Only an ordinary retire stopped the shell; a kept pane still has its provisional shell.
          if (opts?.shutdownRollback) opts.shutdownRollback.outcome = { compensated: putBack && !opts?.keepPane };
          return { nodeId: node.id, logicalId: node.logicalId, status: "failed", error: "The daemon is shutting down; the seat wasn't relaunched." };
        }
        // The same read once more inside the replacement launch, just before its native dispatch: configuration, its
        // shell and its startup preparation are awaited after the read above, and a shutdown that begins meanwhile wins.
        let refusedInLaunch = false;
        const replacementNativeAllowed = nativeAllowed
          ? () => { if (nativeAllowed()) return true; refusedInLaunch = true; return false; }
          : undefined;
        // Nothing was dispatched into the replacement's shell: it is rolled back as any shell refused before its native
        // dispatch is, and the seat goes back to where it was. Its stop counts only when tmux confirms it.
        const rollBackRefusedReplacement = async (): Promise<void> => {
          const replacement = this.sessionRegistry.getSessionsForRig(rigId)
            .filter((candidate) => candidate.nodeId === launchResult.session.nodeId && candidate.status === "running" && candidate.id !== launchResult.session.id)
            .at(-1);
          let outcome: ShutdownRollback;
          if (replacement) {
            const { rolledBack, terminalStopped, stopUnconfirmed } = await this.rollbackToZeroSession(launchResult.session.nodeId, replacement.sessionName,
              replacement.id, priorState, undefined, opts?.keepPane);
            outcome = { compensated: rolledBack && terminalStopped && !!priorState,
              ...(stopUnconfirmed ? { unconfirmed: replacement.sessionName } : {}) };
          } else {
            restoreBeforeReplacement();
            outcome = { compensated: !!priorState && !opts?.keepPane };
          }
          if (opts?.shutdownRollback) opts.shutdownRollback.outcome = outcome;
        };
        // The replacement's own session, when this restore follows the sessions it launches (daemon start's automatic
        // restore adopts it into a keep_alive incident).
        const onSessionLaunched = opts?.onSessionLaunched;
        let replacementRegistered = false;
        try {
          // #3253: this replaces the provisional shell of a restore, so it is a recovery too: a limit that can't be
          // applied doesn't stop the seat, and its notice is the node's. The replacement launches where the provisional
          // shell did: this run's `--cwd`, else the saved folder.
          const fresh = await this.freshLaunch(rigId, launchResult.session.nodeId,
            { processLimitsMode: "recovery", ...(opts?.cwdOverride ? { cwdOverride: opts.cwdOverride } : {}),
              ...(opts?.keepModel ? { model: modelForRestore() ?? undefined } : {}),
              ...(opts?.keepPane && launchResult.binding.tmuxPane ? { keepPane: launchResult.binding.tmuxPane, sessionName } : {}),
              ...(replacementNativeAllowed ? { beforeNativeDispatch: replacementNativeAllowed } : {}),
              ...((opts?.keepPane || onSessionLaunched) ? { onSessionRegistered: (sessionId: string) => {
                if (opts?.keepPane) {
                  this.sessionRegistry.updateStatus(launchResult.session.id, "superseded");
                  replacementRegistered = true;
                }
                onSessionLaunched?.(launchResult.session.nodeId, sessionId);
              } } : {}) });
          if (fresh.warnings?.length) warnings?.push(...fresh.warnings);
          // The delegated launch ran its own startup, whose final scan's notes are in its warnings.
          dropEarlyCatalogRejections(warnings, opts?.earlyCatalogRejections, fresh.seatCatalogScanned);
          // The replacement's own outcome, also when it applied the limit (no notice): the retired provisional shell's
          // notice no longer describes the seat (the key is set either way, so the caller doesn't fall back to it).
          const limits = { processLimits: fresh.processLimits };
          if (fresh.status === "launched") {
            if (opts?.keepPane && !replacementRegistered) this.sessionRegistry.updateStatus(launchResult.session.id, "superseded");
            return { nodeId: node.id, logicalId: node.logicalId, status: "fresh-primed", ...limits };
          }
          if (refusedInLaunch) {
            await rollBackRefusedReplacement();
            return { nodeId: node.id, logicalId: node.logicalId, status: "failed", error: "The daemon is shutting down; the seat wasn't relaunched.", ...limits };
          }
          if (priorState && !replacementExists()) restoreBeforeReplacement();
          return { nodeId: node.id, logicalId: node.logicalId, status: fresh.status, error: fresh.error, ...limits };
        } catch (err) {
          if (refusedInLaunch) {
            await rollBackRefusedReplacement();
            return { nodeId: node.id, logicalId: node.logicalId, status: "failed", error: "The daemon is shutting down; the seat wasn't relaunched.",
              processLimits: undefined };
          }
          if (priorState && !replacementExists()) restoreBeforeReplacement();
          return {
            nodeId: node.id,
            logicalId: node.logicalId,
            status: "failed",
            processLimits: undefined,
            error: `Fresh launch failed: ${(err as Error).message}`,
          };
        }
      }
      const cause = replayCtx ? `no ${startupRuntime} runtime adapter` : "no startup context";
      const error = `Harness not started: ${cause} for ${node.logicalId}.`;
      warnings?.push(`Restore: ${error}`);
      this.markHarnessNotStarted(rigId, launchResult.session.nodeId, launchResult.session.id, error);
      if (replayCtx && !startupAdapter) {
        // No harness was dispatched. Reuse the restore's own compensation, including its ownership and stop checks.
        // An unconfirmed stop still belongs in the owner's notice; an ownership change does not.
        const kept = await rollbackOwnBlank(error.slice(0, -1), "harness_not_started");
        if (kept) return kept;
        return { nodeId: node.id, logicalId: node.logicalId, status: "attention_required",
          error: `${error} ${opts?.keepPane ? "The provisional session record was retired; the requested terminal was kept." : "The provisional session was rolled back."} Restore the adapter, then retry the launch.`,
          stage: "harness_rolled_back" };
      }
      return { nodeId: node.id, logicalId: node.logicalId, status: "attention_required", error, stage: "harness_not_started" };
    }

    // Attempt restore-safe startup replay if context available
    if ((data.nodeStartupContext || replayCtx) && opts?.adapters && launchResult) {
      if (replayCtx) {
        const adapter = seatAdapter(opts.adapters, replayCtx.runtime, harnessSelection);
        if (adapter) {
          // Prefilter: check which files/entries still exist
          const existsFn = opts.fsOps?.exists ?? (() => true);
          const refreshed = freshRequested ? opts?.freshStartup ?? await refreshStartupSelection({
            plan: { runtime: replayCtx.runtime, cwd: launchCwd,
              entries: replayCtx.projectionEntries.map(e => ({ ...e, classification: "safe_projection" as const })) as import("./projection-planner.js").ProjectionEntry[],
              startup: { files: replayCtx.resolvedStartupFiles, actions: replayCtx.startupActions }, conflicts: [], noOps: [], diagnostics: [] },
            resolvedStartupFiles: replayCtx.resolvedStartupFiles, startupActions: replayCtx.startupActions,
          }, this.resolveStartupSelection, rigId, launchResult.session.nodeId, warnings ?? []) : undefined;
          // The startup inputs. `contained` (an exact resume) replays none of the saved startup material; otherwise it is the
          // whole saved plan, as a fresh launch of this seat has it. #4527: a never-started seat's resume builds the second
          // set too, only when its runtime reports the conversation missing, for the fresh start that follows.
          const startupInputs = (contained: boolean, resuming: boolean) => {
            const sourceEntries = contained && !restoreEnvironmentContext ? [] : (refreshed?.plan.entries ?? replayCtx.projectionEntries).map((e) => reanchorShippedProjectionEntry(e, undefined, existsFn));
            // #261: recognized built-in startup files follow the running install.
            const sourceFiles = contained && !restoreEnvironmentContext ? launchGuidance ?? [] : withContextEntryFloor((refreshed?.resolvedStartupFiles ?? replayCtx.resolvedStartupFiles).map((f) => reanchorBuiltinStartupFile(f, undefined, undefined, existsFn)));
            const sourceActions = contained ? [] : refreshed
              ? applyStartupTextOverrides(this.db, launchResult.session.nodeId, refreshed.startupActions, warnings, refreshed.selection.source === "current" ? "resolved" : "saved") : replayCtx.startupActions;
            const filteredEntries = sourceEntries.filter((e) => {
              // A missing tool-hook declaration goes on: the adapter reads "couldn't be read" and keeps the seat's hooks (#5208).
              if (!existsFn(e.absolutePath) && e.resourceType !== "codex_tool_hooks") {
                warnings?.push(`Restore: missing projection entry ${e.absolutePath} (skipped)`);
                return false;
              }
              return true;
            });
            const filteredFiles = sourceFiles.filter((f) => {
              if (!existsFn(f.absolutePath)) {
                if (f.required) {
                  warnings?.push(`Restore: missing REQUIRED startup file ${f.absolutePath}`);
                  return false; // will cause failure below
                }
                warnings?.push(`Restore: missing optional startup file ${f.absolutePath} (skipped)`);
                return false;
              }
              return true;
            });

            // A following Codex seat gets its current list after native resume is ready, through the ordinary
            // startup delivery path. The saved startup context stays intact; no other startup material is replayed.
            if (resuming && restoredSkillCatalog) filteredFiles.push({
              path: "openrig-seat-skills.md", absolutePath: restoredSkillCatalog,
              ownerRoot: dirname(restoredSkillCatalog), deliveryHint: "send_text", required: true, appliesOn: ["fresh_start", "restore"],
            });

            // Check if any required files were dropped
            const missingRequired = sourceFiles.filter((f) => f.required && !existsFn(f.absolutePath));
            if (missingRequired.length > 0) return { ok: false as const, missingRequired };

            // OPR.0.7.0.13: a fresh relaunch of a seat with its own storage keeps the saved selection, through every later
            // writer: a skill or startup skill file already in its storage (put back above, before the launch) is left as
            // it is, an edited one is named, and a missing one whose recorded source is gone or has changed is not put back
            // with today's bytes. Only the rest is projected or installed. Nothing is re-resolved from today's spec. Native
            // resume replays nothing (sourceEntries is empty). The whole selection stays in the saved startup context.
            const seatSkills = (replayCtx.runtime === "claude-code" || replayCtx.runtime === "codex") && !contained ? seatSkillPathsForNode(this.db, launchResult.session.nodeId) : undefined;
            let replaySkip: { entryIds: Set<string>; files: Set<string> } | undefined;
            if (seatSkills) {
              const replay = seatSkillReplay({ entries: filteredEntries, files: filteredFiles, paths: seatSkills,
                rehydration: seatRehydration ?? { missing: [], refused: [] } });
              replaySkip = { entryIds: replay.skipEntryIds, files: replay.skipFiles };
              warnings?.push(...replay.warnings);
            }

            // Build fresh projection plan (all safe_projection; replaySkip says which seat skills are left alone)
            const plan: import("./projection-planner.js").ProjectionPlan = {
              runtime: replayCtx.runtime,
              cwd: launchCwd,
              entries: filteredEntries.map((e) => ({
                ...e,
                classification: "safe_projection" as const,
                category: e.category as import("./projection-planner.js").ProjectionEntry["category"],
                mergeStrategy: e.mergeStrategy as import("./projection-planner.js").ProjectionEntry["mergeStrategy"],
              })),
              startup: { files: filteredFiles as import("./types.js").StartupFile[], actions: sourceActions },
              conflicts: [],
              noOps: [],
              diagnostics: [],
            };
            return { ok: true as const, filteredFiles, sourceActions, replaySkip, plan };
          };
          const inputs = startupInputs(replayContained, resumeRequested);
          if (!inputs.ok) {
            return { nodeId: node.id, logicalId: node.logicalId, status: "failed", error: `Missing required startup files: ${inputs.missingRequired.map((f) => f.path).join(", ")}` };
          }
          const { filteredFiles, sourceActions, replaySkip, plan } = inputs;

          const binding = {
            ...launchResult.binding,
            // #875: the guidance file this seat's launch recorded; an older snapshot recorded none, so its file stays the rule's.
            guidanceFile: replayCtx.guidanceFile ?? null,
            // #3039: the resumed launch carries the guidance chosen above, so startup doesn't ask again and the adapter queues it.
            ...(launchGuidance ? { guidanceLaunchInstructions: true as const } : {}),
            ...(data.environmentBindingsByNode?.[node.id] ? { environmentRestore: data.environmentBindingsByNode[node.id] } : {}),
            ...(opts?.claudeExecutable ? { claudeExecutable: opts.claudeExecutable } : {}),
            ...(opts?.claudeLauncher ? { claudeLauncher: opts.claudeLauncher } : {}),
            ...(opts?.claudeLaunch ? { claudeLaunch: opts.claudeLaunch } : {}),
            cwd: launchCwd,
            codexGuidance: opts?.codexGuidance,
            codexConfigProfile: this.liveCodexProfile(rigId, node, selected?.nodeId) ?? undefined,
            // OPR.0.4.8.3 Seam B: the pod-aware restore path binds the restored posture too
            // (both restore paths consume persisted provenance — preflight surface 3).
            launchPosture: this.resolveRestorePosture(launchResult.session.nodeId, rigId),
            // OPR.0.4.6.PI1 VM leg finding: the restore binding dropped the
            // node's model declaration, so a resumed Pi seat relaunched with
            // no --model — and the runner's provider-key allowlist (keyed off
            // the declared provider) passed nothing through ("No API key
            // found" on every resumed Pi seat). Claude/Codex silently lost
            // their -m/--model on restore the same way.
            model: modelForRestore() ?? undefined,
            effort: effortForRestore() ?? undefined,
            advisor: node.advisor ?? undefined,
          };

          const shouldLaunchHarness = isPodAware || (!resumeRequested && startupRuntime !== "terminal");
          try {
            const { StartupOrchestrator } = await import("./startup-orchestrator.js");
            const startupOrch = new StartupOrchestrator({ db: this.db, sessionRegistry: this.sessionRegistry, eventBus: this.eventBus, tmuxAdapter: this.tmuxAdapter,
              ...(this.resolveClaudeFragments ? { resolveClaudeFragments: this.resolveClaudeFragments } : {}),
              ...(this.listProcesses ? { listProcesses: this.listProcesses } : {}) });
            const replayAsRestore = baseStatus !== "fresh-primed";
            const startupResult = await startupOrch.startNode({
              rigId,
              claudeSideload: launchResult.claudeSideload,
              // The live node, where the launch registered this session; the replay inputs stay the snapshot's.
              nodeId: launchResult.session.nodeId,
              sessionId: launchResult.session.id,
              binding: binding as import("./runtime-adapter.js").NodeBinding,
              adapter,
              plan,
              resolvedStartupFiles: filteredFiles,
              startupActions: sourceActions,
              snapshotStartupActions: true,
              deselectedGuidance: refreshed?.deselectedGuidance,
              isRestore: replayAsRestore && !freshRequested,
              refreshClaudeFragments: !resumeRequested && (freshRequested || !replayAsRestore),
              ...(replaySkip ? { replaySkip } : {}),
              preserveStartupContext: replayContained,
              skipHarnessLaunch: !shouldLaunchHarness,
              resumeToken: (isPodAware && resumeRequested) ? resumeToken ?? undefined : undefined,
              resumeType: (isPodAware && resumeRequested) ? resumeType ?? undefined : undefined,
              sessionName: sessionName,
              allowFreshFallback: !(isPodAware && resumeRequested),
              // #4527: a seat that never started resumes as usual, and starts fresh only on its runtime's own report that the
              // conversation doesn't exist, wherever the runtime looked for it. That fresh start gets the seat's fresh-start
              // context, as a fresh launch of it has: the saved plan, files and actions this resume replays none of, and the
              // binding without the guidance only a resumed launch carries, its guidance place decided again unless it names a file.
              ...(isPodAware && resumeRequested && opts?.freshOnMissingConversation ? { freshOnMissingConversation: () => {
                // With no saved startup context, the plan here is only the resume's empty stand-in, not the seat's fresh-start
                // context, so nothing starts fresh from it: the missing conversation stays this resume's failure.
                if (!startupCtx) {
                  warnings?.push(`${node.logicalId}'s runtime found no conversation to resume, and it wasn't started fresh: it has no saved startup context to start from.`);
                  return null;
                }
                const fresh = startupInputs(false, false);
                if (!fresh.ok) {
                  warnings?.push(`${node.logicalId}'s runtime found no conversation to resume, and it wasn't started fresh: its required startup files are missing (${fresh.missingRequired.map((f) => f.path).join(", ")}).`);
                  return null;
                }
                const freshBinding: Partial<typeof binding> = { ...binding };
                delete freshBinding.guidanceLaunchInstructions;
                // A saved null (the repository file, or an older snapshot's no record) is decided again, as a fresh launch
                // decides it, so a runtime that takes guidance at launch is asked; a named file is kept.
                if (freshBinding.guidanceFile === null) delete freshBinding.guidanceFile;
                return { binding: freshBinding as import("./runtime-adapter.js").NodeBinding, plan: fresh.plan, resolvedStartupFiles: fresh.filteredFiles,
                  startupActions: fresh.sourceActions, ...(fresh.replaySkip ? { replaySkip: fresh.replaySkip } : {}), refreshClaudeFragments: true };
              } } : {}),
              ...(beforeNative ? { beforeNativeLaunch: () => beforeNative(launchResult.session.id, launchResult.binding.id) } : {}),
            });
            warnings?.push(...(startupResult.warnings ?? []));
            dropEarlyCatalogRejections(warnings, opts?.earlyCatalogRejections, startupResult.seatCatalogScanned);
            // #3039: the blocks the resumed launch actually sent, by the adapter's own record, are the ones the check after the
            // launch doesn't look for in the repository file.
            const carriedIds = new Set((launchGuidance ?? []).map((f) => f.path));
            const sentGuidance = carriedIds.size > 0 && launchResult.binding.tmuxSession ? adapter.launchGuidanceSent?.(launchResult.binding.tmuxSession) : undefined;
            if (sentGuidance?.length) this.launchGuidanceBlocks.set(node.id, new Set(sentGuidance.filter((id) => carriedIds.has(id))));
            if (startupResult.ok) {
              const nativeContinuityProved = isPodAware
                && resumeRequested
                && this.launchedSessionMatchesSnapshotResume(launchResult.session.id, resumeType, resumeToken);
              if (startupResult.freshAfterMissingConversation) {
                warnings?.push(this.rigRepo.getRig(rigId)?.rig.name === "kernel"
                  ? `${node.logicalId} is one of OpenRig's own kernel agents, and its runtime found no conversation to resume, so it was started fresh with its startup files.`
                  : `${node.logicalId} was stopped before it ever started, and its runtime found no conversation to resume, so it was started fresh.`);
              }
              if (isPodAware && resumeRequested && startupResult.continuityOutcome === "fresh" && !nativeContinuityProved
                && !startupResult.freshAfterMissingConversation) {
                // OPR.0.3.4.2 (B): the runtime POSITIVELY reported fresh
                // continuity and native continuity is unproven — a confirmed
                // blank agent (precision guard trigger (ii)). Roll back to
                // zero sessions and present the decision. NOTE: this fires
                // ONLY on the concluded-fresh determination; a genuinely
                // unknown-but-possibly-valid continuity never reaches here
                // (continuityOutcome would not be "fresh").
                { const kept = await rollbackOwnBlank(); if (kept) return kept; }
                const none = noFreshStart();
                return {
                  nodeId: node.id,
                  logicalId: node.logicalId,
                  status: "awaiting-decision",
                  stage: "resume_rolled_back",
                  // A seat with no saved startup context can't be started fresh, so `rig up` and `rig start` offer it none.
                  ...(none ? { noStartupContext: true as const } : {}),
                  error: none
                    ? `Original session unresumable: resume attempted but the runtime reported fresh continuity. The blank session was rolled back; no session is running. ${noContextFresh}`
                    : `Original session unresumable: resume attempted but the runtime reported fresh continuity. The blank session was rolled back; no session is running. If that degradation is acceptable, start only this seat fresh: ${this.freshSeatCommand(rigId, data, node.logicalId)}.`,
                };
              }
              const finalStatus = (isPodAware && resumeRequested)
                ? ((startupResult.continuityOutcome === "resumed" || nativeContinuityProved) ? "resumed" : baseStatus)
                : baseStatus;
              if (finalStatus === "resumed") {
                return this.finishJoinedResume(node, sessionName, resumeToken, launchResult?.session.id,
                  isPodAware && node.runtime === "claude-code", startupResult.resumedProcess,
                  selected ? () => selected.beforeNative(launchResult?.session.id, launchResult?.binding.id) : undefined,
                  launchResult?.session.nodeId, forkReady);
              }
              return { nodeId: node.id, logicalId: node.logicalId, status: finalStatus, ...(noConversation && finalStatus === "fresh-primed" ? { noConversation: true as const } : {}) };
            }
            // Pod-aware attention_required: hoisted above both the
            // resume-requested and non-resume-requested failed branches so
            // that pod-aware Codex auth-refusal (verifyResumeLaunch →
            // recovery: "attention_required") surfaces honestly regardless
            // of whether resume was requested. Mirrors the runtime-agnostic
            // legacy mapping at lines 725-735. This MUST come before the
            // line 859 / 867 failed branches; otherwise the production
            // pod-aware-resume path (most common) returns `status: "failed"`
            // and the slice's "attention_required end-to-end" claim breaks.
            if (shouldLaunchHarness && startupResult.startupStatus === "attention_required") {
              return {
                nodeId: node.id,
                logicalId: node.logicalId,
                status: "attention_required",
                error: `Restore startup requires attention: ${startupResult.errors.join("; ")}`,
                attentionEvidence: startupResult.evidence ?? null,
                ...(startupResult.resumeUnproven ? { resumeUnproven: true as const } : {}),
              };
            }
            if (isPodAware && resumeRequested) {
              // Only the runtime's own report that the conversation doesn't exist rolls the seat back
              // as unresumable. A pane that went back to its shell for another reason stays failed,
              // with its pane and binding kept, so its output can still be read.
              if (startupResult.missingConversation) {
                { const kept = await rollbackOwnBlank(); if (kept) return kept; }
                if (startupResult.claudeForkUnavailable) {
                  const none = noFreshStart();
                  return { nodeId: node.id, logicalId: node.logicalId, status: "awaiting-decision",
                    stage: "resume_rolled_back", ...(none ? { noStartupContext: true as const } : {}),
                    error: `${startupResult.errors.join("; ")}${none ? ` ${noContextFresh}` : ""}` };
                }
                // The records can't tell a seat that was never used from one whose conversation is elsewhere (a moved
                // account or folder), so the seat waits for the person who knows, with the steps that start it fresh. A kept
                // pane leaves the seat's own tmux session at a shell, which the fresh launch won't replace until it's stopped.
                const fresh = this.freshSeatCommand(rigId, data, node.logicalId);
                const steps = opts?.keepPane ? `in two steps: ${this.stopSeatCommand(rigId, data, node.logicalId)}, then ${fresh}` : `in one step: ${fresh}`;
                // Claude's own "No conversation found" can come from an older Claude Code than the one that saved it.
                const update = node.runtime === "claude-code" ? ` ${CLAUDE_UPDATE_AND_RETRY}` : "";
                const none = noFreshStart();
                return {
                  nodeId: node.id,
                  logicalId: node.logicalId,
                  status: "awaiting-decision",
                  stage: "resume_rolled_back",
                  ...(none ? { noStartupContext: true as const } : {}),
                  error: none
                    ? `Original session unresumable: ${startupResult.errors.join("; ")}. The blank session was rolled back; no session is running.${update} ${noContextFresh} Restore the original session manually.`
                    : `Original session unresumable: ${startupResult.errors.join("; ")}. The blank session was rolled back; no session is running.${update} OpenRig's records can't tell whether this conversation was ever used. If you know this seat was never used, nothing is lost by starting only this seat fresh, ${steps}. Otherwise restore the original session manually.`,
                };
              }
              return {
                nodeId: node.id,
                logicalId: node.logicalId,
                status: "failed",
                error: startupResult.errors.join("; "),
              };
            }
            if (shouldLaunchHarness) {
              const prefix = startupResult.startupStatus === "attention_required"
                ? "Restore startup requires attention"
                : "Restore startup failed";
              return {
                nodeId: node.id,
                logicalId: node.logicalId,
                status: "failed",
                error: `${prefix}: ${startupResult.errors.join("; ")}`,
              };
            }
            startupFailed = true;
            warnings?.push(`Restore startup failed for ${node.logicalId}: ${startupResult.errors.join("; ")}`);
          } catch (err) {
            if (isPodAware && resumeRequested) {
              return {
                nodeId: node.id,
                logicalId: node.logicalId,
                status: "failed",
                error: `Restore startup error: ${(err as Error).message}`,
              };
            }
            if (shouldLaunchHarness) {
              return {
                nodeId: node.id,
                logicalId: node.logicalId,
                status: "failed",
                error: `Restore startup error: ${(err as Error).message}`,
              };
            }
            startupFailed = true;
            warnings?.push(`Restore startup error for ${node.logicalId}: ${(err as Error).message}`);
          }
        }
      }
    }

    if (baseStatus === "resumed") {
      const sessionId = launchResult?.session.id;
      return this.finishJoinedResume(node, sessionName, resumeToken, sessionId, false, undefined,
        selected ? () => selected.beforeNative(sessionId, launchResult?.binding.id) : undefined,
        launchResult?.session.nodeId, forkReady);
    }
    return { nodeId: node.id, logicalId: node.logicalId, status: baseStatus, ...(noConversation && !startupFailed && baseStatus === "fresh-primed" ? { noConversation: true as const } : {}) };
  }

  /** A native resume is only a full success after the restored terminal is
   * rebound and its process identity agrees with the declared seat runtime. */
  private async finishJoinedResume(
    node: SnapshotData["nodes"][number],
    sessionName: string,
    resumeToken: string | null,
    sessionId?: string,
    managedClaudeResume = false,
    /** Codex (#1524): the process the adapter proved the resume on. The join must verify that same process. */
    provenCodexProcess?: { pid: number; startedAt: string },
    assertCurrent?: () => boolean,
    /** The node the launcher registered the session on; a seat recreated after the snapshot runs under a new id. The live
     *  checks read it; the result keeps the snapshot's node, which the caller maps to the registered one. */
    liveNodeId?: string,
    forkReady?: { fork: ClaudeForkSession; generation: string | undefined; process: ClaudeLaunchedProcess },
  ): Promise<RestoreNodeResult> {
    const seatNodeId = liveNodeId ?? node.id;
    if (assertCurrent && !assertCurrent()) return { nodeId: node.id, logicalId: node.logicalId, status: "attention_required", error: "Selected seat changed before joined native proof; outcome needs inspection." };
    const identity = await rebindAndVerifyPaneIdentity({
      db: this.db,
      sessionRegistry: this.sessionRegistry,
      tmux: this.tmuxAdapter,
      nodeId: seatNodeId,
      sessionName,
      runtime: node.runtime ?? null,
      expectedResumeToken: resumeToken,
      requireExactResumeLineage: true,
      ...(assertCurrent ? { assertCurrent } : {}),
      ...(this.listProcesses ? { listProcesses: this.listProcesses } : {}),
    });
    const markManagedResumeAttention = () => {
      if (assertCurrent && !assertCurrent()) return;
      if (!managedClaudeResume || !sessionId) return;
      // The join awaits native observations. Only the exact launched row, still
      // current and running, owns this readiness write after those awaits.
      const current = this.db.prepare(
        "SELECT id, session_name, status FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
      ).get(seatNodeId) as { id: string; session_name: string; status: string } | undefined;
      if (current?.id === sessionId && current.session_name === sessionName && current.status === "running") {
        this.sessionRegistry.updateStartupStatus(sessionId, "attention_required");
      }
    };
    if (!identity.ok) {
      markManagedResumeAttention();
      return {
        nodeId: node.id,
        logicalId: node.logicalId,
        status: "attention_required",
        error: `Exact native session resumed, but joined restore proof is incomplete: ${identity.detail}. The resumed session was preserved; no replacement was started.`,
      };
    }
    if (assertCurrent && !assertCurrent()) return { nodeId: node.id, logicalId: node.logicalId, status: "attention_required", error: "Selected seat changed during joined native proof; outcome needs inspection." };
    // #1524 (b): the adapter proved the resume on one Codex process. The join observed later, after startup's awaits;
    // a different process (or none matched) there is not certified by that proof. No new read, wait or relaunch.
    if (node.runtime === "codex" && provenCodexProcess) {
      const joined = identity.nativeProcess;
      if (!joined || joined.pid !== provenCodexProcess.pid || joined.startedAt !== provenCodexProcess.startedAt) {
        const store = new SeatIdentityStore(this.db);
        const proof = store.getForNode(seatNodeId);
        if (proof) store.upsert({ ...proof, verdict: "mismatch", reason: "process_identity_mismatch" });
        return { nodeId: node.id, logicalId: node.logicalId, status: "attention_required",
          error: `Codex resume was proven on process ${provenCodexProcess.pid} (started ${provenCodexProcess.startedAt}), but the restore join verified ${joined ? `process ${joined.pid} (started ${joined.startedAt ?? "unknown"})` : "no matching Codex process"}. The session was preserved; nothing was restarted.` };
      }
    }
    // Legacy resume adapters do not write native metadata. Fill only the
    // launched row's empty token after proof; never overwrite a hook/operator.
    if ((node.runtime === "codex" || node.runtime === "claude-code") && sessionId && resumeToken) {
      const current = this.db.prepare("SELECT node_id, session_name, status, resume_token FROM sessions WHERE id = ?").get(sessionId) as
        { node_id: string; session_name: string; status: string; resume_token: string | null } | undefined;
      const sameSession = current?.node_id === seatNodeId && current.session_name === sessionName && current.status === "running";
      // Startup already retained the managed token. Recheck after the awaited
      // join; a hook/operator may have changed it meanwhile. Never backfill here.
      const retained = sameSession && (managedClaudeResume
        ? this.sessionRegistry.resumeTokenMatches(sessionId, "claude_id", resumeToken)
          // Claude continued the resumed conversation under a new id (its hook said so).
          || this.sessionRegistry.claudeResumeRotatedFrom(sessionId, resumeToken)
        : current.resume_token === resumeToken
          || (node.runtime === "claude-code" && this.sessionRegistry.claudeResumeRotatedFrom(sessionId, resumeToken))
          || (!current.resume_token && this.sessionRegistry.updateResumeToken(sessionId, node.runtime === "codex" ? "codex_id" : "claude_id", resumeToken, "scrape")));
      if (!retained) {
        markManagedResumeAttention();
        const store = new SeatIdentityStore(this.db);
        const proof = store.getForNode(seatNodeId);
        if (proof) store.upsert({ ...proof, verdict: "mismatch", reason: "process_identity_mismatch" });
        return { nodeId: node.id, logicalId: node.logicalId, status: "attention_required",
          error: "Native resume was observed but its current session metadata conflicts or could not be retained; session preserved." };
      }
    }
    if (forkReady && sessionId && identity.nativeProcess?.pid === forkReady.process.pid
      && identity.nativeProcess.startedAt === forkReady.process.startedAt
      && this.sessionRegistry.resumeTokenMatches(sessionId, "claude_id", forkReady.fork.resume_token)) {
      recordForkReopen(this.db, forkReady.fork, sessionId, forkReady.generation, "ready");
    }
    return { nodeId: node.id, logicalId: node.logicalId, status: "resumed" };
  }

  private launchedSessionMatchesSnapshotResume(
    sessionId: string,
    resumeType: string | null,
    resumeToken: string | null,
  ): boolean {
    if (!resumeType || !resumeToken) return false;
    const row = this.db.prepare("SELECT resume_type, resume_token FROM sessions WHERE id = ?").get(sessionId) as
      | { resume_type: string | null; resume_token: string | null }
      | undefined;
    if (!row?.resume_type || !row.resume_token) return false;
    return row.resume_type === resumeType && row.resume_token === resumeToken;
  }

  /**
   * OPR.0.4.8.3 Seam B — a restored seat's launch posture WITHOUT the in-memory RigSpec
   * (dev-guard restart-provenance ruling):
   *   1. Persisted node provenance (migration 057) is the primary source. For a CUSTOM
   *      attachment with readable provenance (declaringDir + the node's raw ref) the policy
   *      is REOPENED + re-derived (a custom surface:flag policy restores to full_bypass);
   *      an unreadable file degrades to the PERSISTED posture (still restart-stable).
   *   2. No provenance (e.g. organic claim/self-attach seats): the persisted RIG-level ref
   *      resolves — builtin refs resolve dirlessly; a custom rig ref without provenance
   *      degrades to the resolver's advisory floor (honest absence of a declaring dir).
   *   3. Nothing attached (or a resolution error) → EXPLICIT "floor" — the locked
   *      minimum-floor absence contract; never undefined/env-delegation for managed seats.
   */
  /** Pure, read-only policy resolution shared with selected startup review and node-inventory display. */
  resolveRestorePosture(nodeId: string, rigId: string): "floor" | "full_bypass" | "auto" {
    return resolvePersistedRestorePosture({
      getNodeProvenance: () => this.rigRepo.getNodePolicyProvenance(nodeId),
      getFallbackRigRef: () => this.rigRepo.getRigPermissionPolicy(rigId),
      getRigProvenance: () => this.rigRepo.getRigPolicyProvenance(rigId),
    }) as "floor" | "full_bypass" | "auto";
  }

  /** The live seat's current model: `rig seat set-model` saves it on the live node after the snapshot, and every
   *  managed resume reads it at call time, so an older snapshot can't bring back the model it replaced. Found by logical
   *  id, as effort's restore does; a seat with no live row, or no model on it, keeps the snapshot's, unless the live
   *  seat's model was cleared (`rig seat set-model --clear`) after the snapshot was taken. When that can't be read, the
   *  snapshot's model is kept as before, and a warning says so. */
  private liveModel(rigId: string, node: { logicalId: string; model?: string | null }, selectedNodeId?: string, snapshotId?: string,
    warnings?: string[]): string | null {
    const row = this.db.prepare(selectedNodeId
      ? "SELECT id, model FROM nodes WHERE id = ? AND rig_id = ? AND logical_id = ?"
      : "SELECT id, model FROM nodes WHERE rig_id = ? AND logical_id = ?")
      .get(...(selectedNodeId ? [selectedNodeId, rigId, node.logicalId] : [rigId, node.logicalId])) as
      { id: string; model: string | null } | undefined;
    if (row?.model != null) return row.model;
    if (!row || !node.model) return node.model ?? null;
    const cleared = this.modelClearedAfterSnapshot(row.id, snapshotId);
    if (cleared === true) return null;
    if (cleared !== false) {
      warnings?.push(`Restore: ${node.logicalId}: couldn't tell whether the seat's saved model was cleared after the snapshot (${cleared.unknown}), so it uses ${node.model} from the snapshot.`);
    }
    return node.model;
  }

  /** Whether this node's saved model was cleared (a node.model_changed event to null, from `rig seat set-model --clear`)
   *  at or after the snapshot was taken; why that can't be told, when it can't. The event and snapshot times are both
   *  SQLite's whole seconds, so a clear in the snapshot's own second counts: a snapshot that still holds a model was
   *  taken before it. */
  private modelClearedAfterSnapshot(nodeId: string, snapshotId: string | undefined): boolean | { unknown: string } {
    try {
      const snapshot = snapshotId ? this.db.prepare("SELECT created_at FROM snapshots WHERE id = ?").get(snapshotId) as { created_at: string } | undefined : undefined;
      if (!snapshot) return { unknown: "the snapshot's time isn't recorded" };
      const taken = parseSqliteUtcMs(snapshot.created_at);
      if (Number.isNaN(taken)) return { unknown: "the snapshot's time can't be read" };
      const changes = this.db.prepare("SELECT payload, created_at FROM events WHERE node_id = ? AND type = 'node.model_changed' ORDER BY seq")
        .all(nodeId) as Array<{ payload: string; created_at: string }>;
      return changes.some(change => parseSqliteUtcMs(change.created_at) >= taken && (JSON.parse(change.payload) as { to?: unknown }).to === null);
    } catch (error) {
      return { unknown: `its model changes couldn't be read: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  /** The live seat's current Codex profile: a setter change made after the snapshot is the newer choice, so an older
   *  snapshot can't bring back the profile it replaced. The seat is found by logical id, as effort's restore does; a
   *  seat with no live row keeps the snapshot's value. */
  private liveCodexProfile(rigId: string, node: { logicalId: string; codexConfigProfile?: string | null }, selectedNodeId?: string): string | null {
    const row = this.db.prepare(selectedNodeId
      ? "SELECT codex_config_profile FROM nodes WHERE id = ? AND rig_id = ? AND logical_id = ?"
      : "SELECT codex_config_profile FROM nodes WHERE rig_id = ? AND logical_id = ?")
      .get(...(selectedNodeId ? [selectedNodeId, rigId, node.logicalId] : [rigId, node.logicalId])) as
      { codex_config_profile: string | null } | undefined;
    return row ? row.codex_config_profile : node.codexConfigProfile ?? null;
  }

  private async attemptResume(
    nodeId: string,
    sessionName: string,
    resumeType: string,
    resumeToken: string | null,
    cwd: string,
    codexConfigProfile?: string | null,
    model?: string | null,
    // OPR.0.4.8.3 Seam B: the seat's restored launch posture (persisted provenance,
    // custom policies re-validated when readable). Absent = env decision.
    resolvedPosture?: "floor" | "full_bypass" | "auto",
    effort?: string | null,
    warnings?: string[],
    advisor?: string | null,
    beforeNative?: () => boolean,
    claudeExecutable?: string,
    claudeLaunch?: ClaudeContinuationLaunch,
    codexGuidance?: CodexGuidanceObservation,
    observeClaudeReopen = false,
    /** #3245: launch.claude_sideload as this restore read it (its launch's); absent is on. */
    claudeSideload?: boolean,
  ): Promise<
    | { kind: "resumed"; launchedProcess?: ClaudeLaunchedProcess; claudeReopenReady?: true }
    | { kind: "retry_fresh"; claudeReopenRejected?: true }
    | { kind: "failed"; message: string }
    | { kind: "attention_required"; message: string; evidence?: string }
  > {
    const launchGeneration = this.sessionRegistry.currentOccupantTenure(nodeId)?.generationUuid;
    const node = this.db.prepare("SELECT rig_id FROM nodes WHERE id = ?").get(nodeId) as { rig_id: string } | undefined;
    const nonInterruptive = node ? this.rigRepo.getRigNonInterruptive(node.rig_id) : false;
    let kernelAuthority = false;
    let teamPermissionDefault = false;
    let claudeNativeDefault = false;
    let claudePermissions: import("./claude-permission-rules.js").ClaudePermissionRules | undefined;
    let claudeAutoMode: import("./claude-auto-mode.js").ClaudeAutoModeChoice | undefined;
    let claudeDeniedMcpServers: import("./claude-denied-mcp-servers.js").ClaudeDeniedMcpServersChoice | undefined;
    let claudeMcp: ClaudeMcp | undefined;
    let launchWrapper: string[] | undefined;
    let codexPermissions: import("./codex-member-permissions.js").CodexMemberPermissions | undefined;
    let permissionMode: string | undefined;
    let automaticPermissionFallback: import("./native-permission-selection.js").AutomaticPermissionFallback | undefined;
    try {
      const runtime = this.claudeResume.canResume(resumeType, resumeToken) ? "claude-code"
        : this.codexResume.canResume(resumeType, resumeToken) ? "codex"
        : this.ompTuiResume?.canResume(resumeType, resumeToken) ? "omp-tui" : this.ompResume?.canResume(resumeType, resumeToken) ? "omp" : "pi";
      const override = new NativePermissionStore(this.db).launchOverride(nodeId, runtime);
      automaticPermissionFallback = override.automaticPermissionFallback;
      kernelAuthority = override.kernelAuthority === true;
      teamPermissionDefault = override.teamPermissionDefault === true;
      claudeNativeDefault = override.claudeNativeDefault === true;
      claudePermissions = override.claudePermissions;
      claudeAutoMode = override.claudeAutoMode;
      claudeDeniedMcpServers = override.claudeDeniedMcpServers;
      claudeMcp = runtime === "claude-code" ? readSeatClaudeMcp(this.db, nodeId) : undefined;
      launchWrapper = isLaunchWrapperRuntime(runtime) ? readSeatLaunchWrapper(this.db, nodeId) : undefined;
      codexPermissions = override.codexPermissions;
      resolvedPosture = override.launchPosture ?? resolvedPosture;
      permissionMode = override.permissionMode ?? (resolvedPosture === "auto" && runtime === "claude-code" ? "auto" : undefined);
    } catch (error) { return { kind: "failed", message: `Permission selection: ${(error as Error).message}` }; }
    const launchTail: [effort?: string | null, nonInterruptive?: boolean, kernelAuthority?: boolean, teamPermissionDefault?: boolean] = teamPermissionDefault
      ? [effort, nonInterruptive, false, true] : kernelAuthority
      ? [effort, nonInterruptive, true] : nonInterruptive ? [effort, true] : effort !== undefined ? [effort] : [];
    if (this.claudeResume.canResume(resumeType, resumeToken)) {
      // Advisor is Claude-specific; preserve the existing tail for other runtimes and unconfigured seats.
      const claudeTail: unknown[] = advisor
        ? [effort, nonInterruptive, kernelAuthority, teamPermissionDefault, advisor] : launchTail;
      // OPR.0.7.0.9: the seat's own launch additions follow the Advisor.
      const launch = nodeId ? seatLaunchAdditionsForLaunch(this.db, nodeId, claudeSideload !== false) : { missing: [] as string[], refused: [] as string[] };
      for (const file of launch.missing) warnings?.push(`${sessionName}: seat_launch_addition_missing: ${file} is not in this seat's storage; launched without it`);
      for (const reason of launch.refused) warnings?.push(`${sessionName}: seat_launch_addition_refused: ${reason}; launched without it`);
      const tail: unknown[] = claudePermissions !== undefined
        ? [...claudeTail, ...Array(5 - claudeTail.length).fill(undefined), launch.additions, claudePermissions]
        : launch.additions ? [...claudeTail, ...Array(5 - claudeTail.length).fill(undefined), launch.additions] : claudeTail;
      const guardedTail = beforeNative || claudeExecutable ? [...tail, ...Array(Math.max(0, 7 - tail.length)).fill(undefined), beforeNative,
        ...(claudeExecutable ? [claudeExecutable] : [])] : tail;
      const mcpTail = claudeMcp === undefined ? guardedTail : [...guardedTail, ...Array(Math.max(0, 9 - guardedTail.length)).fill(undefined), claudeMcp];
      const wrapperTail = launchWrapper?.length ? [...mcpTail, ...Array(Math.max(0, 10 - mcpTail.length)).fill(undefined), launchWrapper] : mcpTail;
      const continuationTail = claudeLaunch ? [...wrapperTail, ...Array(Math.max(0, 11 - wrapperTail.length)).fill(undefined), claudeLaunch] : wrapperTail;
      const wrappedTail = claudeAutoMode !== undefined ? [...continuationTail, ...Array(Math.max(0, 12 - continuationTail.length)).fill(undefined), claudeAutoMode] : continuationTail;
      if (beforeNative && !beforeNative()) return { kind: "attention_required", message: "The selected seat, settings or history changed during native preparation; resume was not dispatched." };
      // Keep the reserved generation in its final positional slot even when optional restore inputs are absent.
      const generationTail = launchGeneration === undefined && !observeClaudeReopen ? wrappedTail : [
        ...wrappedTail,
        ...Array(Math.max(0, 13 - wrappedTail.length)).fill(undefined),
        launchGeneration,
        ...(observeClaudeReopen ? [true] : []),
      ];
      // A seat on Claude's own mode resumes without a permission flag, as it launched (native-permission-store), and OpenRig's
      // new-team Auto default carries its fallback. Their slots follow the reopen observation (14) and the script (15) that the
      // resume signature carries before them: the native default at 16, the fallback at 17.
      const nativeTail = claudeNativeDefault || automaticPermissionFallback
        ? [...generationTail, ...Array(Math.max(0, 16 - generationTail.length)).fill(undefined), claudeNativeDefault ? true : undefined,
          ...(automaticPermissionFallback ? [automaticPermissionFallback] : [])]
        : generationTail;
      // #3245: only a launch with the setting off says so, so an ordinary resume's arguments stay as they were. Its slot
      // follows the native default (16) and the fallback (17): 18.
      const resumeTail = claudeSideload === false
        ? [...nativeTail, ...Array(Math.max(0, 18 - nativeTail.length)).fill(undefined), false] : nativeTail;
      // The denied MCP servers follow launch.claude_sideload (18): 19.
      const deniedTail = claudeDeniedMcpServers === undefined ? resumeTail
        : [...resumeTail, ...Array(Math.max(0, 19 - resumeTail.length)).fill(undefined), claudeDeniedMcpServers];
      const result = await this.claudeResume.resume(sessionName, resumeType, resumeToken, cwd, resolvedPosture, model, permissionMode, nodeId,
        ...(deniedTail as [...typeof launchTail, advisor?: string, launchAdditions?: SeatLaunchAdditions, claudePermissions?: import("./claude-permission-rules.js").ClaudePermissionRules, beforeNativeDispatch?: () => boolean, executable?: string, claudeMcp?: ClaudeMcp, launchWrapper?: readonly string[], continuation?: ClaudeContinuationLaunch, claudeAutoMode?: import("./claude-auto-mode.js").ClaudeAutoModeChoice, occupantGeneration?: string, observeClaudeReopen?: boolean, script?: string, claudeNativeDefault?: boolean, automaticPermissionFallback?: import("./native-permission-selection.js").AutomaticPermissionFallback, claudeSideload?: boolean, claudeDeniedMcpServers?: import("./claude-denied-mcp-servers.js").ClaudeDeniedMcpServersChoice]));
      if (result.ok) {
        // OPR.0.7.0.9: the resumed conversation's own start, as on the pod-aware path.
        const promptNote = launch.additions?.appendSystemPromptFile && nodeId && resumeToken ? systemPromptPendingNoteForNode(this.db, nodeId, resumeToken) : undefined;
        if (promptNote) warnings?.push(`${sessionName}: ${promptNote}`);
        const notice = nonInterruptiveNotice("claude-code", { nonInterruptive, launchPosture: resolvedPosture, permissionMode });
        if (notice) warnings?.push(`${sessionName}: ${notice}`);
        const planNote = planModelAliasNotice("claude-code", { model, permissionMode }, sessionName);
        if (planNote) warnings?.push(`${sessionName}: ${planNote}`);
        for (const note of result.warnings ?? []) warnings?.push(`${sessionName}: ${note}`);
        if (result.appliedLaunch && launchGeneration) this.appliedLaunchStore.recordGeneration(launchGeneration, result.appliedLaunch);
        return { kind: "resumed", ...(result.launchedProcess ? { launchedProcess: result.launchedProcess } : {}),
          ...(result.claudeReopenReady ? { claudeReopenReady: true } : {}) };
      }
      if (result.code === "retry_fresh") return { kind: "retry_fresh",
        ...(result.claudeReopenRejected ? { claudeReopenRejected: true } : {}) };
      // L3: surface attention_required from the Claude probe (resume-selection prompt).
      if (result.code === "attention_required") {
        // The launch is retained, so its notes still describe the process that runs.
        const retained = result as Extract<import("../adapters/claude-resume.js").ResumeResult, { code: "attention_required" }>;
        if (retained.appliedLaunch && launchGeneration) this.appliedLaunchStore.recordGeneration(launchGeneration, retained.appliedLaunch);
        for (const note of (result as { warnings?: string[] }).warnings ?? []) warnings?.push(`${sessionName}: ${note}`);
        return {
          kind: "attention_required",
          message: result.message,
          evidence: (result as { evidence?: string }).evidence,
          ...(retained.resumeUnproven ? { resumeUnproven: true as const } : {}),
        };
      }
      return { kind: "failed", message: result.message };
    }

    if (this.codexResume.canResume(resumeType, resumeToken)) {
      // A seat with its own CODEX_HOME resumes the conversation that home holds, and a seat's envelope follows that home in
      // the tail; with neither the call is unchanged.
      const seatRuntime = seatRuntimeHome(this.db, nodeId, "codex");
      const seatHome = seatRuntime.home;
      const codexTail: unknown[] = seatHome || codexPermissions !== undefined
        ? [...launchTail, ...Array(4 - launchTail.length).fill(undefined), seatHome, ...(codexPermissions !== undefined ? [codexPermissions] : [])]
        : launchTail;
      const guardedCodexTail = beforeNative ? [...codexTail, ...Array(Math.max(0, 6 - codexTail.length)).fill(undefined), beforeNative] : codexTail;
      const wrappedCodexTail = launchWrapper?.length
        ? [...guardedCodexTail, ...Array(Math.max(0, 7 - guardedCodexTail.length)).fill(undefined), launchWrapper]
        : guardedCodexTail;
      // The seat's node last, after the guidance observation, as the Claude call above passes a node: the launch checks the
      // session's identity and applies the seat's account home with its provider-key clearing.
      // #3703 r3: the account home this restore read goes last, so the launch runs on the home the resume prepared for, even
      // when the seat's selection is recorded again while that preparation awaits.
      const nodeCodexTail = [...wrappedCodexTail, ...Array(Math.max(0, 8 - wrappedCodexTail.length)).fill(undefined), codexGuidance, nodeId,
        ...(seatRuntime.source === "account-switch" && seatHome ? [seatHome] : [])];
      if (beforeNative && !beforeNative()) return { kind: "attention_required", message: "The selected seat, settings or history changed during native preparation; resume was not dispatched." };
      const result = await this.codexResume.resume(sessionName, resumeType, resumeToken, cwd, codexConfigProfile, resolvedPosture, model,
        ...(nodeCodexTail as [...typeof launchTail, seatCodexHome?: string, codexPermissions?: import("./codex-member-permissions.js").CodexMemberPermissions, beforeNativeDispatch?: () => boolean, launchWrapper?: readonly string[], codexGuidance?: CodexGuidanceObservation, nodeId?: string, accountHome?: string]));
      // The resume's own launch notes (a policy not verified, the conversation plugin) reach the restore's warnings.
      for (const note of (result as { warnings?: string[] }).warnings ?? []) warnings?.push(`${sessionName}: ${note}`);
      if (result.ok) {
        const notice = nonInterruptiveNotice("codex", { nonInterruptive, launchPosture: codexPermissions ? undefined : resolvedPosture, permissionMode });
        if (notice) warnings?.push(`${sessionName}: ${notice}`);
        if (result.appliedLaunch && launchGeneration) this.appliedLaunchStore.recordGeneration(launchGeneration, result.appliedLaunch);
        return { kind: "resumed" };
      }
      if (result.code === "retry_fresh") return { kind: "retry_fresh" };
      // Codex auth-refusal: stored OAuth token can no longer be refreshed.
      // Recoverable — operator runs `codex login` and the seat continues.
      // Per-node mapping at lines 725-735 emits `status: "attention_required"`
      // with `attentionEvidence` for both runtimes; no further wiring needed.
      if (result.code === "attention_required") {
        return {
          kind: "attention_required",
          message: result.message,
          evidence: (result as { evidence?: string }).evidence,
        };
      }
      return { kind: "failed", message: result.message };
    }

    // OPR.0.4.6.PI1 FR-6 — honest session-file continuation. A missing
    // session file returns retry_fresh, which the caller maps to the
    // awaiting-decision stop-and-ask — never a silent fresh start (BR-6).
    if (this.piResume?.canResume(resumeType, resumeToken)) {
      const result = await this.piResume.resume(
        sessionName,
        resumeType,
        resumeToken,
        cwd,
        model,
        resolvedPosture,
        effort,
        ...(launchWrapper?.length ? ([launchWrapper] as const) : []),
      );
      if (result.ok) {
        for (const note of result.warnings ?? []) warnings?.push(`${sessionName}: ${note}`);
        if (result.appliedLaunch && launchGeneration) this.appliedLaunchStore.recordGeneration(launchGeneration, result.appliedLaunch);
        return { kind: "resumed" };
      }
      if (result.code === "retry_fresh") return { kind: "retry_fresh" };
      if (result.code === "attention_required") {
        return {
          kind: "attention_required",
          message: result.message,
          evidence: (result as { evidence?: string }).evidence,
        };
      }
      return { kind: "failed", message: result.message };
    }
    const ompResume = this.ompTuiResume?.canResume(resumeType, resumeToken) ? this.ompTuiResume : this.ompResume;
    if (ompResume?.canResume(resumeType, resumeToken)) {
      const result = ompResume === this.ompTuiResume
        ? await this.ompTuiResume.resume(sessionName, resumeType, resumeToken, cwd, model, resolvedPosture, effort, launchWrapper)
        : await ompResume.resume(sessionName, resumeType, resumeToken, cwd, model, resolvedPosture, effort);
      if (result.ok) {
        for (const note of result.warnings ?? []) warnings?.push(`${sessionName}: ${note}`);
        if (result.appliedLaunch && launchGeneration) this.appliedLaunchStore.recordGeneration(launchGeneration, result.appliedLaunch);
        return { kind: "resumed" };
      }
      if (result.code === "retry_fresh") return { kind: "retry_fresh" };
      if (result.code === "attention_required") {
        return { kind: "attention_required", message: result.message, evidence: (result as { evidence?: string }).evidence };
      }
      return { kind: "failed", message: result.message };
    }


    return { kind: "failed", message: "No resume adapter available for this runtime/token combination." };
  }

  /**
   * L3 Decision 3: runtime-truth reconciliation. Given a node whose original
   * `restoreOutcome` was `failed` or `attention_required`, examine current
   * runtime state. If ALL four visible-evidence preconditions hold, append
   * `restore.outcome_reconciled` so the node's effective post-reconciliation
   * outcome becomes `operator_recovered`. Never mutates or deletes the
   * original failure event; never produces `ready`.
   *
   * Returns `{ ok: true, attemptId, from, to, evidence }` on upgrade, or
   * `{ ok: false, code, detail }` describing exactly which precondition
   * failed (or "no_attempt" / "outcome_not_upgradable" when there is nothing
   * to reconcile).
   */
  async reconcileNodeRuntimeTruth(
    rigId: string,
    nodeId: string,
    adapters?: Record<string, import("./runtime-adapter.js").RuntimeAdapter>,
  ): Promise<ReconcileNodeResult> {
    // Locate the node's latest restore attempt and its outcome there. If the
    // outcome is not failed or attention_required, there is nothing to upgrade.
    const attempt = this.currentRestoreAttempt(rigId, nodeId);
    if (!attempt) {
      return { ok: false, code: "no_attempt", detail: "No restore.started or restore.subset_completed event recorded for this rig." };
    }
    const attemptId = attempt.attemptId;
    const nodeStatus = attempt.status;
    if (!nodeStatus) {
      return { ok: false, code: "node_not_found", detail: `Node ${nodeId} has no record in its latest restore attempt for rig ${rigId}.` };
    }
    if (nodeStatus !== "failed" && nodeStatus !== "attention_required") {
      return { ok: false, code: "outcome_not_upgradable", detail: `Reconciliation only upgrades failed or attention_required; current outcome is ${nodeStatus}.` };
    }
    const fromStatus: "failed" | "attention_required" = nodeStatus;

    const priorReconciliation = this.db.prepare(
      "SELECT payload FROM events WHERE rig_id = ? AND node_id = ? AND type = 'restore.outcome_reconciled' AND json_extract(payload, '$.attemptId') = ? ORDER BY seq DESC LIMIT 1",
    ).get(rigId, nodeId, attemptId) as { payload: string } | undefined;
    if (priorReconciliation) {
      try {
        const prior = JSON.parse(priorReconciliation.payload) as Extract<import("./types.js").RigEvent, { type: "restore.outcome_reconciled" }>;
        if ("tmux" in prior.evidence) {
          return { ok: true, attemptId, from: prior.from, to: "operator_recovered", evidence: prior.evidence };
        }
      } catch {
        // A malformed prior row is not positive evidence; continue to the live proof.
      }
    }

    // Resolve canonical session name for this node so we can probe tmux/pane.
    const bindingRow = this.db.prepare(
      "SELECT tmux_session FROM bindings WHERE node_id = ?"
    ).get(nodeId) as { tmux_session: string | null } | undefined;
    const sessionName = bindingRow?.tmux_session ?? null;
    if (!sessionName) {
      return { ok: false, code: "tmux_session_missing", detail: "No tmux session bound for this node." };
    }

    const sessRow = this.db.prepare(
      "SELECT session_name, resume_type, resume_token, resume_provenance, resume_rotated_from, resume_rotated_process, resume_launch_process FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
    ).get(nodeId) as { session_name: string; resume_type: string | null; resume_token: string | null; resume_provenance: string | null; resume_rotated_from: string | null; resume_rotated_process: string | null; resume_launch_process: string | null } | undefined;
    if (!sessRow || sessRow.session_name !== sessionName) {
      return { ok: false, code: "binding_mismatch", detail: `Canonical binding ${sessionName} does not match the latest session row.` };
    }
    const expectedResumeToken = sessRow.resume_token;
    // The one alternative argv may carry: the token OpenRig launched this row to resume, when the
    // first hook after that launch recorded Claude continuing it as the stored token (#1077), and
    // only in the process that sent that hook.
    const rotation = sessRow.resume_type === "claude_id" ? claudeResumeRotation(sessRow) : null;
    if (!expectedResumeToken) {
      return { ok: false, code: "resume_token_not_used", detail: "No resume token recorded on the latest session row." };
    }

    // Precondition #1: tmux session exists.
    let alive = false;
    try {
      alive = await this.tmuxAdapter.hasSession(sessionName);
    } catch {
      // L1 fail-closed: ambiguous probe failure stays as not-alive for the
      // reconciler. Original failure event remains untouched.
      alive = false;
    }
    if (!alive) {
      return { ok: false, code: "tmux_session_missing", detail: `Tmux session ${sessionName} is not currently alive.` };
    }

    // Resolve runtime and prove exact native-token process lineage. Executable
    // basename alone is never sufficient for no-input recovery.
    const nodeRow = this.db.prepare(
      "SELECT runtime FROM nodes WHERE id = ?"
    ).get(nodeId) as { runtime: string | null } | undefined;
    const runtime = nodeRow?.runtime ?? null;
    // The same currentness guard applies to native and adapter proofs. Adapters can check it before writing identity.
    const assertCurrent = () => {
      const latestAttempt = this.currentRestoreAttempt(rigId, nodeId);
      const latestBinding = this.db.prepare(
        "SELECT tmux_session FROM bindings WHERE node_id = ?"
      ).get(nodeId) as { tmux_session: string | null } | undefined;
      const latestSession = this.db.prepare(
        "SELECT session_name, resume_token FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
      ).get(nodeId) as { session_name: string; resume_token: string | null } | undefined;
      return latestAttempt?.attemptId === attemptId && latestBinding?.tmux_session === sessionName
        && latestSession?.session_name === sessionName && latestSession.resume_token === expectedResumeToken;
    };
    const adapter = runtime ? adapters?.[runtime] : undefined;
    let proof: import("./runtime-recovery.js").RecoveryVerificationResult;
    if (adapter?.verifyRecovery) {
      proof = await adapter.verifyRecovery({
        db: this.db, sessionRegistry: this.sessionRegistry, tmux: this.tmuxAdapter,
        nodeId, sessionName, expectedResumeToken, resumeType: sessRow.resume_type, rotation, assertCurrent,
        ...(this.listProcesses ? { listProcesses: this.listProcesses } : {}),
      });
    } else {
      // One exact-lineage check per process, accepting the stored token or the recorded rotation.
      const identity = await rebindAndVerifyPaneIdentity({
        db: this.db,
        sessionRegistry: this.sessionRegistry,
        tmux: this.tmuxAdapter,
        nodeId,
        sessionName,
        runtime,
        expectedResumeToken,
        requireExactResumeLineage: true,
        resumeRotation: rotation,
        ...(this.listProcesses ? { listProcesses: this.listProcesses } : {}),
      });
      if (!identity.ok) {
        return { ok: false, code: "process_lineage_mismatch", detail: identity.detail };
      }
      const paneCommand = await this.tmuxAdapter.getPaneCommand(identity.pane);
      const paneContent = (await this.tmuxAdapter.capturePaneContent(identity.pane, 40)) ?? "";
      const claudeResumeIdentityVerified = runtime === "claude-code" && !!await verifyClaudePaneProcess({
        target: identity.pane,
        tmux: this.tmuxAdapter,
        expectedToken: expectedResumeToken,
        rotation,
        requireResume: true,
        ...(this.listProcesses ? { listProcesses: this.listProcesses } : {}),
      });
      const probe = assessNativeResumeProbe({
        runtime,
        paneCommand,
        paneContent,
        // Headerless readiness requires the same stable foreground/argv proof
        // as the resume adapter; a token-bearing descendant alone is insufficient.
        ...(runtime === "claude-code" ? { claudeResumeIdentityVerified } : {}),
        ...(runtime === "codex" ? { codexProcessVerified: true } : {}),
      });
      const fgProcess = runtime === "claude-code" ? "claude" as const : runtime === "codex" ? "codex" as const : null;
      if (!fgProcess) {
        return { ok: false, code: "fg_process_not_runtime", detail: `Node runtime is ${runtime ?? "unknown"}, not claude/codex.` };
      }

      // Precondition #4: pane is at a usable/idle state — explicitly NOT a
      // resume-selection prompt and not the "returned to shell" failure mode.
      if (probe.status !== "resumed") {
        const evidence = await resumeProbeEvidence(probe, paneContent, this.tmuxAdapter, identity.pane);
        // The label reads as a shell, but the runtime's lineage was just proven in this pane: name a shell only for a proven idle one.
        if (probe.code === "returned_to_shell" && !await verifyPaneIdleShell({ target: identity.pane, tmux: this.tmuxAdapter,
          ...(this.listProcesses ? { listProcesses: this.listProcesses } : {}) })) {
          return { ok: false, code: "pane_not_usable", probe: evidence, attemptId, detail: "Pane is not shown to be resumed: its command reads as a shell, but it is not a proven idle shell (the runtime may be starting or showing a dialog); reconciliation requires resumed." };
        }
        return { ok: false, code: "pane_not_usable", probe: evidence, attemptId, detail: `Pane state is ${probe.status} (${probe.code}); reconciliation requires resumed.` };
      }
      proof = { ok: true, evidence: { tmux: true, fgProcess, resumeTokenUsed: true, paneState: "usable" } };
    }

    // The checks above awaited native reads. A restore or subset launch recorded since, or a changed binding or expected
    // token, makes this proof one for an older subject, so it can't settle the current outcome. Check before adapter failures too.
    if (!assertCurrent()) {
      return { ok: false, code: "proof_superseded", attemptId, detail: "A newer restore attempt, binding or resume token was recorded while the live seat was checked, so this proof doesn't settle the current outcome." };
    }
    if (!proof.ok) return { ...proof, attemptId };

    const evidence = proof.evidence;
    // A check that overlapped this one may have settled the attempt already: one receipt is enough.
    const settledMeanwhile = !priorReconciliation && this.db.prepare(
      "SELECT 1 FROM events WHERE rig_id = ? AND node_id = ? AND type = 'restore.outcome_reconciled' AND json_extract(payload, '$.attemptId') = ? LIMIT 1",
    ).get(rigId, nodeId, attemptId);
    // All four preconditions hold. Append (never mutate) the audit event.
    if (!settledMeanwhile) {
      this.eventBus.emit({ type: "restore.outcome_reconciled", rigId, nodeId, attemptId, from: fromStatus, to: "operator_recovered", evidence });
    }

    return { ok: true, attemptId, from: fromStatus, to: "operator_recovered", evidence };
  }

  /** A node's latest restore attempt and its outcome there (null when that attempt has no record of it). A full restore's
   *  attempt is its `restore.started`, with the outcome in the `restore.completed` after it. A subset launch
   *  (`rig launch --seats`) records only its `restore.subset_completed`, which is its attempt; a later one that names the
   *  node is the node's latest attempt. A full restore that only left the node in place (its session live, no outcome for it)
   *  isn't the node's attempt: the one before it stays the node's latest, so that outcome can still be recovered. */
  private currentRestoreAttempt(rigId: string, nodeId: string): { attemptId: number; status: RestoreNodeResult["status"] | null; resumeUnproven?: boolean } | null {
    let unproven = false;
    const nodeStatusIn = (payload: string): RestoreNodeResult["status"] | null => {
      try {
        const node = (JSON.parse(payload) as { result: RestoreResult }).result?.nodes?.find((n) => n.nodeId === nodeId);
        unproven = node?.resumeUnproven === true;
        return node?.status ?? null;
      } catch {
        return null; // payload corruption — treat as no node record found
      }
    };
    const onlyLeftInPlace = (payload: string): boolean => {
      try {
        const result = (JSON.parse(payload) as { result: RestoreResult }).result;
        return !result?.nodes?.some((n) => n.nodeId === nodeId) && (result?.leftInPlace ?? []).some((seat) => seat.nodeId === nodeId);
      } catch { return false; }
    };
    const starts = this.db.prepare(
      "SELECT seq FROM events WHERE rig_id = ? AND type = 'restore.started' ORDER BY seq DESC",
    ).all(rigId) as Array<{ seq: number }>;
    // Newest first: each full attempt with the subset launches after it, up to the attempt after it (`before`).
    let before = Number.MAX_SAFE_INTEGER;
    for (const started of [...starts, null]) {
      const subsets = this.db.prepare(
        "SELECT seq, payload FROM events WHERE rig_id = ? AND type = 'restore.subset_completed' AND seq > ? AND seq < ? ORDER BY seq DESC",
      ).all(rigId, started?.seq ?? 0, before) as Array<{ seq: number; payload: string }>;
      for (const subset of subsets) {
        const status = nodeStatusIn(subset.payload);
        if (status) return { attemptId: subset.seq, status, resumeUnproven: unproven };
      }
      if (!started) return null;
      const completed = this.db.prepare(
        "SELECT payload FROM events WHERE rig_id = ? AND type = 'restore.completed' AND seq > ? AND seq < ? ORDER BY seq DESC LIMIT 1",
      ).get(rigId, started.seq, before) as { payload: string } | undefined;
      if (completed && onlyLeftInPlace(completed.payload)) { before = started.seq; continue; }
      unproven = false;
      const status = completed ? nodeStatusIn(completed.payload) : null;
      return { attemptId: started.seq, status, resumeUnproven: unproven };
    }
    return null;
  }

  /** #4443: a later proof of a kept resume that couldn't be proven at launch. Called when a reader of live state (the
   *  resume metadata refresher) stamps the session `resumable` for its stored token. It settles the node's latest restore
   *  attempt only when all of these hold, and otherwise changes nothing:
   *  - that attempt left the node `attention_required` with `resumeUnproven` (no gate, no proof of another conversation);
   *  - the session is the node's current one, running, and its harness launch recorded the same mark for the token it
   *    asked for, which is still the session's token;
   *  - the attempt isn't reconciled already;
   *  - the proof was read from this launch's own process (`process`, as the reader saw it): the process the launch recorded
   *    (`resume_launch_process`, for this token) when it recorded one; otherwise one that started after the session was
   *    registered and either no later than the launch's own failure record or under the pane's own shell that was already
   *    running at that record (isLaunchProcess), so a process that took the pane over later isn't it.
   *  It records `restore.outcome_reconciled` to `resumed` (source `later_proof`; not an operator recovery) and, when the
   *  session's startup still reads attention, clears it with `seat.attention_cleared`. Returns whether it settled. */
  settleUnprovenResume(sessionId: string, process: { pid?: number; startedAt: string; shellStartedAt?: string; token?: string }): boolean {
    try {
      const pending = this.unprovenLaunch(sessionId);
      if (!pending) return false;
      const { session, failedAt, token, attemptId } = pending;
      // The conversation read from the process must be the launch's requested one. The stored token can change while the
      // proof's read is in flight, so it alone never stands in for what the process showed; a proof that names none settles nothing.
      if (process.token?.trim() !== token) return false;
      if (!this.isLaunchProcess(process, session, failedAt, token)) return false;
      this.eventBus.emit({ type: "restore.outcome_reconciled", rigId: session.rig_id, nodeId: session.node_id, attemptId,
        from: "attention_required", to: "resumed", evidence: { source: "later_proof", kind: "resumable_stamp" } });
      if (session.startup_status === "attention_required") {
        this.sessionRegistry.updateStartupStatus(session.id, "ready", new Date().toISOString());
        this.eventBus.emit({ type: "seat.attention_cleared", rigId: session.rig_id, nodeId: session.node_id, sessionName: session.session_name,
          from: "attention_required", to: "ready", clearedBy: "evidence", evidence: { kind: "later_proof", state: "resumable" }, previousError: null });
      }
      return true;
    } catch { return false; }
  }

  /** Whether this session has an unproven launch a later proof could settle (every settleUnprovenResume condition but the
   *  proof's process). The refresher asks it before the fresh reads a settle needs. Unreadable is no. */
  unprovenResumePending(sessionId: string): boolean {
    try { return this.unprovenLaunch(sessionId) !== null; } catch { return false; }
  }

  /** The settle's database conditions (settleUnprovenResume), read once: the session, its launch's failure time and token,
   *  and the restore attempt it would settle. Null when any doesn't hold. */
  private unprovenLaunch(sessionId: string): { session: { id: string; node_id: string; session_name: string; startup_status: string | null;
    created_at: string; resume_launch_process: string | null; rig_id: string }; failedAt: string; token: string; attemptId: number } | null {
    const session = this.db.prepare(
      `SELECT s.id, s.node_id, s.session_name, s.status, s.startup_status, s.resume_token, s.created_at, s.resume_launch_process, n.rig_id
        FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE s.id = ?`,
    ).get(sessionId) as { id: string; node_id: string; session_name: string; status: string; startup_status: string | null;
      resume_token: string | null; created_at: string; resume_launch_process: string | null; rig_id: string } | undefined;
    const token = session?.resume_token?.trim();
    if (!session || session.status !== "running" || !token) return null;
    const latest = this.sessionRegistry.getSessionsForNodes(session.rig_id, [session.node_id])
      .reduce<Session | null>((newest, row) => !newest || row.id > newest.id ? row : newest, null);
    if (latest?.id !== session.id) return null;
    const failed = this.db.prepare(
      "SELECT payload, created_at FROM events WHERE node_id = ? AND type = 'node.startup_failed' AND json_extract(payload, '$.sessionId') = ? AND json_extract(payload, '$.stage') = 'harness_launch' ORDER BY seq DESC LIMIT 1",
    ).get(session.node_id, session.id) as { payload: string; created_at: string } | undefined;
    const marked = failed ? JSON.parse(failed.payload) as { resumeUnproven?: unknown; requestedResumeToken?: unknown } : undefined;
    if (!failed || marked?.resumeUnproven !== true || typeof marked.requestedResumeToken !== "string" || marked.requestedResumeToken.trim() !== token) return null;
    const attempt = this.currentRestoreAttempt(session.rig_id, session.node_id);
    if (!attempt || attempt.status !== "attention_required" || attempt.resumeUnproven !== true) return null;
    const already = this.db.prepare(
      "SELECT 1 FROM events WHERE rig_id = ? AND node_id = ? AND type = 'restore.outcome_reconciled' AND json_extract(payload, '$.attemptId') = ? LIMIT 1",
    ).get(session.rig_id, session.node_id, attempt.attemptId);
    if (already) return null;
    return { session, failedAt: failed.created_at, token, attemptId: attempt.attemptId };
  }

  /** Whether a proof's process is this launch's own (settleUnprovenResume). Times are compared to the second: `ps` reports
   *  a start to the second, and SQLite records an event to the second.
   *  - A launch that recorded its process (resume_launch_process, for this token; Claude's launch writes it) must be that
   *    process: the same start time and the same pid. A proof without a pid doesn't match a record with one.
   *  - Otherwise (Codex records none for an unproven launch) the process started after the session was registered, and
   *    either no later than the launch's own failure record, or under the pane's own shell that was already running at that
   *    record: a launch kept while it was still starting can start its runtime after the record, in the shell it was kept
   *    in. A pane's shell is its first process and lives as long as the pane, so that shell is the launch's. */
  private isLaunchProcess(process: { pid?: number; startedAt: string; shellStartedAt?: string },
    session: { created_at: string; resume_launch_process: string | null }, failedAt: string, token: string): boolean {
    const started = Date.parse(process.startedAt);
    if (Number.isNaN(started)) return false;
    let launched: { token?: unknown; pid?: unknown; startedAt?: unknown } | null = null;
    try { launched = session.resume_launch_process ? JSON.parse(session.resume_launch_process) : null; } catch { return false; }
    if (launched && launched.token === token && typeof launched.startedAt === "string") {
      if (Date.parse(launched.startedAt) !== started) return false;
      return launched.pid === undefined || (process.pid !== undefined && launched.pid === process.pid);
    }
    const utc = (at: string) => Date.parse(`${at.replace(" ", "T")}Z`);
    const registered = utc(session.created_at), failed = utc(failedAt);
    if (Number.isNaN(registered) || Number.isNaN(failed) || started < registered - 1000) return false;
    if (started <= failed + 1000) return true;
    const shell = process.shellStartedAt ? Date.parse(process.shellStartedAt) : Number.NaN;
    return !Number.isNaN(shell) && shell <= failed + 1000;
  }

  private writeCheckpointFile(cwd: string, sessionName: string, checkpoint: Checkpoint): boolean {
    try {
      const filePath = join(cwd, checkpointFileName(sessionName));
      const content = [
        "# OpenRig Checkpoint",
        "",
        `## Summary`,
        checkpoint.summary,
        "",
        checkpoint.currentTask ? `## Current Task\n${checkpoint.currentTask}\n` : "",
        checkpoint.nextStep ? `## Next Step\n${checkpoint.nextStep}\n` : "",
        checkpoint.blockedOn ? `## Blocked On\n${checkpoint.blockedOn}\n` : "",
        checkpoint.keyArtifacts.length > 0
          ? `## Key Artifacts\n${checkpoint.keyArtifacts.map((a) => `- ${a}`).join("\n")}\n`
          : "",
      ]
        .filter(Boolean)
        .join("\n");

      writeFileSync(filePath, content, "utf-8");
      return true;
    } catch {
      return false;
    }
  }
}

/** The seat records the shared-conversation report names, observed once per restore (#3250). inventory null: it could
 *  not be read (unavailable says why); [] when nothing this restore resumes holds a recorded conversation. */
interface ConversationRecords {
  currentStatuses: Record<string, string | null>;
  attachedLogicalIds: string[];
  inventory: NodeInventoryEntry[] | null;
  unavailable?: string;
}

interface PlanEntry {
  node: NodeWithBinding;
}
