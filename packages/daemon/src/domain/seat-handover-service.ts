import { contextSampleOwnership } from "./context-sample-ownership.js";
import { z } from "zod";
import { DeliveryGuardError } from "./seat-delivery-guard.js";
import type { CodexPermissionEnvelope, CodexPermissionContinuity, CodexRebuildPermissions } from "./codex-rebuild-permissions.js";
import { parseSqliteUtcMs } from "./sqlite-time.js";
import { lstartToMinTs } from "./codex-thread-id.js";
import type Database from "better-sqlite3";
import { readSeatEffort } from "./seat-effort.js";
import { NativePermissionStore } from "./native-permission-store.js";
import { readSeatClaudeMcp, type ClaudeMcp } from "./claude-mcp.js";
import { isLaunchWrapperRuntime, readSeatLaunchWrapper } from "./launch-wrapper.js";
import { ulid } from "ulid";
import type { RigRepository } from "./rig-repository.js";
import { SessionAddressConflict, savedSessionName, type SessionRegistry } from "./session-registry.js";
import type { DiscoveryRepository } from "./discovery-repository.js";
import type { EventBus } from "./event-bus.js";
import { ActivityGrantStore } from "./activity-grants.js";
import type { TmuxAdapter } from "../adapters/tmux.js";
import { shellQuote } from "../adapters/shell-quote.js";
import type { TmuxOptionDefaultsApplier } from "./tmux-option-defaults.js";
import { SeatStatusService, type SeatStatus, type SeatStatusResult } from "./seat-status-service.js";
import { declaredCapabilities } from "./connection-contract.js";
import { SeatHandoverPlanner, parseHandoverSource, SEAT_HANDOVER_SOURCE_CAPABILITIES, type SeatHandoverPlan, type SeatHandoverSource } from "./seat-handover-planner.js";
import { discoverClaudeConversationRecords, discoverResumeToken } from "./agent-images/resume-token-discovery.js";
import { resolveRebuildArtifacts } from "./session-source-rebuild-resolver.js";
import { SEAT_FOLDER_ENV_NAMES, recordSeatFolderEnvInSession, seatFolderEnvWarning } from "./seat-launch-environment.js";
import { PACKET_PREDATES_RECAP_HINT, type RebuildPrimingChain, type RebuildPredecessorIdentity } from "./rebuild-priming-chain.js";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, sep } from "node:path";
import { keptGuidanceSeatLine, lstatLinkInfo, putBackSeatGuidance, readNodeStartupSnapshot, seatStartupTextFiles, type SeatStartupTextFile } from "./restore-guidance.js";
import { managedBlockRecords } from "./managed-block-records.js";
import { readFootprintAnswer } from "./footprint-choice.js";
import { SettingsStore } from "./user-settings/settings-store.js";
import { SuccessorSessionLauncher } from "./successor-session-launcher.js";
import { claudeForkStorage } from "./claude-fork-reopen.js";
import { findClaudeTranscriptByToken } from "./continuity-policy-materializer.js";
import { deriveResumeToken, type ResumeTokenCaptureDeps } from "./resume-token-capture.js";
import { validateResumeToken } from "./resume-token-validation.js";
import { usableCommunityNativeRef } from "./community-harness-launch-result.js";
import type { RuntimeAdapter } from "./runtime-adapter.js";
import type { OccupantInvalidator } from "./occupant-invalidator.js";
import type { JsonlExchange } from "./session-jsonl.js";
import type { PersistedEvent } from "./types.js";
import type { AppliedLaunchObservation } from "./permission-drift.js";
import { AppliedLaunchObservationStore } from "./applied-launch-observation-store.js";
import { findOtherSessionOwner } from "./session-owner.js";
import { heldMessagesNotice } from "./outbox-handler.js";
import { seatCodexCorePluginDir, seatCorePluginDir, withPluginDirs } from "./claude-core-plugin-env.js";
import { deferredCoreSkillCopyNoteForNode, retireSeatCoreSkillCopiesForNode, seatSkillPluginDirForNode } from "./seat-skill-storage.js";
import { recordConversationPromptForNode, recordForkConversationPromptForNode, seatLaunchAdditionsForLaunch } from "./seat-launch-additions.js";
import { inspectStartupStagedText, startupNoInputLine, startupOwnCollapsedPaste, STARTUP_UNCONFIRMED_REASON } from "./startup-submission-evidence.js";
import { abandonOpenHandoverAttempt, closeHandoverAttempt, openHandoverAttempt, recordFailedHandoverAttempt, type SeatHandoverAttempt } from "./seat-handover-attempts.js";
import { mergeNativeProcessEvidence, nativeProcessEvidence, claudeCommandForkParent, codexProcessNamesConversation, explainNativeRejection, listNativeProcesses, nativeCandidateCount, observeClaudePaneProcess, observeClaudePaneRuntime, observeCodexPaneProcess, unwitnessedClaudeRow, verifyClaudePaneProcess, verifyCodexPaneProcess, type CodexProcessObservation, type NativeProcessLister } from "./native-process-lineage.js";
import { readNativeProcessLaunch, type NativeProcessLaunch } from "./native-process-arguments.js";
import { readClaudePidSessionId } from "./resume-metadata-refresher.js";
import { claudeConfigRootFor } from "./seat-runtime-home.js";
import nodePath from "node:path";
import { codexGuidanceWarning, recordCodexGuidanceWrite, type CodexGuidanceObservation } from "./codex-guidance-budget.js";
import type { RuntimeHint } from "./discovery-types.js";
import { recapSectionLines } from "./predecessor-recap-resolver.js";
import { SnapshotCapture } from "./snapshot-capture.js";
import { SnapshotRepository } from "./snapshot-repository.js";
import { CheckpointStore } from "./checkpoint-store.js";
import { screenWithoutPromptSuggestion } from "./session-transport.js";

const FORK_STAGE = "OPENRIG_HANDOVER_FORK_STAGE";
const FORK_STAGE_PANE = "OPENRIG_HANDOVER_FORK_PANE";

interface ClaudeForkStage {
  canonical: string;
  predecessorSessionId: string;
  predecessorPane: string;
  generation: string;
}

type ClaudeForkMovement =
  | { kind: "original"; stagedPane: string }
  | { kind: "exchanged"; canonicalPane: string; stagedPane: string }
  | { kind: "unknown" };

function readClaudeForkStage(raw: string | undefined): ClaudeForkStage | null {
  try {
    const value: unknown = JSON.parse(raw ?? "");
    if (!value || typeof value !== "object" || !("canonical" in value) || typeof value.canonical !== "string"
      || !("predecessorSessionId" in value) || typeof value.predecessorSessionId !== "string"
      || !("predecessorPane" in value) || typeof value.predecessorPane !== "string" || !/^%\d+$/.test(value.predecessorPane)
      || !("generation" in value) || typeof value.generation !== "string" || !value.generation) return null;
    return { canonical: value.canonical, predecessorSessionId: value.predecessorSessionId,
      predecessorPane: value.predecessorPane, generation: value.generation };
  } catch { return null; }
}

/** #2985 (#3044 review S6): what a guidance says once the unadopted successor is recorded, instead of "retry". */
const NO_RETRY = "do not retry the handover; it ends the running successor.";
/** #3044 delta review SD1: how long the recovery waits before a second sample confirms a not-provable foreground. */
const UNPROVABLE_CONFIRM_MS = 3_000;
/** #3218 item 2: a fork parent's sources for its current conversation (see readForkParentNow). */
type ForkParentNow = { process: string | null; telemetry: string | null; resumeToken: string | null };

/** #3218 item 2: which conversations a fork parent holds, from its sources, without picking one silently. Its process,
 *  when read, says the current one, and a record that names another is reported; a conversation any of its sources
 *  names is the parent's (a restore of the parent from its records may resume it), so a successor on it is no distinct
 *  fork. Unread, records that agree (or only one) stand as the fork resolved them (`resolved`); two records that
 *  disagree are both kept, and that is reported. Native ids are never written into the text. */
function forkParentSources(forkRef: string, now: ForkParentNow | null, resolved: string | null):
  { holds(id: string): boolean; disagreement: string | null } {
  if (now?.process) {
    const current = now.process;
    const named = [current, now.telemetry, now.resumeToken].filter((id): id is string => !!id);
    const stale = [
      ...(now.telemetry && now.telemetry !== current ? ["its telemetry names another conversation than its process"] : []),
      ...(now.resumeToken && now.resumeToken !== current ? ["its resume token names another conversation than its process"] : []),
    ];
    return { holds: id => named.includes(id), disagreement: stale.length
      ? `The sources of its fork parent ${forkRef} disagree: ${stale.join(", and ")}; its process says the conversation it holds now, and a successor on any conversation its sources name is not taken as a distinct fork.` : null };
  }
  if (now?.telemetry && now.resumeToken && now.telemetry !== now.resumeToken) {
    const records = [now.telemetry, now.resumeToken];
    return { holds: id => records.includes(id), disagreement: `The sources of its fork parent ${forkRef} disagree: its telemetry and its resume token name different conversations, and its process could not be read, so neither was taken as the parent's current one; a successor on either is not taken as a distinct fork.` };
  }
  // Even an unowned historical record can name a shared conversation; it cannot authorize a new fork.
  const named = [resolved, now?.telemetry, now?.resumeToken].filter((id): id is string => !!id);
  return { holds: id => named.includes(id), disagreement: null };
}

/** #3044 2nd review: the fork source is the seat itself when it resolves to the seat's session, or to a session row of
 *  the seat's own node (a saved spelling of its address). */
function isSelfFork(db: Database.Database, forkRef: string, attempt: SeatHandoverAttempt): boolean {
  const forkSession = savedSessionName(db, forkRef);
  return forkSession === attempt.canonicalSession || (db.prepare(
    "SELECT node_id FROM sessions WHERE session_name = ? ORDER BY id DESC LIMIT 1").get(forkSession) as { node_id: string } | undefined)?.node_id === attempt.nodeId;
}

const UNREAD_CURRENT_CONVERSATION = "The conversation the successor's process holds now couldn't be read (Claude's session file for it is missing, older than the process, or of another session), so the one its launch named is recorded as the seat's resume target; a /clear before the recovery would make it stale.";

/** A Codex launch names no conversation, so a Codex successor is proven by the occupant generation its handover reserved,
 *  which the respawned pane's environment passed to it. The limit, said on every Codex recovery. */
const CODEX_GENERATION_PROOF = "The successor was proven by the occupant generation the failed handover reserved for it, which its Codex process carries in its environment. A Codex started by hand in that pane's shell would carry it too, so that this is the launch's own process isn't recorded.";
/** A Codex recovery whose successor's conversation no launch capture or read named. */
const CODEX_CONVERSATION_UNREAD = "The successor's conversation couldn't be read from Codex's records, so no resume target is recorded for it yet. Its identity hooks record it at its next turn; until then a restore starts a new conversation.";
/** A Codex recovery built from the pane's live process: the failed handover left no record. */
const CODEX_ATTEMPT_UNRECORDED = "The failed handover left no record (OpenRig recorded none for a Codex successor then), so its source, the step it failed at, why, and whether its context packet was delivered are unknown, and the seat's continuity is left unknown.";

/** #2985: the commit of a recovery found that another occupant took the seat since its checks (rolled back). */
class RecoveryAttemptSuperseded extends Error {}

/** #2861 item 2: finalization refusals after the successor is ready that can change (an owner or a session going away, a
 *  transient tmux probe or commit failure), so the attempt is recorded for `--recover`; the others would refuse it again.
 *  Not successor_tmux_absent: the seat's session is gone, so there is no successor left to adopt. */
const RECOVERABLE_FINALIZE_CODES = new Set(["discovered_not_active", "successor_already_managed", "address_conflict",
  "tmux_probe_failed", "handover_commit_failed"]);

/** A bounded labeled-from-record recap of the predecessor's last exchanges + the record path,
 *  resolved from the predecessor's provider transcript (claude transcript_path / codex rollout_path).
 *  The permanent claude-runtime leg of scrollback preservation (alternate-screen seats keep no
 *  native scrollback); renders on codex seats too, where native scrollback is the money proof. */
export interface PredecessorRecap {
  recap: JsonlExchange[];
  recordPath: string;
}
/** B16 — every no-recap outcome is NAMED: the resolver returns either the recap or the reason it
 *  is unavailable, and the packet prints that reason (honest-degraded means labeled, not silent). */
export type PredecessorRecapResolution = PredecessorRecap | { unavailableReason: string };

/** Resolve the predecessor's bounded recap for the successor boot packet, or a named unavailable
 *  verdict (never a silent null — the packet renders the reason). */
export type PredecessorRecapResolver = (args: {
  nodeId: string;
  runtime: string | null;
  sessionName: string;
}) => PredecessorRecapResolution | Promise<PredecessorRecapResolution>;

export interface SeatHandoverMutationResult {
  ok: true;
  dryRun: false;
  mutated: true;
  /** Legacy compatibility field, always false. Read currentStatus.continuityOutcome and sourceOutcome instead. */
  continuityTransferred: false;
  seat: SeatHandoverPlan["seat"];
  // The source reported to the operator is the ORIGINAL intent
  // (fresh/rebuild/fork/discovered). Non-discovered sources are internally
  // routed through a created discovery candidate, but provenance stays honest.
  source: SeatHandoverSource;
  reason: string;
  operator: string | null;
  previousOccupant: string;
  currentOccupant: string;
  previousSessionIdsSuperseded: string[];
  newSessionId: string;
  discovery: {
    id: string;
    status: "claimed";
    tmuxSession: string;
    tmuxPane: string | null;
  };
  currentStatus: SeatHandoverPlan["currentStatus"];
  handoverAt: string;
  eventSeq: number;
  sideEffects: {
    /** The departing tmux session is kept: a successor respawns into its pane, and a discovered one runs in its own. */
    departingSessionKilled: false;
    /** How the previous occupant ended before the successor started in its pane: through its own shutdown, or with nothing
     *  left running (#3901: Claude Code on TERM, Codex through /exit), or by a signal: one it doesn't handle, KILL after
     *  the window, or the pane-level stop when its own exit couldn't be confirmed. A discovered successor leaves it alone. */
    departingProcess: "ended-graceful" | "ended-forced" | "not-touched" | "unknown";
    stagingCleanup?: { state: "leftover"; session: string; detail: string };
    /** #3901: what happened to the previous occupant, in a sentence. Absent when it wasn't touched, and from older daemons. */
    departingProcessDetail?: string;
    /** The startup context (restore or priming packet) was typed and submitted to the successor. That's "accepted": read
     *  `restorePacket` for whether its leaving the input box was seen. Kept for existing readers; new ones read the status. */
    startupContextDelivered: boolean;
    /** This handover's lineage record (its occupant tenure) exists. Its write is best-effort, so it's read back. */
    provenanceRecordWritten: boolean;
  };
  /** The packet wasn't seen consumed. A firstInput packet was passed at launch, with submission unconfirmed.
   *  Otherwise `unconfirmed`: its runtime's input box is read, but that
   *  reading was unclear; check the screen before sending it again. `accepted`: typed and submitted on a runtime whose
   *  input box isn't read (member-connection.v1, `continuity.restorePacketConfirmation`). Absent: no unconfirmed or
   *  accepted packet status was recorded; where a packet was sent, it was seen consumed. */
  restorePacket?: { status: "unconfirmed" | "accepted"; reason: string;
    /** A complete packet passed as the launch input; neither submission nor consumption was observed. */
    firstInput?: import("./community-harness-first-input.js").FirstInputPassed; consumption?: "unconfirmed" };
  /** OPR.0.5.5.5 — per-source execution outcome. fork: the resolved fork origin;
   *  rebuild: EXACTLY which durable artifacts primed the successor, which
   *  declared addresses were gaps, and (when the chain is empty) the named
   *  reason — recorded, never silently dropped. Absent for fresh/discovered. */
  sourceOutcome?:
    | { mode: "fork"; forkedFrom: string; forkId?: "captured" | "pending" | "none"; limit?: string;
        /** Claude reached its input prompt. This is independent of the successor's on-disk evidence. */
        claudeFork?: { source: "reopened"; successor: "interactive_only" | "stored" | "unknown" } }
    | { mode: "rebuild"; primedArtifacts: Array<{ address: string; label: string; optional?: true }>; gaps: string[]; emptyChainReason?: string; permissions?: CodexPermissionContinuity;
        model?: { requested: string | null; predecessorCompared: false } };
  /** OPR.0.7.0.9: a seat launch addition the successor launched without (missing or refused), named. */
  launchAdditionNotes?: string[];
  /** #2456: the required startup files the successor started without, where a start would have failed. The seat reads as
   *  needing attention while this successor is its occupant. */
  startedWithoutRequired?: string[];
  /** What the successor was told on taking the seat: its held messages, which are never replayed (#2431). */
  warnings?: string[];
  /** #3253: the handover went ahead without the seat's requested process limit (the request stays stored). */
  processLimits?: import("../adapters/tmux.js").SeatProcessLimitsNotice;
  /** #2985: this handover adopted the running successor of an earlier failed one (`--recover`). Nothing was typed into
   *  its pane; a context or priming packet the failed handover didn't deliver was not delivered either. A recovery of a
   *  failed handover that left no record (`evidence: "live_process"`) has no attempt, and its step, code and time are
   *  unknown (null). */
  recoveredFrom?: { attemptId: string | null; failedStep: string | null; failureCode: string | null; failedAt: string | null; evidence?: "live_process" };
}

type OccupantComparison = { expected: string; current: string; matches: boolean };
type OccupantCheckFailure = { ok: false; code: "invalid_expect_occupant" | "occupant_changed" | "occupant_check_unavailable";
  noEffect: true; message: string; guidance: string };
const occupantGeneration = z.uuid();

export type SeatHandoverResult =
  | OccupantCheckFailure
  | { ok: true; plan: SeatHandoverPlan }
  | { ok: true; result: SeatHandoverMutationResult }
  | { ok: false; code: "missing_reason" | "invalid_source" | "successor_creation_not_implemented" | "source_not_supported" | "resume_token_unavailable" | "fork_source_not_found"; message: string; guidance: string }
  | { ok: false; code: "address_conflict" | "current_occupant_required" | "discovered_not_active" | "successor_tmux_absent" | "successor_already_managed" | "successor_is_current" | "runtime_mismatch"; message: string; guidance: string;
    /** #3915: warnings the launch raised before a later failure, as a successful handover reports them. */
    warnings?: string[] }
  | { ok: false; code: "discovered_not_found"; message: string; guidance: string;
    /** #3915: warnings the launch raised before a later failure, as a successful handover reports them. */
    warnings?: string[] }
  | { ok: false; code: "tmux_probe_failed" | "handover_commit_failed" | "context_delivery_failed"; message: string; guidance: string;
    /** #3253: the successor went on without the seat's requested process limit before the failure. */
    processLimits?: import("../adapters/tmux.js").SeatProcessLimitsNotice;
    /** #3915: warnings the launch raised before a later failure, as a successful handover reports them. */
    warnings?: string[] }
  // #2985: once the successor was launched in the respawned pane, the failure says so and names the pane.
  | { ok: false; code: "successor_create_failed"; message: string; guidance: string; replacementStarted?: true; successorPane?: string;
    /** #3253: the respawned pane went on without the seat's requested process limit before the failure. */
    processLimits?: import("../adapters/tmux.js").SeatProcessLimitsNotice;
    /** #3915: warnings the launch raised before it failed, as a successful handover reports them. */
    warnings?: string[] }
  // #2985: `--recover` found nothing to adopt, or could not prove the pane's process is the failed handover's successor.
  | { ok: false; code: "no_handover_to_recover" | "handover_attempt_superseded" | "successor_identity_unproven" | "recover_runtime_unsupported"; message: string; guidance: string;
    /** #3915: a recovery's own warnings, which a superseded commit carries through finalization's failure. */
    warnings?: string[] }
  | Extract<SeatStatusResult, { ok: false }>;

type ClaudeRestorePacketObservation =
  | { state: "clear" }
  | { state: "staged" }
  | { state: "unverified"; reason: "unobservable" | "unclear"; settling: boolean };

type RestorePacketDelivery =
  | { ok: true; confirmation: "confirmed" }
  | { ok: true; confirmation: "unconfirmed" | "accepted"; reason: string }
  | { ok: false; message: string; kind?: "staged" };

interface NodeRow {
  id: string;
  runtime: string | null;
  cwd: string | null;
  // 0.5.2-07: the seat's SPEC-pinned model, threaded onto the successor binding so handover
  // does not silently revert a spec-pinned seat to the runtime default (adapter emits -m/--model).
  model: string | null;
  // 0.5.2-07 A4-profile: the seat's SPEC-pinned codex config profile (nodes.codex_config_profile),
  // threaded onto the successor binding for the same reason as model — the adapter emits `-p <profile>`.
  codex_config_profile: string | null;
  // #75: the seat's authored reasoning effort (nodes.effort). The successor binding reads the shared
  // resolver (OPR.0.7.0.7: a saved seat choice first), not this column alone.
  effort: string | null;
  advisor: string | null;
  // The member's permission-policy reference (nodes.permission_policy): SEAT_FOLDER_ENV_NAMES
  // includes OPENRIG_PERMISSION_POLICY, so omitting it here would clear the override instead of carrying it over.
  permission_policy: string | null;
}

interface SessionRow {
  id: string;
  session_name: string;
  status: string;
}

/** A successor's conversation reference as its launch returned it: `provenance` when a community harness's launcher
 *  reported it or OpenRig named and passed it, absent when it was read from the runtime itself. */
type LaunchToken = { token: string; resumeType?: string; provenance?: "launcher" | "passed" };
/** The community harness a successor was launched for, with its preset's runner declaration at launch. */
type LaunchedHarness = import("../adapters/community-harness-runtime-adapter.js").LaunchedCommunityHarness;

interface BindingOwnerRow {
  node_id: string;
  logical_id: string;
  rig_name: string;
}

interface SeatHandoverServiceDeps {
  db: Database.Database;
  rigRepo: RigRepository;
  sessionRegistry: SessionRegistry;
  discoveryRepo: DiscoveryRepository;
  eventBus: EventBus;
  tmuxAdapter: TmuxAdapter;
  successorLauncher?: SuccessorSessionLauncher;
  codexPermissions?: { currentCodexPermissions(nodeId: string, sessionName: string, cwd: string): Promise<CodexRebuildPermissions> };
  now?: () => Date;
  /** OpenRig identity/activity env stamped onto a created successor session,
   *  mirroring the launch identity env. Defaults to {} (the three core identity
   *  vars are always derived internally). */
  sessionEnv?: Record<string, string | undefined>;
  /** Extra env for one runtime only (OMP's provider keys), merged over sessionEnv. */
  runtimeSessionEnv?: Record<string, Record<string, string | undefined>>;
  /** Where the daemon vendors its plugins; default is `plugins` under the OpenRig home (tests). */
  pluginsDir?: string;
  /** Injectable id source for the successor session name (tests). */
  newSuccessorId?: () => string;
  /** Runtime adapters keyed by runtime — used to launch a fresh successor into
   *  a LIVE agent (B1) before commit. Absent → fresh handover cannot launch. */
  runtimeAdapters?: Record<string, RuntimeAdapter>;
  /** Claude sidecar reader for discovered-mode resume-token capture (B2). */
  contextUsageStore?: ResumeTokenCaptureDeps["contextUsageStore"];
  /** #421 — start time of the pane's current Claude process; a sidecar sampled earlier is skipped. */
  claudeProcessStartedAt?: ResumeTokenCaptureDeps["claudeProcessStartedAt"];
  /** Codex thread-id capturer for discovered-mode resume-token capture (B2). */
  resumeTokenCapturer?: ResumeTokenCaptureDeps["resumeTokenCapturer"];
  /** OPR.0.4.6.PI1 FR-6 — pi-runner sidecar reader for Pi resume-token capture. */
  piRunnerStateStore?: ResumeTokenCaptureDeps["piRunnerStateStore"];
  /** OMP runner sidecar reader for independently isolated OMP seats. */
  ompRunnerStateStore?: ResumeTokenCaptureDeps["ompRunnerStateStore"];
  ompTuiStateStore?: ResumeTokenCaptureDeps["ompTuiStateStore"];
  /** Readiness timeout for the successor launch (tests shorten it). */
  readinessTimeoutMs?: number;
  /** Injectable sleep for the successor readiness backoff (tests). */
  sleep?: (ms: number) => Promise<void>;
  /** #2985: the process table a recovery reads to prove the pane's successor (tests inject it). */
  listProcesses?: NativeProcessLister;
  /** A process's launch environment, read transiently and never stored (a Codex recovery reads the successor's reserved
   *  generation from it; tests inject it). */
  readProcessLaunch?: (pid: number) => Promise<NativeProcessLaunch | null>;
  /**
   * OPR.0.4.6.02 S1 — the SHARED tmux option-defaults applier, threaded into
   * the successor launcher so a FRESH handover successor gets the same
   * mouse/status/clipboard defaults as a NodeLauncher-launched seat.
   */
  tmuxOptionDefaults?: TmuxOptionDefaultsApplier;
  /**
   * Ghost-stage (e) seam — the per-store retiring-occupant invalidator, authored by the ghost-stage
   * slice and CALLED once at commit() so the cutover successor never inherits a predecessor's seat-name-
   * keyed state. Optional: absent until the ghost-stage slice lands → the commit call is skipped (never
   * blocking the handover). See occupant-invalidator.ts.
   */
  occupantInvalidator?: OccupantInvalidator;
  /**
   * Resolves the predecessor's bounded from-record recap for the successor boot packet (claude
   * transcript_path / codex rollout_path → parseJsonlExchanges). Optional: absent → the recap
   * sections are omitted honestly. The recap is the permanent claude-runtime leg of scrollback
   * preservation (alternate-screen seats keep no native scrollback); on codex seats the preserved
   * native scrollback is the money proof. Wired in production to ContextUsageStore + parseJsonlExchanges.
   */
  predecessorRecapResolver?: PredecessorRecapResolver;
  /**
   * OPR.0.5.3.5 mini-req 7 — resolves the AUTHORED seat recap (RECAP.md beside LEARNED, written by
   * the outgoing occupant) for the successor packet's pointer leg. Optional: absent -> the authored
   * leg is omitted (the feature never ran); a resolver that finds nothing returns the labeled
   * absence. Wired in production to seat-recap-store + the topology.root seat layout.
   */
  authoredRecapResolver?: (seatRef: string) => { address: string; chainLength: number } | { absentReason: string };
  /**
   * S19 (territory ruling, EXACT bounds): ONE narrow call into the
   * activity oracle at the completion/rebind commit point so seat-keyed activity state
   * treats the cutover as its own visible event and the successor's rung inventory
   * starts unpromoted (never inheriting the retiree's rung authority). Optional: absent
   * → skipped, never blocks a handover.
   */
  activityOracle?: { declareOccupantSwap: (seatNodeId: string, generation: string) => void };
  /**
   * OPR.0.5.5.5 — resolves the seat's durable rebuild-priming chain (authored
   * recap chain, LEARNED, restore-packet record) in trust-precedence order for
   * `--source rebuild`. Optional: absent → rebuild executes with a named empty
   * chain. Wired in production to seat-recap-store (listRecapChain) + the
   * topology.root seat layout.
   */
  rebuildPrimingResolver?: (seatRef: string, generation: string | null, predecessor: RebuildPredecessorIdentity) => RebuildPrimingChain | Promise<RebuildPrimingChain>;
  /** Physical cutover only: the predecessor process has been proved gone. */
  retireRebuildHistory?: (seatRef: string, generation: string) => string[];
  /** OPR.0.5.5.5 — filesystem existence check for declared rebuild artifacts
   *  (the session-source-rebuild-resolver seam). Default: node:fs existsSync;
   *  tests inject. */
  rebuildArtifactExists?: (path: string) => boolean;
}

export class SeatHandoverService {
  private codexPermissions: SeatHandoverServiceDeps["codexPermissions"];
  private db: Database.Database;
  private statusService: SeatStatusService;
  private planner: SeatHandoverPlanner;
  private rigRepo: RigRepository;
  private sessionRegistry: SessionRegistry;
  private discoveryRepo: DiscoveryRepository;
  private eventBus: EventBus;
  private tmuxAdapter: TmuxAdapter;
  private runtimeAdapters: Record<string, RuntimeAdapter>;
  private successorLauncher: SuccessorSessionLauncher;
  private captureDeps: ResumeTokenCaptureDeps;
  private occupantInvalidator: OccupantInvalidator | null;
  private predecessorRecapResolver: PredecessorRecapResolver | null;
  private authoredRecapResolver: SeatHandoverServiceDeps["authoredRecapResolver"] | null;
  private activityOracle: SeatHandoverServiceDeps["activityOracle"] | null;
  private rebuildPrimingResolver: SeatHandoverServiceDeps["rebuildPrimingResolver"] | null;
  private retireRebuildHistory: SeatHandoverServiceDeps["retireRebuildHistory"];
  private rebuildArtifactExists: (path: string) => boolean;
  /** Injectable sleep (tests): also carries the shared paste-then-submit settle in deliverRestorePacket. */
  private sleep: (ms: number) => Promise<void>;
  private appliedLaunchObservations: AppliedLaunchObservationStore;
  private now: () => Date;
  private pluginsDir: string | undefined;
  private listProcesses: NativeProcessLister;
  /** The process lister a caller injected (tests), which then wins over a per-launch listing. */
  private injectedListProcesses: NativeProcessLister | undefined;
  private readProcessLaunch: (pid: number) => Promise<NativeProcessLaunch | null>;

  constructor(deps: SeatHandoverServiceDeps) {
    if (deps.db !== deps.rigRepo.db) throw new Error("SeatHandoverService: rigRepo must share the same db handle");
    if (deps.db !== deps.sessionRegistry.db) throw new Error("SeatHandoverService: sessionRegistry must share the same db handle");
    if (deps.db !== deps.discoveryRepo.db) throw new Error("SeatHandoverService: discoveryRepo must share the same db handle");
    if (deps.db !== deps.eventBus.db) throw new Error("SeatHandoverService: eventBus must share the same db handle");
    this.codexPermissions = deps.codexPermissions;
    this.db = deps.db;
    this.rigRepo = deps.rigRepo;
    this.sessionRegistry = deps.sessionRegistry;
    this.discoveryRepo = deps.discoveryRepo;
    this.eventBus = deps.eventBus;
    this.tmuxAdapter = deps.tmuxAdapter;
    this.runtimeAdapters = deps.runtimeAdapters ?? {};
    this.occupantInvalidator = deps.occupantInvalidator ?? null;
    this.activityOracle = deps.activityOracle ?? null;
    this.predecessorRecapResolver = deps.predecessorRecapResolver ?? null;
    this.authoredRecapResolver = deps.authoredRecapResolver ?? null;
    this.rebuildPrimingResolver = deps.rebuildPrimingResolver ?? null;
    this.retireRebuildHistory = deps.retireRebuildHistory;
    this.rebuildArtifactExists = deps.rebuildArtifactExists ?? existsSync;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.appliedLaunchObservations = new AppliedLaunchObservationStore(deps.db);
    this.now = deps.now ?? (() => new Date());
    this.listProcesses = deps.listProcesses ?? (() => listNativeProcesses());
    this.injectedListProcesses = deps.listProcesses;
    this.readProcessLaunch = deps.readProcessLaunch ?? readNativeProcessLaunch;
    this.pluginsDir = deps.pluginsDir;
    this.statusService = new SeatStatusService({ rigRepo: deps.rigRepo });
    this.planner = new SeatHandoverPlanner({ rigRepo: deps.rigRepo });
    this.successorLauncher = deps.successorLauncher ?? new SuccessorSessionLauncher(deps.tmuxAdapter, deps.discoveryRepo, {
      sessionEnv: deps.sessionEnv,
      runtimeSessionEnv: deps.runtimeSessionEnv,
      newId: deps.newSuccessorId,
      runtimeAdapters: deps.runtimeAdapters,
      readinessTimeoutMs: deps.readinessTimeoutMs,
      sleep: deps.sleep,
      tmuxOptionDefaults: deps.tmuxOptionDefaults,
    });
    this.captureDeps = {
      contextUsageStore: deps.contextUsageStore ?? null,
      claudeProcessStartedAt: deps.claudeProcessStartedAt ?? null,
      resumeTokenCapturer: deps.resumeTokenCapturer ?? null,
      piRunnerStateStore: deps.piRunnerStateStore ?? null,
      ompRunnerStateStore: deps.ompRunnerStateStore ?? null,
      ompTuiStateStore: deps.ompTuiStateStore ?? null,
    };
  }

  /** Checked requests share the existing lifecycle lease with the entire operation. A preview only reads.
   * Never turn an error after entering the operation into a no-effect refusal: it may have launched a successor. */
  private async withExpectedOccupant(
    input: { seatRef: string; expectOccupant?: string; dryRun?: boolean },
    operation: (comparison: OccupantComparison) => Promise<SeatHandoverResult>,
  ): Promise<SeatHandoverResult> {
    const refuse = (code: OccupantCheckFailure["code"], message: string): OccupantCheckFailure => ({
      ok: false, code, noEffect: true, message,
      guidance: "No handover effect occurred. Inspect the seat and its full occupant generation before making a new request.",
    });
    const parsed = occupantGeneration.safeParse(input.expectOccupant);
    if (!parsed.success) return refuse("invalid_expect_occupant", "--expect-occupant requires a full occupant generation UUID.");
    const status = this.statusService.getStatus(input.seatRef);
    if (!status.ok) return status;
    const node = this.lookupNode(status.status);
    const guard = this.tmuxAdapter.deliveryGuard;
    if (!input.dryRun && !guard) return refuse("occupant_check_unavailable", "This daemon cannot enforce the occupant check without its lifecycle lease.");
    const run = async (): Promise<SeatHandoverResult> => {
      let current: string | undefined;
      try {
        const registration = this.lookupLatestSession(node.id);
        const tenure = this.sessionRegistry.currentOccupantTenure(node.id);
        // The registry allocates both IDs from the same monotonic ULID factory, registration first. If a new
        // registration succeeds but its best-effort tenure insert fails, the remaining tenure predates it.
        if (registration && tenure && tenure.id > registration.id) current = tenure.generationUuid;
      } catch {
        return refuse("occupant_check_unavailable", "The current occupant generation could not be read.");
      }
      if (!occupantGeneration.safeParse(current).success || !current) {
        return refuse("occupant_check_unavailable", "The seat has no verifiable current occupant generation.");
      }
      const comparison = { expected: parsed.data, current, matches: current === parsed.data };
      if (!input.dryRun && !comparison.matches) return refuse("occupant_changed", "The seat's occupant generation differs from --expect-occupant.");
      return operation(comparison);
    };
    if (input.dryRun || !guard || guard.ownsLifecycle(node.id)) return run();
    let entered = false;
    try {
      return await guard.lifecycle([node.id], () => { entered = true; return run(); });
    } catch (error) {
      if (!entered) {
        if (error instanceof DeliveryGuardError && error.code === "guard_target_changed") {
          return refuse("occupant_changed", "The seat's occupant or binding changed while the request waited for its lifecycle lease.");
        }
        return refuse("occupant_check_unavailable", "The lifecycle lease could not be acquired to enforce the occupant check.");
      }
      throw error;
    }
  }

  async handover(input: {
    seatRef: string;
    reason?: string | null;
    source?: string | null;
    operator?: string | null;
    dryRun?: boolean;
    expectOccupant?: string;
  }): Promise<SeatHandoverResult> {
    if (input.expectOccupant !== undefined) {
      return this.withExpectedOccupant(input, async comparison => {
        const result = await this.handover({ ...input, expectOccupant: undefined });
        return result.ok && "plan" in result
          ? { ok: true, plan: { ...result.plan, occupantExpectation: comparison } }
          : result;
      });
    }
    if (input.dryRun) {
      const planResult = this.planner.plan({ ...input, dryRun: true });
      if (planResult.ok) {
        // A preview must not approve a fork source the real run refuses: resolve it the same way.
        const parsed = parseHandoverSource(input.source);
        const status = this.statusService.getStatus(input.seatRef);
        if (parsed.ok && parsed.source.mode === "fork" && parsed.source.ref && status.ok) {
          const fork = this.resolveForkSource(parsed.source.ref, this.lookupNode(status.status).runtime);
          if (!fork.ok) return fork;
        }
        return { ok: true, plan: planResult.plan };
      }
      switch (planResult.code) {
        case "mutation_disabled":
          return {
            ok: false,
            code: "successor_creation_not_implemented",
            message: "Seat handover mutation is not available through dry-run planning.",
            guidance: "Re-run with --dry-run to inspect the two-phase handover plan without changing topology.",
          };
        case "missing_reason":
        case "invalid_source":
          return {
            ok: false,
            code: planResult.code,
            message: planResult.message,
            guidance: planResult.guidance,
          };
        case "seat_ref_required":
        case "seat_not_found":
        case "seat_ambiguous":
          return planResult;
      }
    }

    const reason = input.reason?.trim() ?? "";
    if (!reason) {
      return {
        ok: false,
        code: "missing_reason",
        message: "Missing required option: --reason <reason>",
        guidance: "Provide an explicit handover reason, for example: --reason context-wall",
      };
    }

    const parsed = parseHandoverSource(input.source);
    if (!parsed.ok) {
      return parsed;
    }
    // OPR.0.5.5.5 — execution dispatches on the SAME capability table the
    // dry-run plan renders from, so the plan can never promise a source the
    // executor refuses. Every current mode executes; a future non-executing
    // mode must declare `executes: false` in its table row to be refused here.
    if (!SEAT_HANDOVER_SOURCE_CAPABILITIES[parsed.source.mode].executes) {
      return {
        ok: false,
        code: "source_not_supported",
        message: `${parsed.source.mode} handover does not execute on this daemon.`,
        guidance: "Use a source the dry-run plan marks executable.",
      };
    }

    const statusResult = this.statusService.getStatus(input.seatRef);
    if (!statusResult.ok) {
      return statusResult;
    }
    if (!statusResult.status.current_occupant) {
      return {
        ok: false,
        code: "current_occupant_required",
        message: `Seat "${input.seatRef}" has no current occupant to hand over from.`,
        guidance: "Start or claim the current seat occupant first, then retry handover.",
      };
    }

    const node = this.lookupNode(statusResult.status);
    const guard = this.tmuxAdapter.deliveryGuard;
    if (guard && !guard.ownsLifecycle(node.id)) {
      return guard.lifecycle([node.id], () => this.handover(input));
    }
    const latestSession = this.lookupLatestSession(node.id);
    if (!latestSession) {
      return {
        ok: false,
        code: "current_occupant_required",
        message: `Seat "${input.seatRef}" has no session row to supersede.`,
        guidance: "Inspect the seat with: rig seat status <seat>",
      };
    }

    if (parsed.source.mode !== "discovered") {
      // Preserve the existing exact-owner refusal before testing the new address.
      const owner = this.lookupManagedOwner(latestSession.session_name, node.id, true);
      if (owner) return { ok: false, code: "successor_already_managed",
        message: `Successor tmux session "${latestSession.session_name}" is already managed by ${owner.logical_id}@${owner.rig_name}.`,
        guidance: "Use an unclaimed discovered successor session." };
      try { this.sessionRegistry.assertAddressAvailable(node.id, latestSession.session_name); }
      catch (error) {
        if (!(error instanceof SessionAddressConflict)) throw error;
        return { ok: false, code: "address_conflict", message: error.message, guidance: "Choose another member name; no successor was started." };
      }
    }

    const operator = input.operator?.trim() || null;

    // OPR.0.5.5.5 fork: resolve the native conversation id BEFORE any mutation
    // (the respawn), so a missing/undiscoverable token is an honest pre-mutation
    // refusal — never a blank successor silently reported as a fork, and never a
    // mid-swap abort for a condition knowable up front.
    let forkSource: { kind: "native_id"; value: string; pendingIdAllowed: true } | null = null;
    if (parsed.source.mode === "fork") {
      const fork = this.resolveForkSource(parsed.source.ref ?? latestSession.session_name, node.runtime);
      if (!fork.ok) return fork;
      forkSource = { kind: "native_id", value: fork.nativeId, pendingIdAllowed: true };
    }

    // Already-created successor: route straight through the discovered->commit
    // path with nothing to unwind (byte-identical to the shipped behavior).
    if (parsed.source.mode === "discovered" && parsed.source.ref) {
      return this.finalizeWithDiscovered({
        seatRef: input.seatRef,
        status: statusResult.status,
        node,
        latestSession,
        discoveredRef: parsed.source.ref,
        reportedSource: parsed.source,
        reason,
        operator,
        contextDelivered: false,
        departingProcess: "not-touched",
        launchToken: null,
        occupantGeneration: null,
        appliedLaunch: null,
        cleanup: null,
      });
    }

    // Full-cycle composer for fresh (CUTOVER): capture -> respawn a live successor INTO the departing
    // pane in place -> deliver captured context -> verify continuity -> rebind. The registry BINDING is
    // untouched until the commit inside finalizeWithDiscovered (the SOLE, LAST rebind), but the retiree
    // PROCESS is force-replaced at the in-place respawn (it exits in place; its provider session file is
    // the durable wake target). (fork/rebuild were rejected above; discovered was finalized above.)

    // Resolve identity while the departing registration and telemetry still belong to the predecessor.
    const rebuildPredecessor = parsed.source.mode === "rebuild"
      ? this.rebuildPredecessorIdentity(node.id, latestSession.session_name) : undefined;
    // 1. Capture the departing seat's context BEFORE the respawn replaces it.
    const capturedContext = await this.captureDepartingContext(latestSession.session_name);
    const predecessorGeneration = this.sessionRegistry.currentOccupantTenure(node.id)?.generationUuid;

    // 1b. B16 — resolve the predecessor's from-record recap NOW, before the successor exists: the
    // claude sidecar is keyed by SESSION NAME and the cutover reuses the canonical name, so once the
    // successor harness boots it overwrites the very sidecar the resolver reads (the live defect:
    // the resolver ran post-launch, read the successor's fresh sidecar, and honestly found nothing —
    // silently). Resolution is a pure read; nothing downstream of it depends on the launch.
    const rawRecapResolution = this.predecessorRecapResolver
      ? await this.predecessorRecapResolver({ nodeId: node.id, runtime: node.runtime, sessionName: latestSession.session_name })
      : undefined;
    // Defensive against the pre-B16 resolver contract (null = silent no-recap): an injected legacy
    // resolver must not crash the handover — its null becomes a named unavailable like every other.
    const predecessorRecapResolution: PredecessorRecapResolution =
      rawRecapResolution ?? { unavailableReason: this.predecessorRecapResolver ? "recap resolver returned no result" : "no recap resolver wired on this daemon" };

    // 2. Respawn the successor INTO the retiree's pane and launch it into a LIVE, READY agent (§2.1b
    //    seam, B1): resolve departing pane -> respawn-pane in place (preserved name) -> real runtime
    //    startup (launchHarness + readiness) -> upsertDiscoveredSession. The successor is a live agent,
    //    not a bare shell, before it can commit.
    // Seam B Guard-F1: an ORGANIC seat has no node provenance — the inherited rig
    // attachment still carries to the successor (continuity of the same seat).
    let observedCodexPermissions: CodexRebuildPermissions | undefined;
    if (parsed.source.mode === "rebuild" && node.runtime === "codex") {
      try { observedCodexPermissions = await this.codexPermissions?.currentCodexPermissions(node.id, latestSession.session_name, node.cwd ?? "")
        ?? { state: "unverified", reason: "No native predecessor permission reader is available." }; }
      catch { observedCodexPermissions = { state: "unverified", reason: "The native predecessor permission read failed." }; }
    }
    const successorPosture = this.rigRepo.getNodePolicyProvenance(node.id)?.launchPosture
      ?? this.rigRepo.getRigPolicyProvenance(statusResult.status.rig_id)?.launchPosture
      ?? "floor"; // R2 terminal: absence = the locked floor on the continuity edge too
    let permissionOverride: ReturnType<NativePermissionStore["launchOverride"]>;
    let claudeMcp: ClaudeMcp | undefined;
    let launchWrapper: string[] | undefined;
    try {
      permissionOverride = new NativePermissionStore(this.db).launchOverride(node.id, node.runtime ?? "");
      claudeMcp = node.runtime === "claude-code" ? readSeatClaudeMcp(this.db, node.id) : undefined;
      launchWrapper = isLaunchWrapperRuntime(node.runtime) ? readSeatLaunchWrapper(this.db, node.id) : undefined;
    } catch (error) { return { ok: false, code: "successor_create_failed", message: `Permission selection: ${(error as Error).message}`,
      guidance: "No successor was created. Inspect the seat permission selection before a separately authorized retry." }; }
    const effectivePosture = permissionOverride.launchPosture ?? successorPosture;
    const effectivePermissionMode = permissionOverride.permissionMode ?? (effectivePosture === "auto" && node.runtime === "claude-code" ? "auto" : undefined);
    // The successor must carry its own generation from its first byte. This reservation writes no
    // ledger row; commit consumes it, while every failed pre-commit branch remains unregistered.
    let codexRebuildPermissions: CodexPermissionEnvelope | undefined;
    let permissionContinuity: CodexPermissionContinuity | undefined;
    if (observedCodexPermissions) {
      const observed = observedCodexPermissions;
      if (permissionOverride.codexPermissions) {
        // Saved envelopes retain ordinary launch additions; only an observed predecessor
        // policy uses the exact carry path. Describe policy, not an observed native delta.
        const directoryPolicy = "filesystem" in permissionOverride.codexPermissions
          ? "with its explicit filesystem policy and no additional writable directory grants"
          : permissionOverride.codexPermissions.sandbox === "workspace-write"
          ? "with OpenRig's usual Git metadata, seat-folder and pod-state writable roots as on a fresh launch"
          : "without additional writable directory grants, as on a read-only fresh launch";
        permissionContinuity = { state: "selection_used", detail: `The seat's saved permission envelope was used ${directoryPolicy}. This describes launch policy, not an observed difference. The predecessor policy was not carried; native successor equivalence is unverified.`
          + (observed.state === "unverified" ? ` Predecessor permissions could not be compared: ${observed.reason}` : "") };
      } else if (observed.state === "observed") {
        const selection = new NativePermissionStore(this.db).read(node.id);
        const selectedAt = selection ? parseSqliteUtcMs(selection.updatedAt) : NaN;
        const started = (lstartToMinTs(observed.processStartedAt) ?? Infinity) * 1000;
        // The existing audit also covers clearing a choice and applying a policy: neither leaves
        // a timestamp in node_permission_selections after an inherit/reset.
        const changed = this.db.prepare(`SELECT created_at FROM events WHERE node_id = ?
          AND type IN ('node.permissions_changed', 'node.policy_changed') ORDER BY seq DESC LIMIT 1`)
          .get(node.id) as { created_at: string } | undefined;
        const changedAt = changed ? parseSqliteUtcMs(changed.created_at) : NaN;
        // A saved choice made since this process started is for the successor, even if the
        // predecessor took a later turn. The same-second ordering is not distinguishable.
        // The seat's own envelope is its declared choice for every successor.
        if ((selection && (!Number.isFinite(selectedAt) || selectedAt >= started))
          || (changed && (!Number.isFinite(changedAt) || changedAt >= started))
          || (!!node.codex_config_profile?.trim() && node.codex_config_profile.trim() !== observed.profile)) {
          permissionContinuity = { state: "selection_used", detail: "The current saved permission choice or declared successor profile was used instead of carrying the predecessor policy. Native successor permissions are unverified." };
        } else {
          codexRebuildPermissions = observed.envelope;
          permissionContinuity = { state: "emitted", detail: "The observed predecessor approval and sandbox policy was emitted for the successor, without fresh-launch grants. Native successor equivalence is not verified." };
        }
      } else permissionContinuity = { state: "unverified", detail: `${observed.reason} Existing launch behaviour was used; permissions were not verified or carried.` };
    }
    const occupantGeneration = this.sessionRegistry.reserveOccupantGeneration();
    const corePluginDir = seatCorePluginDir(node, this.db, undefined, this.pluginsDir);
    // OPR.0.7.0.13 — the successor is the same seat, so it gets the same skill storage.
    const seatSkillDir = seatSkillPluginDirForNode(this.db, node.id);
    // OPR.0.7.0.9: the seat's own launch additions reach the successor as they do any launch; a missing or refused
    // copy is named on the result.
    const seatAdditions = node.runtime === "claude-code" ? seatLaunchAdditionsForLaunch(this.db, node.id) : { missing: [] as string[], refused: [] as string[] };
    const additionPluginDirs = seatAdditions.additions?.pluginDirs ?? [];
    // #875, #2456: a successor's launch carries no guidance of its own, whatever the runtime, so the seat's missing blocks
    // go back first, as an exact resume puts them back: a Codex seat whose launch sent them as developer instructions,
    // or any seat rebuilt into a working directory that doesn't hold them. A block OpenRig wrote whose source changed is
    // refreshed; one left as it is (edited, or possibly stale) is named here and in the successor's packet.
    const guidancePutBack = this.putBackGuidance(node.id, node.cwd, statusResult.status.rig_id);
    const codexGuidance: CodexGuidanceObservation = {};
    if (node.runtime === "codex" && node.cwd) {
      recordCodexGuidanceWrite(codexGuidance, nodePath.join(node.cwd, "AGENTS.md"), guidancePutBack.codexGuidanceBytes);
    }
    const guidanceNote = keptGuidanceSeatLine(guidancePutBack.notes);
    // #2456: a fresh or rebuild successor is a new conversation no start delivered to, so its first turn points to the seat's
    // send_text startup files, role first. A fork carries its parent's conversation; a discovered successor was prepared.
    const startupFiles = parsed.source.mode === "fresh" || parsed.source.mode === "rebuild" ? this.startupTextFiles(node.id) : [];
    const startedWithoutRequired = [...guidancePutBack.startedWithoutRequired,
      ...startupFiles.filter((file) => file.required && !file.present).map((file) => file.absolutePath)];
    const launchAdditionNotes = [
      ...seatAdditions.missing.map((file) => `seat_launch_addition_missing: ${file} is not in this seat's storage; the successor launched without it`),
      ...seatAdditions.refused.map((reason) => `seat_launch_addition_refused: ${reason}; the successor launched without it`),
      ...guidancePutBack.notes.map((note) => `guidance_put_back: ${note}`),
    ];
    const codexCorePluginDir = seatCodexCorePluginDir(node, this.db, undefined, this.pluginsDir);
    // #2426: in-place replacement drops OpenRig's earlier copies once the predecessor has exited and before respawn.
    // A staged Claude fork has no such gap, so it leaves both occupants' shared skill storage alone.
    const coreCopyNotes: string[] = [];
    // OPR.0.7.0.9: the successor's conversation start: a fresh one starts with today's prompt; a fork inherits its
    // parent's recorded start (or none). Best-effort: without it, a later resume reports unknown.
    const recordPrompt = (token: string): void => {
      if (!seatAdditions.additions?.appendSystemPromptFile) return;
      try {
        if (forkSource) recordForkConversationPromptForNode(this.db, node.id, token, forkSource.value);
        else recordConversationPromptForNode(this.db, node.id, token);
      } catch { /* best-effort */ }
    };
    const readAuthoredRecapInfo = () => {
      // OPR.0.5.3.5 mini-req 7 — the authored recap pointer leg, resolved through the injected
      // reader; every outcome labeled (present with chain depth / named absence / omitted when
      // the resolver itself is absent).
      let authoredRecapInfo: { authoredRecap?: { address: string; chainLength: number }; authoredRecapAbsentReason?: string } | null = null;
      if (this.authoredRecapResolver) {
        const authored = this.authoredRecapResolver(input.seatRef);
        authoredRecapInfo = "address" in authored
          ? { authoredRecap: authored }
          : { authoredRecapAbsentReason: authored.absentReason };
      }
      return authoredRecapInfo;
    };
    const packetAtLaunch = parsed.source.mode === "fresh" && this.successorLauncher.usesFirstInput(node.runtime);
    let authoredRecapInfo = packetAtLaunch ? readAuthoredRecapInfo() : null;
    const resolvedRecap = "recap" in predecessorRecapResolution ? predecessorRecapResolution : null;
    const freshPacketInfo = {
      runtime: node.runtime, seatRef: input.seatRef, reason, departingSession: latestSession.session_name, capturedContext,
      recap: resolvedRecap?.recap, recordPath: resolvedRecap?.recordPath,
      recapUnavailableReason: resolvedRecap ? undefined : (predecessorRecapResolution as { unavailableReason: string }).unavailableReason,
      ...(guidanceNote ? { guidanceNote } : {}), startupFiles,
    };
    const firstInputText = packetAtLaunch
      ? buildRestorePacket({ ...freshPacketInfo, ...(authoredRecapInfo ?? {}), handoverAt: this.now().toISOString() }) : undefined;
    const launchRequest: Parameters<SuccessorSessionLauncher["createSuccessor"]>[0] = {
      ...(firstInputText !== undefined ? { firstInputText } : {}),
      // Seam B: the successor is the SAME seat continuing — persisted policy posture carries.
      // 0.5.2-07 model fidelity: carry the seat's SPEC-pinned model so the successor launch reads the
      // spec (else the running topology drifts from the founder-designed one at every handover).
      // A4-profile: likewise carry the codex config profile (adapter emits -p) — the restore path
      // already threads it; handover must too, or a profile-pinned codex seat reverts at handover.
      node: { id: node.id, runtime: node.runtime, cwd: node.cwd, ...(codexGuidance.written ? { codexGuidance } : {}), ...(codexRebuildPermissions ? { codexRebuildPermissions } : {}), ...(seatAdditions.additions ? { launchAdditions: seatAdditions.additions } : {}), ...(launchWrapper?.length ? { launchWrapper } : {}), claudePermissions: permissionOverride.claudePermissions, claudeAutoMode: permissionOverride.claudeAutoMode, claudeMcp, codexPermissions: permissionOverride.codexPermissions, kernelAuthority: permissionOverride.kernelAuthority, teamPermissionDefault: permissionOverride.teamPermissionDefault, ...(permissionOverride.claudeNativeDefault ? { claudeNativeDefault: true } : {}), automaticPermissionFallback: permissionOverride.automaticPermissionFallback, nonInterruptive: this.rigRepo.getRigNonInterruptive(statusResult.status.rig_id), launchPosture: effectivePosture, ...(effectivePermissionMode ? { permissionMode: effectivePermissionMode } : {}), model: node.model, effort: readSeatEffort(this.db, node.id)?.effective ?? undefined, advisor: node.advisor ?? undefined, codexConfigProfile: node.codex_config_profile ?? undefined, permissionPolicy: node.permission_policy ?? undefined, logicalId: statusResult.status.logical_id, seatEnv: withPluginDirs(this.rigRepo.getEffectiveSeatEnv(node.id), [corePluginDir, seatSkillDir, ...additionPluginDirs]), ...((corePluginDir || codexCorePluginDir) && node.cwd ? { seatProjectDir: node.cwd } : {}) },
      departingSessionName: latestSession.session_name,
      occupantGeneration,
      // OPR.0.5.5.5: a fork-sourced successor launches as a NATIVE FORK of the
      // resolved id — it carries the incumbent context from its first byte.
      ...(forkSource ? { forkSource } : {}),
      onReplacementStarted: () => {
        if (predecessorGeneration) this.appliedLaunchObservations.invalidateGeneration(predecessorGeneration);
        if (predecessorGeneration && this.retireRebuildHistory) {
          try { coreCopyNotes.push(...this.retireRebuildHistory(input.seatRef, predecessorGeneration)); }
          catch (error) { coreCopyNotes.push(`Rebuild recap history retained: ${error instanceof Error ? error.message : String(error)}`); }
        }
        if (corePluginDir) coreCopyNotes.push(...retireSeatCoreSkillCopiesForNode(this.db, node.id, corePluginDir));
      },
    };
    if (parsed.source.mode === "fork" && forkSource && node.runtime === "claude-code"
      && this.sessionRegistry.getBindingForNode(node.id)?.tmuxPane) {
      return this.handoverStagedClaudeFork({
        seatRef: input.seatRef, status: statusResult.status, node, latestSession, source: parsed.source,
        forkSource, reason, operator, launchRequest, launchAdditionNotes, startedWithoutRequired, recordPrompt, corePluginDir,
      });
    }
    const launch = await this.successorLauncher.createSuccessor(launchRequest);
    const firstInput = firstInputText !== undefined ? launch.firstInput : undefined;
    if (firstInput) {
      this.eventBus.emit({ type: "seat.handover_first_input_passed", rigId: statusResult.status.rig_id, nodeId: node.id,
        occupantGeneration, ...firstInput, consumption: "unconfirmed",
        launchCommand: launch.ok || launch.successorLaunched ? "accepted" : "unconfirmed", binding: "not_committed" });
    }
    // #3915: the warnings this launch raised: openrig-core's copy notes (from retiring its copies before the successor
    // starts), then the launch's own, such as an unreadable environment marker's. A failure from here on reports them
    // as a success does.
    const guidanceBudgetNote = codexGuidanceWarning(codexGuidance);
    const raisedWarnings = [...(guidanceBudgetNote ? [`${node.id}: ${guidanceBudgetNote}`] : []), ...coreCopyNotes, ...(launch.warnings ?? [])];
    if (!launch.ok) {
      // #3253: a respawn that went on without the seat's limit says so in the failure too.
      const limitsFailure = launch.processLimits ? { processLimits: launch.processLimits } : {};
      // #3915: and the warnings it raised.
      const warningsFailure = raisedWarnings.length ? { warnings: raisedWarnings } : {};
      // #2985: the harness was launched into the respawned pane and only readiness failed. The previous occupant is
      // already ended and the successor may come up (or already be working) there, but the handover never commits,
      // so its generation is never registered. Retrying the handover would end it, so the guidance says what may be
      // in the pane instead of "retry". It claims only what holds for every runtime (a Codex successor's hooks are
      // not held back by generation_uncommitted, which is Claude-only).
      if (launch.step === "start_agent" && launch.replacementStarted && launch.successorLaunched) {
        const pane = launch.tmuxPane ?? "unknown";
        const session = latestSession.session_name;
        const quoted = shellQuote(session);
        const failedToken = this.successorLaunchToken(forkSource, launch.resumeToken, launch.resumeType, latestSession.id);
        const recorded = launch.tmuxPane ? this.recordUnadoptedSuccessor({ node, latestSession, occupantGeneration,
          predecessorGeneration, sourceRaw: parsed.source.raw, reason, operator, pane: launch.tmuxPane, launchToken: failedToken,
          contextDelivery: firstInput ? "unconfirmed" : "not_sent", departingProcess: launch.retireeExit === "forced" ? "ended-forced" : "ended-graceful",
          launchAdditionNotes, startedWithoutRequired, appliedLaunch: launch.appliedLaunch ?? null, launchedExecutable: launch.launchedExecutable ?? null,
          failedStep: launch.step, failureCode: launch.code }) : false;
        // The conversation start a committed handover records before its commit, recorded for the successor that may run.
        if (recorded && failedToken) recordPrompt(failedToken.token);
        // With the attempt recorded, the guidance gains the --recover line in front.
        const unadoptedNote = `${firstInput ? "The restore packet was passed at launch, but submission and consumption are unconfirmed. " : ""}The handover was not committed: the seat's registry binding is unchanged and OpenRig has not registered the successor as the seat's occupant. The previous occupant was already ended, and a successor was launched in pane "${pane}" of ${session}; it may still be starting there or already working. Look at the pane before acting: rig capture ${quoted}. Another handover, or rig seat launch ${quoted} --fresh --stop --reason "<why>", ends that successor if it goes ahead. Shell-looking output alone does not confirm that the successor has stopped; check the launch and process state before another handover.`;
        return {
          ok: false,
          code: "successor_create_failed",
          message: `Handover failed at step "${launch.step}": ${launch.message}`,
          replacementStarted: true,
          ...(launch.tmuxPane ? { successorPane: launch.tmuxPane } : {}),
          ...limitsFailure,
          ...warningsFailure,
          guidance: (recorded
            ? `${this.recoverLine(quoted)} ${unadoptedNote}`
            : unadoptedNote),
        };
      }
      return {
        ok: false,
        code: "successor_create_failed",
        message: `Handover failed at step "${launch.step}": ${launch.message}`,
        // The registry binding is unchanged (commit never ran). A resolve_pane failure leaves the live
        // retiree wholly untouched; a failure after the in-place respawn leaves the seat re-wakeable from
        // its provider session file (never destroyed). Inspect tmux/daemon logs and retry.
        ...limitsFailure,
        ...warningsFailure,
        guidance: (firstInput
          ? "The seat's registry binding is unchanged. If the failure was after the in-place respawn, the seat is re-wakeable from its provider session file. The restore packet was passed at launch, but submission and consumption are unconfirmed. Inspect the pane and launch logs; do not resend the packet or repeat the handover on that basis."
          : !launch.replacementStarted
          ? `The handover didn't end the predecessor, and its binding is unchanged. ${launch.message}`
          : "The seat's registry binding is unchanged. If the failure was after the in-place respawn, the seat is re-wakeable from its provider session file. Inspect tmux/daemon logs and retry."),
      };
    }

    // 3. fresh: deliver the captured restore packet to the live successor BEFORE
    //    continuity verify (a blank occupant is a relaunch, not a handover).
    //    discovered is operator-prepared and needs no delivery.
    let contextDelivered = false;
    let restorePacket: SeatHandoverMutationResult["restorePacket"];
    if (!packetAtLaunch) authoredRecapInfo = readAuthoredRecapInfo();
    if (parsed.source.mode === "fresh" && firstInput) {
      restorePacket = { status: "unconfirmed", firstInput, consumption: "unconfirmed",
        reason: "The complete restore packet was passed at launch; submission and consumption are unconfirmed. Do not resend it or repeat the handover on that basis." };
    } else if (parsed.source.mode === "fresh") {
      const delivered = await this.deliverRestorePacket(launch.tmuxSession, { ...freshPacketInfo, ...(authoredRecapInfo ?? {}) });
      if (!delivered.ok) {
        // Partial: the successor is live in the preserved pane but the context packet never landed —
        // unwind the discovery candidate (cleanup marks it vanished; it NEVER kills the preserved seat)
        // and leave the binding unchanged (no false-green). The seat is re-wakeable from its session file.
        await this.successorLauncher.cleanup(launch.tmuxSession, launch.discoveredId, launch.activityGrantId);
        const failedToken = this.successorLaunchToken(forkSource, launch.resumeToken, launch.resumeType, latestSession.id);
        const recorded = this.recordUnadoptedSuccessor({ node, latestSession, occupantGeneration, predecessorGeneration,
          sourceRaw: parsed.source.raw, reason, operator, pane: launch.tmuxPane, launchToken: failedToken,
          contextDelivery: "unconfirmed", departingProcess: launch.retireeExit === "forced" ? "ended-forced" : "ended-graceful",
          launchAdditionNotes, startedWithoutRequired, appliedLaunch: launch.appliedLaunch ?? null,
          launchedExecutable: launch.launchedExecutable ?? null, failedStep: "deliver-restore-packet", failureCode: "context_delivery_failed" });
        if (recorded && failedToken) recordPrompt(failedToken.token);
        return {
          ok: false,
          code: "context_delivery_failed",
          message: `Handover failed at step "deliver-restore-packet": ${delivered.message}`,
          ...(launch.processLimits ? { processLimits: launch.processLimits } : {}),
          ...(raisedWarnings.length ? { warnings: raisedWarnings } : {}),
          guidance: recorded
            ? `${this.recoverLine(shellQuote(latestSession.session_name))} The successor candidate was unwound and the seat's binding is unchanged. The successor is live in pane "${launch.tmuxPane}" without its restore packet; ${NO_RETRY}`
            : "The successor candidate was unwound and the seat's binding is unchanged; the seat is re-wakeable from its provider session file. Retry after tmux delivery is healthy.",
        };
      }
      if (delivered.confirmation === "unconfirmed") {
        restorePacket = { status: "unconfirmed", reason: delivered.reason };
      } else {
        if (delivered.confirmation === "accepted") restorePacket = { status: "accepted", reason: delivered.reason };
        contextDelivered = true;
      }
    }

    // OPR.0.5.5.5 — per-source execution outcome, recorded on the result so the
    // operator sees exactly what carried context (fork origin / primed set).
    let sourceOutcome: SeatHandoverMutationResult["sourceOutcome"];
    // A fork's own id is never its parent's (the fork source) or the retiring occupant's; either answer
    // from the launch-time capture is treated as not captured.
    const launchToken = this.successorLaunchToken(forkSource, launch.resumeToken, launch.resumeType, latestSession.id, launch.resumeProvenance);
    const forkOwnId = forkSource ? launchToken?.token ?? null : null;
    // OPR.0.7.0.9: the successor's conversation start: a fresh one starts with today's prompt; a fork inherits its
    // parent's recorded start (or none).
    if (launchToken) recordPrompt(launchToken.token);
    if (parsed.source.mode === "fork" && forkSource) {
      // A fork whose own conversation id wasn't captured at launch commits with no resume token and
      // says so: its exact resumability isn't established until the id is recorded.
      sourceOutcome = forkOwnId
        ? { mode: "fork", forkedFrom: parsed.source.ref ?? latestSession.session_name, forkId: "captured" }
        : { mode: "fork", forkedFrom: parsed.source.ref ?? latestSession.session_name, forkId: "pending",
            limit: "The fork's own conversation id wasn't captured at launch, so no resume token is recorded for this seat. It may stay unrecorded (for example when the process has logged more than one conversation); `rig ps --nodes --json` shows whether one has been. Until it is, exact resumption of this conversation isn't established, and a restore of the seat can't resume it; what restore does instead follows the seat's restore policy." };
    }
    if (parsed.source.mode === "rebuild") {
      // rebuild: the successor is a FRESH conversation primed from the seat's
      // durable chain — the live incumbent's context is deliberately not
      // trusted. The executed set, its gaps, and an empty chain are all named.
      const chain = this.rebuildPrimingResolver
        ? await this.rebuildPrimingResolver(input.seatRef, occupantGeneration, rebuildPredecessor!)
        : { emptyReason: "no rebuild priming resolver wired on this daemon" };
      let primedArtifacts: Array<{ address: string; label: string; optional?: true }> = [];
      let gaps: string[] = [];
      let emptyChainReason: string | undefined;
      if ("artifacts" in chain && chain.artifacts.length > 0) {
        const resolved = resolveRebuildArtifacts(
          { mode: "rebuild", ref: { kind: "artifact_set", value: chain.artifacts.map((artifact) => artifact.address) } },
          { exists: this.rebuildArtifactExists },
        );
        gaps = [...resolved.gaps, ...(chain.historyGap ? [chain.historyGap] : []), ...(chain.packetGap ? [chain.packetGap] : [])];
        if (resolved.ok) {
          const present = new Set(resolved.files.map((file) => file.absolutePath));
          primedArtifacts = chain.artifacts.filter((artifact) => present.has(artifact.address));
        } else {
          emptyChainReason = resolved.error;
        }
      } else {
        emptyChainReason = "artifacts" in chain ? "the durable chain resolved to zero artifacts" : chain.emptyReason;
      }
      sourceOutcome = { mode: "rebuild", primedArtifacts, gaps, ...(permissionContinuity ? { permissions: permissionContinuity } : {}),
        ...(node.runtime === "codex" ? { model: { requested: node.model?.trim() || null, predecessorCompared: false as const } } : {}),
        ...(emptyChainReason ? { emptyChainReason } : {}) };
      const delivered = await this.deliverRebuildPrimingPacket(launch.tmuxSession, {
        runtime: node.runtime,
        seatRef: input.seatRef,
        reason,
        departingSession: latestSession.session_name,
        primedArtifacts,
        gaps,
        emptyChainReason,
        ...(guidanceNote ? { guidanceNote } : {}),
        startupFiles,
      });
      if (!delivered.ok) {
        // Same partial-state contract as the fresh packet: unwind the candidate,
        // binding unchanged, seat re-wakeable — never a false complete.
        await this.successorLauncher.cleanup(launch.tmuxSession, launch.discoveredId, launch.activityGrantId);
        const recorded = this.recordUnadoptedSuccessor({ node, latestSession, occupantGeneration, predecessorGeneration,
          sourceRaw: parsed.source.raw, reason, operator, pane: launch.tmuxPane, launchToken,
          contextDelivery: "unconfirmed", departingProcess: launch.retireeExit === "forced" ? "ended-forced" : "ended-graceful",
          launchAdditionNotes, startedWithoutRequired, appliedLaunch: launch.appliedLaunch ?? null,
          launchedExecutable: launch.launchedExecutable ?? null, sourceOutcome, failedStep: "deliver-rebuild-priming", failureCode: "context_delivery_failed" });
        return {
          ok: false,
          code: "context_delivery_failed",
          message: `Handover failed at step "deliver-rebuild-priming": ${delivered.message}`,
          ...(launch.processLimits ? { processLimits: launch.processLimits } : {}),
          ...(raisedWarnings.length ? { warnings: raisedWarnings } : {}),
          guidance: recorded
            ? `${this.recoverLine(shellQuote(latestSession.session_name))} The discovery candidate was marked vanished and the seat's binding is unchanged; the seat is re-wakeable from its provider session file. The successor may still process the priming packet. Inspect the successor's screen and resolve its state before another attempt; ${NO_RETRY}`
            : "The discovery candidate was marked vanished and the seat's binding is unchanged; the seat is re-wakeable from its provider session file. The successor may still process the priming packet. Inspect the successor's screen and resolve its state before another attempt; retry only after tmux delivery is healthy.",
        };
      }
      if (delivered.confirmation === "unconfirmed") {
        restorePacket = { status: "unconfirmed", reason: delivered.reason };
      } else {
        if (delivered.confirmation === "accepted") restorePacket = { status: "accepted", reason: delivered.reason };
        contextDelivered = true;
      }
    }

    // 4. Verify continuity + rebind via the EXISTING discovered->commit path.
    //    On any failure, unwind the created successor (no binding to unwind).
    return this.finalizeWithDiscovered({
      seatRef: input.seatRef,
      status: statusResult.status,
      node,
      latestSession,
      discoveredRef: launch.discoveredId,
      reportedSource: parsed.source,
      reason,
      operator,
      contextDelivered,
      departingProcess: launch.retireeExit === "forced" ? "ended-forced" : "ended-graceful",
      ...(launch.retireeExitDetail ? { departingProcessDetail: launch.retireeExitDetail } : {}),
      restorePacket,
      packetHasRecap: parsed.source.mode === "fresh" && !!(freshPacketInfo.recap?.length && freshPacketInfo.recordPath),
      // B2 (launched/fresh): the launch-scraped resume token captured by the
      // successor launcher is persisted atomically at commit (provenance scrape).
      launchToken,
      ...(launch.communityHarness ? { launchedHarness: launch.communityHarness } : {}),
      occupantGeneration,
      appliedLaunch: launch.appliedLaunch ?? null,
      sourceOutcome,
      launchAdditionNotes,
      startedWithoutRequired,
      launchWarnings: raisedWarnings,
      ...(launch.processLimits ? { processLimits: launch.processLimits } : {}),
      cleanup: () => this.successorLauncher.cleanup(launch.tmuxSession, launch.discoveredId, launch.activityGrantId),
      // #2861 item 2: finalization can still fail once the successor is ready in the respawned pane.
      recordFailure: (failureCode) => RECOVERABLE_FINALIZE_CODES.has(failureCode) && this.recordUnadoptedSuccessor({ node,
        latestSession, occupantGeneration, predecessorGeneration, sourceRaw: parsed.source.raw, reason, operator,
        pane: launch.tmuxPane, launchToken,
        contextDelivery: contextDelivered ? "delivered" : restorePacket?.status === "unconfirmed" ? "unconfirmed" : "not_sent",
        departingProcess: launch.retireeExit === "forced" ? "ended-forced" : "ended-graceful",
        launchAdditionNotes, startedWithoutRequired, appliedLaunch: launch.appliedLaunch ?? null,
        launchedExecutable: launch.launchedExecutable ?? null, sourceOutcome, failedStep: "finalize", failureCode }),
    });
  }

  /** Claude may accept a fork at its prompt before it saves a conversation. Try the next fork beside
   *  the incumbent, and keep the incumbent pane alive until the ordinary handover commit succeeds. */
  private async handoverStagedClaudeFork(input: {
    seatRef: string;
    status: SeatStatus;
    node: NodeRow;
    latestSession: SessionRow;
    source: SeatHandoverSource;
    forkSource: NonNullable<Parameters<SuccessorSessionLauncher["createSuccessor"]>[0]["forkSource"]> & { value: string };
    reason: string;
    operator: string | null;
    launchRequest: Parameters<SuccessorSessionLauncher["createSuccessor"]>[0];
    launchAdditionNotes: string[];
    startedWithoutRequired: string[];
    recordPrompt: (token: string) => void;
    corePluginDir: string | undefined;
  }): Promise<SeatHandoverResult> {
    const { node, latestSession, launchRequest } = input;
    const canonicalSession = latestSession.session_name;
    const generation = launchRequest.occupantGeneration;
    const predecessorGeneration = this.sessionRegistry.currentOccupantTenure(node.id)?.generationUuid;
    const predecessorPane = this.sessionRegistry.getBindingForNode(node.id)?.tmuxPane;
    const unchanged = "The current conversation and seat binding were kept.";
    const skillCopyNote = input.corePluginDir ? deferredCoreSkillCopyNoteForNode(this.db, node.id, input.corePluginDir) : undefined;
    const warnings = skillCopyNote ? [skillCopyNote] : [];
    const fail = (message: string, guidance = unchanged): Extract<SeatHandoverResult, { code: "successor_create_failed" }> =>
      ({ ok: false, code: "successor_create_failed", message, guidance, ...(warnings.length ? { warnings } : {}) });
    if (!generation || !predecessorPane) return fail("The current seat pane or successor generation could not be established.");
    const stagePrefix = `openrig-fork-${node.id.toLowerCase()}`;
    const stagingSession = `${stagePrefix}-${generation.toLowerCase()}`;
    warnings.push(...await this.reconcileClaudeForkStages(node.id, canonicalSession, stagePrefix, latestSession.id));

    let stagingPane: string | undefined;
    const beforeTranscript = this.claudeForkTranscript(node, latestSession.id);
    const stage: ClaudeForkStage = { canonical: canonicalSession, predecessorSessionId: latestSession.id,
      predecessorPane, generation };
    const launch = await this.successorLauncher.stageSuccessor({
      node: launchRequest.node, canonicalSession, stagingSession, occupantGeneration: generation,
      forkSource: input.forkSource,
      stagingEnv: { [FORK_STAGE]: JSON.stringify(stage) },
      onPaneCreated: (pane) => { stagingPane = pane; },
      staged: { ...(predecessorGeneration ? { binding: { claudeForkFrom: {
        session: canonicalSession, pane: predecessorPane, generation: predecessorGeneration,
      } } } : {}), prepare: async (binding, adapter) => {
        const check = await adapter.preflightLaunch?.(binding);
        if (check && !check.ok) throw new Error(check.error);
        return check?.warnings ?? [];
      } },
    });
    warnings.push(...(launch.notes ?? []));
    if (!launch.ok) {
      const retired = stagingPane ? await this.successorLauncher.retireStagedClaudePane(stagingSession, stagingPane) : null;
      return { ...fail(launch.message, retired?.ok === false ? `${unchanged} Check staging session "${stagingSession}": ${retired.message}` : unchanged),
        ...(launch.processLimits ? { processLimits: launch.processLimits } : {}) };
    }

    const successorPane = launch.tmuxPane;
    const token = this.successorLaunchToken(input.forkSource, launch.resumeToken, launch.resumeType, latestSession.id, launch.resumeProvenance);
    const sourceOutcome = {
      mode: "fork", forkedFrom: input.source.ref ?? canonicalSession, forkId: token ? "captured" : "pending",
      claudeFork: { source: "reopened", successor: claudeForkStorage(nodePath.resolve(node.cwd ?? process.cwd(),
        claudeConfigRootFor(this.db, node.id), "projects"), token?.token) },
    } as const;
    const readMovement = () => this.readClaudeForkMovement(canonicalSession, stagingSession, predecessorPane, successorPane);
    const boundTo = (pane: string, expectedGeneration: string | undefined) => {
      const binding = this.sessionRegistry.getBindingForNode(node.id);
      return binding?.tmuxSession === canonicalSession && binding.tmuxPane === pane
        && this.sessionRegistry.currentOccupantTenure(node.id)?.generationUuid === expectedGeneration;
    };
    const finishCommittedFork = () => {
      const binding = this.sessionRegistry.getBindingForNode(node.id);
      if (!binding || !boundTo(successorPane, generation)) return false;
      launch.finishFork?.({ ...binding, cwd: node.cwd ?? "", launchGeneration: generation });
      return true;
    };
    let discoveredId: string | undefined;
    const abandon = async () => {
      const unresolved = `The pane exchange or seat binding could not be verified; both panes were left running. Inspect "${canonicalSession}" and "${stagingSession}".`;
      const committed = `The successor is already bound. Inspect "${stagingSession}" for the previous conversation.`;
      if (finishCommittedFork()) return committed;
      let movement = await readMovement();
      if (finishCommittedFork()) return committed;
      if (!boundTo(predecessorPane, predecessorGeneration) || movement.kind === "unknown") return unresolved;
      if (movement.kind === "exchanged") {
        // The first swap may have moved the panes without updating the adapter's custody record.
        const adopted = await this.tmuxAdapter.adoptRuntimeSwitchStaging({
          nodeId: node.id, stagingSession, pane: predecessorPane, generations: [generation],
        });
        if (finishCommittedFork()) return committed;
        if (!boundTo(predecessorPane, predecessorGeneration)) return unresolved;
        if (!adopted.ok) return unresolved;
        try {
          await this.tmuxAdapter.swapRuntimeSwitchPanes({
            nodeId: node.id, canonicalSession, stagingSession, canonicalPane: successorPane, stagedPane: predecessorPane,
            allowOtherCanonicalPanes: true, restoreClaudeFork: true,
          });
        } catch { /* Observe the effect below. */ }
        movement = await readMovement();
        if (finishCommittedFork()) return committed;
        if (!boundTo(predecessorPane, predecessorGeneration) || movement.kind === "unknown") return unresolved;
        if (movement.kind === "exchanged") {
          return `The incumbent remains in "${stagingSession}" and the replacement remains in "${canonicalSession}". The reverse exchange did not move them.`;
        }
        // A lost reverse reply also leaves stale in-memory staging custody.
        const restored = await this.tmuxAdapter.adoptRuntimeSwitchStaging({
          nodeId: node.id, stagingSession, pane: successorPane, generations: [generation],
        });
        if (finishCommittedFork()) return committed;
        if (!boundTo(predecessorPane, predecessorGeneration) || !restored.ok) return unresolved;
      }
      if (discoveredId) this.discoveryRepo.markVanished([discoveredId]);
      if (launch.activityGrantId) new ActivityGrantStore(this.db).revoke({ grantId: launch.activityGrantId }, "fork_cutover_abandoned");
      const retired = await this.successorLauncher.retireStagedClaudePane(stagingSession, successorPane);
      return retired.ok ? unchanged : `${unchanged} Check staging session "${stagingSession}": ${retired.message}`;
    };
    let result: SeatHandoverResult;
    let movementWarning: string | undefined;
    try {
      // Through a daemon restart the staging session retains the two exact pane IDs and the
      // reserved generation. Record the candidate before it can move out of staging.
      await this.tmuxAdapter.setSessionEnv(stagingSession, FORK_STAGE_PANE, successorPane);
      const discovered = this.discoveryRepo.upsertDiscoveredSession({
        tmuxSession: canonicalSession, tmuxPane: successorPane, runtimeHint: "claude-code",
        confidence: "high", cwd: node.cwd ?? undefined,
      });
      discoveredId = discovered.id;
      result = await this.finalizeWithDiscovered({
        seatRef: input.seatRef, status: input.status, node, latestSession, discoveredRef: discovered.id,
        reportedSource: input.source, reason: input.reason, operator: input.operator,
        contextDelivered: false, departingProcess: "not-touched", launchToken: token, occupantGeneration: generation,
        appliedLaunch: launch.appliedLaunch ?? null, sourceOutcome,
        launchAdditionNotes: input.launchAdditionNotes, startedWithoutRequired: input.startedWithoutRequired,
        launchWarnings: warnings,
        processLimits: launch.processLimits, cleanup: null,
        copySeatFolderEnvFrom: stagingSession,
        beforeCommit: async () => {
          const ready = await launch.recheckReady?.();
          if (!ready?.ready) return { ok: false, message: ready?.reason ?? "Claude fork readiness could not be rechecked." };
          const afterTranscript = this.claudeForkTranscript(node, latestSession.id);
          if (!beforeTranscript || !afterTranscript || beforeTranscript.path !== afterTranscript.path
            || beforeTranscript.stat.dev !== afterTranscript.stat.dev || beforeTranscript.stat.ino !== afterTranscript.stat.ino
            || afterTranscript.stat.size < beforeTranscript.stat.size) {
            movementWarning = "Whether the previous Claude conversation advanced during staging is unknown.";
          } else if (afterTranscript.stat.size > beforeTranscript.stat.size) {
            movementWarning = `The previous Claude transcript grew during staging. It was last written at ${afterTranscript.stat.mtime.toISOString()}. Later turns may only be in "${afterTranscript.path}".`;
          }
          return this.tmuxAdapter.swapRuntimeSwitchPanes({
            nodeId: node.id, canonicalSession, stagingSession, canonicalPane: predecessorPane, stagedPane: successorPane,
            allowOtherCanonicalPanes: true,
          });
        },
        afterCommit: finishCommittedFork,
        expectedPredecessor: { pane: predecessorPane, generation: predecessorGeneration },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return fail(message, await abandon().finally(() => launch.finishFork?.()));
    }
    if (!result.ok) {
      const guidance = await abandon().finally(() => launch.finishFork?.());
      return { ...result, guidance };
    }
    if ("result" in result) {
      if (movementWarning) result.result.warnings = [...(result.result.warnings ?? []), movementWarning];
      if (token) input.recordPrompt(token.token);
      const retired = await this.successorLauncher.retireStagedClaudePane(stagingSession, predecessorPane);
      result.result.sideEffects.departingProcess = retired.process.state;
      if (retired.process.detail) result.result.sideEffects.departingProcessDetail = retired.process.detail;
      if (!retired.ok) {
        result.result.sideEffects.stagingCleanup = { state: "leftover", session: stagingSession, detail: retired.message };
        result.result.warnings = [...(result.result.warnings ?? []),
          `The fork is bound. Staging session "${stagingSession}" could not be cleaned up: ${retired.message}`];
      }
    }
    return result;
  }

  private async reconcileClaudeForkStages(nodeId: string, session: string, prefix: string, sessionId: string): Promise<string[]> {
    let stages: string[];
    try {
      stages = (await this.tmuxAdapter.listSessions()).map(({ name }) => name)
        .filter(name => name === prefix || name.startsWith(`${prefix}-`));
    } catch {
      return [`Earlier Claude fork staging sessions for "${session}" could not be listed.`];
    }
    return this.settleClaudeForkStages(stages, { nodeId, session, sessionId });
  }

  /** Run the same stage settlement before daemon startup serves new lifecycle requests. */
  async recoverInterruptedClaudeForks(): Promise<string[]> {
    let stages: string[];
    try {
      stages = (await this.tmuxAdapter.listSessions()).map(({ name }) => name);
    } catch {
      return ["Claude fork staging sessions could not be listed."];
    }
    const warnings: string[] = [];
    for (const stage of stages) {
      const match = /^openrig-fork-([0-9a-hjkmnp-tv-z]{26})(?:-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})?$/.exec(stage);
      if (!match) continue;
      const row = this.db.prepare(`SELECT s.node_id, s.id, s.session_name FROM sessions s
        WHERE lower(s.node_id) = ? ORDER BY s.id DESC LIMIT 1`).get(match[1]) as
        { node_id: string; id: string; session_name: string } | undefined;
      warnings.push(...await this.settleClaudeForkStages([stage], row
        ? { nodeId: row.node_id, session: row.session_name, sessionId: row.id } : null));
    }
    return warnings;
  }

  private async settleClaudeForkStages(stages: string[],
    seat: { nodeId: string; session: string; sessionId: string } | null): Promise<string[]> {
    const warnings: string[] = [];
    for (const stage of stages) {
      let reason: string | null;
      try {
        reason = seat ? await this.settleClaudeForkStage(seat.nodeId, seat.session, stage, seat.sessionId)
          : "The seat's recorded session could not be found.";
      }
      catch { reason = "The stage could not be inspected or recovered."; }
      if (!reason) continue;
      let panes = "unknown";
      try { panes = (await this.tmuxAdapter.listPanes(stage, true)).map(({ id }) => id).join(", ") || "none found"; }
      catch { /* A lost route to the server must not authorize a cleanup. */ }
      warnings.push(`Earlier Claude fork staging session "${stage}" (panes: ${panes}) was left available: ${reason}`);
    }
    return warnings;
  }

  private async readClaudeForkMovement(canonicalSession: string, stagingSession: string,
    predecessorPane: string, successorPane: string | undefined): Promise<ClaudeForkMovement> {
    try {
      const [canonical, staged] = await Promise.all([
        this.tmuxAdapter.listPanes(canonicalSession, true),
        this.tmuxAdapter.listPanes(stagingSession, true),
      ]);
      const stagedPane = staged.length === 1 ? staged[0]?.id : undefined;
      // A window can be linked into two sessions. A shared pane doesn't prove an exchange.
      if (stagedPane && !canonical.some(({ id }) => id === stagedPane)) {
        if (stagedPane === predecessorPane && successorPane && canonical.some(({ id }) => id === successorPane)) {
          return { kind: "exchanged", canonicalPane: successorPane, stagedPane };
        }
        if (stagedPane !== predecessorPane && (!successorPane || stagedPane === successorPane)
          && canonical.some(({ id }) => id === predecessorPane)) {
          return { kind: "original", stagedPane };
        }
      }
    } catch { /* A lost read cannot authorize a reverse exchange or cleanup. */ }
    return { kind: "unknown" };
  }

  /** Recover an interrupted exchange from existing pane ownership and the committed seat binding.
   *  Before commit the old pane goes back. After commit only the staged old pane is retired. */
  private async settleClaudeForkStage(nodeId: string, session: string, staging: string, sessionId: string): Promise<string | null> {
    const presence = await this.tmuxAdapter.probeSession(staging);
    if (presence.state === "absent") return null;
    if (presence.state !== "present") return "The staging session's presence could not be established.";
    const [raw, successorPane] = await Promise.all([
      this.tmuxAdapter.getSessionEnv(staging, FORK_STAGE),
      this.tmuxAdapter.getSessionEnv(staging, FORK_STAGE_PANE),
    ]);
    const stage = readClaudeForkStage(raw);
    if (!stage || stage.canonical !== session
      || (successorPane !== undefined && !/^%\d+$/.test(successorPane))) {
      return "The interrupted fork's stage or exact panes could not be verified.";
    }
    const readMovement = () => this.readClaudeForkMovement(session, staging, stage.predecessorPane, successorPane);
    const movement = await readMovement();
    if (movement.kind === "unknown") return "The interrupted fork's stage or exact panes could not be verified.";
    const { stagedPane } = movement;
    const binding = this.sessionRegistry.getBindingForNode(nodeId);
    const bound = binding?.tmuxSession === session ? binding.tmuxPane : undefined;
    const beforeCommit = sessionId === stage.predecessorSessionId && bound === stage.predecessorPane;
    const afterCommit = !!successorPane && bound === successorPane
      && this.sessionRegistry.currentOccupantTenure(nodeId)?.generationUuid === stage.generation;
    if (!beforeCommit && !(afterCommit && movement.kind === "exchanged")) {
      return "The staging record no longer agrees with the seat binding and panes.";
    }
    const adopted = await this.tmuxAdapter.adoptRuntimeSwitchStaging({ nodeId, stagingSession: staging,
      pane: stagedPane, generations: [stage.generation] });
    if (!adopted.ok) return adopted.message ?? "Staging custody could not be recovered.";
    let retirePane = stagedPane;
    if (beforeCommit && movement.kind === "exchanged") {
      try {
        await this.tmuxAdapter.swapRuntimeSwitchPanes({ nodeId, stagingSession: staging, canonicalSession: session,
          canonicalPane: movement.canonicalPane, stagedPane, allowOtherCanonicalPanes: true, restoreClaudeFork: true });
      } catch { /* Observe the effect below. */ }
      const restored = await readMovement();
      const restoredBinding = this.sessionRegistry.getBindingForNode(nodeId);
      if (restored.kind !== "original" || restoredBinding?.tmuxSession !== session
        || restoredBinding.tmuxPane !== stage.predecessorPane) {
        return "The interrupted exchange could not be verified as reversed.";
      }
      const recovered = await this.tmuxAdapter.adoptRuntimeSwitchStaging({ nodeId, stagingSession: staging,
        pane: restored.stagedPane, generations: [stage.generation] });
      if (!recovered.ok) return recovered.message ?? "Staging custody could not be recovered.";
      retirePane = restored.stagedPane;
    }
    const retired = await this.successorLauncher.retireStagedClaudePane(staging, retirePane);
    return retired.ok ? null : retired.message;
  }

  /** Stat the exact incumbent file without reading its contents or waiting for another turn. */
  private claudeForkTranscript(node: NodeRow, sessionId: string) {
    try {
      const token = (this.db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(sessionId) as
        { resume_token: string | null } | undefined)?.resume_token;
      if (!token || !validateResumeToken("claude-code", token).ok) return null;
      const projects = nodePath.resolve(node.cwd ?? process.cwd(), claudeConfigRootFor(this.db, node.id), "projects");
      const path = findClaudeTranscriptByToken(projects, token, "require-complete");
      if (!path) return null;
      accessSync(path, constants.R_OK);
      const stat = statSync(path);
      return stat.isFile() ? { path, stat } : null;
    } catch { return null; }
  }

  /**
   * #2985 / #2861: adopts the running successor of a handover that failed after its in-place respawn, and keeps its
   * conversation, instead of a retry that ends it. The failed handover recorded its attempt (the generation it reserved
   * for the successor, the pane, and the session id the daemon generated for the launch). Under the seat's lifecycle
   * lease, this proves that the attempt still replaces the seat's current occupant and that the pane's one foreground
   * Claude, in two samples, is exactly that launch; then it commits the handover with the reserved generation, so the
   * successor's identity hooks are accepted from then on. It types nothing into the pane, respawns nothing and kills
   * nothing: a packet the failed handover didn't deliver is not delivered here, and the result says so.
   * A Codex successor is proven by the reserved generation its launch environment carries (a Codex launch names no
   * conversation). A Codex seat whose failed handover left no record (an older OpenRig recorded none) is recovered from
   * that evidence alone, with the facts only the record held said as unknown.
   */
  async recover(input: { seatRef: string; reason?: string | null; operator?: string | null; expectOccupant?: string }): Promise<SeatHandoverResult> {
    if (input.expectOccupant !== undefined) {
      return this.withExpectedOccupant(input, () => this.recover({ ...input, expectOccupant: undefined }));
    }
    const reason = input.reason?.trim() ?? "";
    if (!reason) {
      return { ok: false, code: "missing_reason", message: "A handover recovery needs a reason.",
        guidance: 'Pass --reason "<why>" with --recover.' };
    }
    const statusResult = this.statusService.getStatus(input.seatRef);
    if (!statusResult.ok) return statusResult;
    const node = this.lookupNode(statusResult.status);
    const guard = this.tmuxAdapter.deliveryGuard;
    if (guard && !guard.ownsLifecycle(node.id)) {
      return guard.lifecycle([node.id], () => this.recover(input));
    }
    const quotedSeat = shellQuote(input.seatRef);
    let attempt = openHandoverAttempt(this.db, node.id);
    // A Codex seat whose failed handover left no record (OpenRig recorded none for a Codex successor before): the attempt
    // is read from the pane's live process, which carries the occupant generation that handover reserved.
    if (!attempt && node.runtime === "codex") {
      const found = await this.codexUnrecordedAttempt(node, input.seatRef, reason, input.operator?.trim() || null);
      if (found && "result" in found) return found.result;
      attempt = found?.attempt ?? null;
    }
    if (!attempt) {
      return { ok: false, code: "no_handover_to_recover",
        message: node.runtime === "codex"
          ? `Seat "${input.seatRef}" has no failed handover whose successor could be adopted: none is recorded, and its pane holds no Codex carrying the occupant generation of a handover that never committed.`
          : `Seat "${input.seatRef}" has no failed handover whose successor could be adopted.`,
        guidance: `Only a handover that failed after launching its successor in the seat's pane leaves one to adopt (its failure says so). Inspect the seat with: rig seat status ${quotedSeat}` };
    }
    const latestSession = this.lookupLatestSession(node.id);
    if (!latestSession || !this.attemptStillCurrent(node.id, attempt)) {
      if (!attempt.evidence) closeHandoverAttempt(this.db, attempt.id, "abandoned", "another occupant took the seat after the failed handover");
      return { ok: false, code: "handover_attempt_superseded",
        message: `The failed handover of "${input.seatRef}" no longer replaces the seat's current occupant: another occupant took the seat after it.`,
        guidance: `Nothing was adopted, and the attempt is closed. Inspect the seat with: rig seat status ${quotedSeat}` };
    }
    if ((node.runtime !== "claude-code" && node.runtime !== "codex") || attempt.runtime !== node.runtime) {
      return { ok: false, code: "recover_runtime_unsupported",
        message: `Recovery adopts a Claude Code or Codex successor of the seat's own runtime; this seat's runtime is "${node.runtime ?? "unknown"}", and the failed handover launched "${attempt.runtime ?? "unknown"}".`,
        guidance: `Nothing was changed. Look at the pane before acting: rig capture ${quotedSeat}` };
    }
    if (node.runtime === "codex") {
      return this.recoverCodexSuccessor({ seatRef: input.seatRef, status: statusResult.status, node, latestSession, attempt, reason,
        operator: input.operator?.trim() || null });
    }
    const proof = await this.proveAttemptSuccessor(attempt, node.cwd ?? null);
    if (!proof.ok) {
      return { ok: false, code: "successor_identity_unproven", message: proof.message,
        guidance: "unprovable" in proof && proof.unprovable
          ? `Nothing was changed. The successor runs in the pane (rig capture ${quotedSeat}), but --recover can't prove it: two samples a few seconds apart found the same foreground with no Claude it recognizes. If the pane shows Claude has not started yet (a wrapper still waiting), run --recover again once it has; if Claude already runs there, running it again will not change that: the seat stays bound to its previous occupant, which the failed handover already ended. Another handover, or rig seat launch ${quotedSeat} --fresh --stop --reason "<why>", ends the running successor.`
          : `Nothing was changed. Look at the pane: rig capture ${quotedSeat}. If the successor is still starting, run the recovery again in a moment; another handover ends whatever runs there.` };
    }

    // Proven: the pane's process is the attempt's launch. It is committed through the same path as any handover, with
    // the generation the failed handover reserved for it (and passed in its env).
    const parsed = parseHandoverSource(attempt.sourceRaw);
    // #3218 item 2: the fork parent's current conversation, read from its own process, beside its records.
    const parentRef = parsed.ok && parsed.source.mode === "fork" ? parsed.source.ref ?? null : null;
    const parentNow = parentRef && (proof.currentToken || proof.onLaunchConversation || proof.currentUnread) && !isSelfFork(this.db, parentRef, attempt)
      ? await this.readForkParentNow(parentRef) : null;
    // #3044 2nd review: the conversation the proven successor holds now is the resume target, whosever it also is. With
    // its session file unread, the launch's conversation is recorded, so it is classified the same way (#3218 review).
    const held = proof.currentToken
      ? this.recoveredConversation(proof.currentToken, parsed.ok ? parsed.source : null, attempt, node.runtime, proof.launchForkParent ?? null, parentNow)
      : (proof.onLaunchConversation || proof.currentUnread) && parsed.ok && parsed.source.mode === "fork"
        ? this.sharedLaunchConversation(attempt, parsed.source, node.runtime, proof.launchForkParent ?? null, parentNow,
          proof.currentUnread ? "unread" : "on") : null;
    const reportedSource: SeatHandoverSource = parsed.ok ? parsed.source : { mode: "fresh", ref: null, raw: attempt.sourceRaw, defaulted: false };
    // The note is said once: in a fork's outcome (its limit), else as a warning. An unread current conversation is said
    // too (#3044 review :1050): the launch's is recorded, not confirmed.
    const warnings = [...(proof.currentUnread ? [UNREAD_CURRENT_CONVERSATION] : []), ...(held?.note && !held.forkRef ? [held.note] : [])];
    // The pane's discovery row, as the launch would have left it; a row this revives goes back to vanished on a refusal.
    const priorDiscovery = this.discoveryRepo.getByTmuxIdentity(attempt.canonicalSession, attempt.pane);
    const discovered = this.discoveryRepo.upsertDiscoveredSession({
      tmuxSession: attempt.canonicalSession,
      tmuxPane: attempt.pane,
      runtimeHint: (node.runtime ?? "unknown") as RuntimeHint,
      confidence: "high",
      cwd: node.cwd ?? undefined,
    });
    const revived = !priorDiscovery || priorDiscovery.status === "vanished";
    // The outcome the failed handover recorded (a rebuild's primed set, as executed then), else a fork's, rebuilt.
    const launchOutcome: SeatHandoverMutationResult["sourceOutcome"] = attempt.sourceOutcome ?? (reportedSource.mode === "fork"
      ? { mode: "fork", forkedFrom: reportedSource.ref ?? attempt.canonicalSession, forkId: "captured" } : undefined);
    // A fork successor on a conversation that is not its own fork (its parent's, or the retiring occupant's) reports no
    // distinct fork; one whose parent can't be resolved again keeps its launch's outcome, with the limit said.
    const sourceOutcome: SeatHandoverMutationResult["sourceOutcome"] = held?.forkRef && held.shared
      ? { mode: "fork", forkedFrom: held.forkRef, forkId: "none", limit: held.note }
      : held?.forkRef && held.note && launchOutcome?.mode === "fork" ? { ...launchOutcome, limit: held.note } : launchOutcome;
    return this.finalizeWithDiscovered({
      seatRef: input.seatRef,
      status: statusResult.status,
      node,
      latestSession: latestSession!,
      discoveredRef: discovered.id,
      reportedSource,
      reason,
      operator: input.operator?.trim() || null,
      contextDelivered: attempt.contextDelivery === "delivered",
      ...(attempt.contextDelivery === "unconfirmed"
        ? { restorePacket: { status: "unconfirmed" as const, reason: "the failed handover sent the context packet but couldn't confirm it landed" } } : {}),
      departingProcess: attempt.departingProcess,
      // #3044 review S2: the conversation the proven process holds now (a /clear rotates it; its SessionStart was held
      // back), else the one its launch named.
      launchToken: held
        ? { token: held.token, resumeType: "claude_id" }
        : { token: attempt.resumeToken!, ...(attempt.resumeType ? { resumeType: attempt.resumeType } : {}) },
      ...(warnings.length ? { launchWarnings: warnings } : {}),
      occupantGeneration: attempt.successorGeneration,
      appliedLaunch: attempt.appliedLaunch,
      sourceOutcome,
      launchAdditionNotes: attempt.launchAdditionNotes,
      startedWithoutRequired: attempt.startedWithoutRequired,
      cleanup: revived ? async () => { this.discoveryRepo.markVanished([discovered.id]); } : null,
      // A successor on an existing conversation (the retiring occupant's or its fork parent's) resumed it: neither a
      // fresh, a rebuilt nor a distinct forked one.
      recovered: { attempt, ...(held?.shared ? { continuity: "resumed" as const } : {}),
        ...(proof.currentUnread ? { conversationUnconfirmed: UNREAD_CURRENT_CONVERSATION } : {}) },
    });
  }

  /** A Codex successor: proven by the generation its launch environment carries (proveCodexSuccessor), then committed
   *  through the same path as a Claude recovery, typing nothing into the pane. Its conversation is the one the failed
   *  launch captured, else read after the commit (finalizeWithDiscovered), else said unread. */
  private async recoverCodexSuccessor(input: { seatRef: string; status: SeatStatus; node: NodeRow; latestSession: SessionRow;
    attempt: SeatHandoverAttempt; reason: string; operator: string | null }): Promise<SeatHandoverResult> {
    const { attempt, node } = input;
    const quotedSeat = shellQuote(input.seatRef);
    const proof = await this.proveCodexSuccessor(attempt);
    if (!proof.ok) {
      return { ok: false, code: "successor_identity_unproven", message: proof.message,
        guidance: `Nothing was changed. Look at the pane: rig capture ${quotedSeat}. If the successor is still starting, run the recovery again in a moment; another handover ends whatever runs there.` };
    }
    const parsed = parseHandoverSource(attempt.sourceRaw);
    // A recovery with no record reports the source the live process shows (a launch naming no conversation) and keeps the
    // record's own word, "unrecorded", as the source it was given.
    const reportedSource: SeatHandoverSource = parsed.ok ? parsed.source : { mode: "fresh", ref: null, raw: attempt.sourceRaw, defaulted: false };
    const priorDiscovery = this.discoveryRepo.getByTmuxIdentity(attempt.canonicalSession, attempt.pane);
    const discovered = this.discoveryRepo.upsertDiscoveredSession({ tmuxSession: attempt.canonicalSession, tmuxPane: attempt.pane,
      runtimeHint: "codex" as RuntimeHint, confidence: "high", cwd: node.cwd ?? undefined });
    const revived = !priorDiscovery || priorDiscovery.status === "vanished";
    return this.finalizeWithDiscovered({
      seatRef: input.seatRef,
      status: input.status,
      node,
      latestSession: input.latestSession,
      discoveredRef: discovered.id,
      reportedSource,
      reason: input.reason,
      operator: input.operator,
      contextDelivered: attempt.contextDelivery === "delivered",
      ...(attempt.contextDelivery === "unconfirmed"
        ? { restorePacket: { status: "unconfirmed" as const, reason: "the failed handover sent the context packet but couldn't confirm it landed" } } : {}),
      departingProcess: attempt.departingProcess,
      launchToken: attempt.resumeToken ? { token: attempt.resumeToken, resumeType: attempt.resumeType ?? "codex_id" } : null,
      launchWarnings: [CODEX_GENERATION_PROOF, ...(attempt.evidence ? [CODEX_ATTEMPT_UNRECORDED] : [])],
      occupantGeneration: attempt.successorGeneration,
      appliedLaunch: attempt.appliedLaunch,
      ...(attempt.sourceOutcome ? { sourceOutcome: attempt.sourceOutcome } : {}),
      launchAdditionNotes: attempt.launchAdditionNotes,
      startedWithoutRequired: attempt.startedWithoutRequired,
      cleanup: revived ? async () => { this.discoveryRepo.markVanished([discovered.id]); } : null,
      recovered: { attempt },
    });
  }

  /** The pane's one foreground Codex, the same in two samples and again after its environment is read, in the only pane of
   *  the seat session's current window, carries in its own launch environment the generation the attempt reserved for its
   *  successor and the seat's node id. A Codex launch names no conversation, so that environment is its link to the
   *  launch. Reads only. */
  private async proveCodexSuccessor(attempt: SeatHandoverAttempt): Promise<{ ok: true } | { ok: false; message: string }> {
    const where = `Pane "${attempt.pane}" of ${attempt.canonicalSession}`;
    const input = { target: attempt.pane, tmux: this.tmuxAdapter, listProcesses: this.listProcesses };
    try {
      if (!await this.attemptPaneIsOnlyPane(attempt)) return { ok: false, message: await this.attemptPaneNotOnlyMessage(attempt) };
      const native = await verifyCodexPaneProcess(input);
      if (!native) return { ok: false, message: `${where} is not proven to run the failed handover's successor: it does not hold exactly one Codex in the foreground, the same in two samples.` };
      const linked = await this.codexCarriesAttempt(native, attempt);
      if (linked !== true) return { ok: false, message: `${where} is not proven to run the failed handover's successor: ${linked}.` };
      const again = await observeCodexPaneProcess(input);
      if (again?.fingerprint !== native.fingerprint || !await this.attemptPaneIsOnlyPane(attempt)
        || await this.tmuxAdapter.getPanePid(attempt.pane) !== native.panePid) {
        return { ok: false, message: `${where} changed while its successor was being proven.` };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, message: `Could not inspect pane "${attempt.pane}": ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  /** Whether the observed Codex's launch environment names the attempt's reserved generation and the seat; else why not. */
  private async codexCarriesAttempt(native: CodexProcessObservation, attempt: SeatHandoverAttempt): Promise<true | string> {
    const env = (await this.readProcessLaunch(native.process.pid).catch(() => null))?.env;
    if (!env) return "its Codex process's environment couldn't be read";
    if (env["OPENRIG_OCCUPANT_GENERATION"] !== attempt.successorGeneration) return "its Codex doesn't carry the occupant generation the failed handover reserved for its successor";
    if (env["OPENRIG_NODE_ID"] !== attempt.nodeId) return "its Codex was launched for another seat";
    return true;
  }

  /** A Codex seat whose failed handover left no record: the attempt, built from the seat's pane, when its one foreground
   *  Codex carries an occupant generation that was never registered for the seat. A launch registers its generation before
   *  its agent starts (node-launcher.ts, registerSession, before the harness launch), and a handover registers it only at its
   *  commit, so an unregistered one in the seat's own pane comes from a handover that never committed, or from an unfinished
   *  runtime switch, which is refused to its own --recover. The attempt is never stored, and the facts only a record would hold
   *  (the step, the failure, what became of the context packet, how the predecessor ended) stay unknown. Null when there
   *  is nothing to recover: no Codex there, or one whose generation is registered (the seat's occupant) or absent. */
  private async codexUnrecordedAttempt(node: NodeRow, seatRef: string, reason: string, operator: string | null):
    Promise<{ attempt: SeatHandoverAttempt } | { result: SeatHandoverResult } | null> {
    const latest = this.lookupLatestSession(node.id);
    const pane = this.sessionRegistry.getBindingForNode(node.id)?.tmuxPane;
    if (!latest || !pane) return null;
    const native = await verifyCodexPaneProcess({ target: pane, tmux: this.tmuxAdapter, listProcesses: this.listProcesses, requireArgv: true });
    if (!native) return null;
    const unproven = (why: string): { result: SeatHandoverResult } => ({ result: { ok: false, code: "successor_identity_unproven",
      message: `Pane "${pane}" of ${latest.session_name} runs a Codex that may be the successor of a handover that left no record, but ${why}.`,
      guidance: `Nothing was changed. Look at the pane: rig capture ${shellQuote(seatRef)}.` } });
    const env = (await this.readProcessLaunch(native.process.pid).catch(() => null))?.env;
    if (!env) return unproven("its process's environment couldn't be read");
    const generation = env["OPENRIG_OCCUPANT_GENERATION"]?.trim();
    if (!generation || this.sessionRegistry.isOccupantGenerationRegistered(node.id, generation)) return null;
    // A runtime switch also reserves a generation it registers only at its commit, and a Codex seat can switch to Codex (a new
    // account home). One whose commit and swap back both failed leaves its successor in this pane: that's the switch's to finish
    // (rig seat set-runtime --recover), never a handover's, so two recoveries never own one pane.
    const switching = this.db.prepare(`SELECT 1 FROM seat_runtime_switches WHERE node_id = ? AND successor_generation = ?
      AND (phase IN ('preparing', 'confirmed', 'committed') OR attention IS NOT NULL) LIMIT 1`).get(node.id, generation);
    if (switching) {
      return { result: { ok: false, code: "no_handover_to_recover",
        message: `Seat "${seatRef}" has no failed handover to recover: the Codex in pane "${pane}" is the successor of an unfinished runtime switch.`,
        guidance: `Finish the switch with: rig seat set-runtime ${shellQuote(seatRef)} --recover` } };
    }
    if (env["OPENRIG_NODE_ID"] !== node.id || env["OPENRIG_SESSION_NAME"] !== latest.session_name) return unproven("its environment names another seat");
    if (codexProcessNamesConversation(native.process) !== false) {
      return unproven("its launch names a conversation to resume or fork, so without the handover's record its source can't be told");
    }
    return { attempt: { id: "", evidence: "live_process", nodeId: node.id, canonicalSession: latest.session_name, pane, runtime: "codex",
      successorGeneration: generation, predecessorGeneration: this.sessionRegistry.currentOccupantTenure(node.id)?.generationUuid ?? null,
      predecessorSessionId: latest.id, sourceRaw: "unrecorded", reason, operator, resumeType: null, resumeToken: null,
      contextDelivery: "unknown", departingProcess: "unknown", launchAdditionNotes: [], startedWithoutRequired: [], appliedLaunch: null,
      sourceOutcome: null, executable: null, executableIsScript: false, failedStep: "", failureCode: "", createdAt: "" } };
  }

  /** The launch's own rule: the successor is the only pane of the session's current window (tmux list-panes without -s),
   *  the window a send to the session's name reaches and the readiness check reads. Other windows don't count. */
  private async attemptPaneIsOnlyPane(attempt: SeatHandoverAttempt): Promise<boolean> {
    const panes = await this.tmuxAdapter.listPanes(attempt.canonicalSession);
    return panes.length === 1 && panes[0]?.id === attempt.pane;
  }

  /** Why not: a successor alone in a window that isn't the current one is still there, and selecting it is the person's. */
  private async attemptPaneNotOnlyMessage(attempt: SeatHandoverAttempt): Promise<string> {
    const inSession = (await this.tmuxAdapter.listPanes(attempt.canonicalSession, true)).some((pane) => pane.id === attempt.pane);
    const ownWindow = inSession ? await this.tmuxAdapter.listPanes(attempt.pane) : [];
    return ownWindow.length === 1 && ownWindow[0]?.id === attempt.pane
      ? `Pane "${attempt.pane}" of ${attempt.canonicalSession} is alone in its window, but that window isn't the session's current window, where sends to the seat and the readiness check go. In tmux, select the successor's window, then run the recovery again.`
      : `Pane "${attempt.pane}" is no longer the only pane of ${attempt.canonicalSession}'s current window, where the failed handover launched its successor.`;
  }

  /** #2985: the attempt still replaces the seat's current occupant: no launch or handover took the seat since (an
   *  occupant followed only by no-launch adoptions, such as a reconcile of the same process, is still current, as the
   *  identity hooks read it), and the successor's reserved generation is unregistered. */
  private attemptStillCurrent(nodeId: string, attempt: SeatHandoverAttempt): boolean {
    if (this.sessionRegistry.isOccupantGenerationRegistered(nodeId, attempt.successorGeneration)) return false;
    const current = this.sessionRegistry.currentOccupantTenure(nodeId)?.generationUuid ?? null;
    const latest = this.lookupLatestSession(nodeId);
    if (!latest) return false;
    if (current === attempt.predecessorGeneration) return latest.id === attempt.predecessorSessionId;
    return attempt.predecessorGeneration !== null
      && this.sessionRegistry.isOccupantContinuedByAdoption(nodeId, attempt.predecessorGeneration)
      && latest.session_name === attempt.canonicalSession;
  }

  /** #2985: the pane's one foreground Claude is the attempt's launch: it names exactly the session id the daemon
   *  generated for it, the same process in two samples, in the only pane of the seat session's current window, with an
   *  unchanged PID (as `rig seat clear-attention` proves a resumed occupant). The expected id comes from the attempt,
   *  never from the process. Reads only. */
  private async proveAttemptSuccessor(attempt: SeatHandoverAttempt, cwd: string | null): Promise<{ ok: true; currentToken?: string; launchForkParent?: string; currentUnread?: true; onLaunchConversation?: true } | { ok: false; message: string; unprovable?: true }> {
    const first = await this.proveAttemptSuccessorOnce(attempt, cwd);
    if (first.ok || !first.unprovable) return first;
    // #3044 delta review SD1: a #! wrapper in its start window (only the wrapper with the token, before its exec or its
    // Claude child) looks the same as one that never starts a Claude the proof knows. Not provable is said only when a
    // second sample, a few seconds later, finds the same foreground; one that changed is still starting.
    await this.sleep(UNPROVABLE_CONFIRM_MS);
    const second = await this.proveAttemptSuccessorOnce(attempt, cwd);
    if (second.ok || !second.unprovable) return second;
    if (second.foreground !== first.foreground) {
      return { ok: false, message: `Pane "${attempt.pane}" of ${attempt.canonicalSession} is not proven to run the failed handover's successor: its foreground changed between two samples (a launch still starting).` };
    }
    return { ok: false, unprovable: true, message: second.message };
  }

  /** One sample of proveAttemptSuccessor; a not-provable answer carries the foreground it saw (pid and command of each
   *  process of the pane's foreground group), so two samples can be compared. */
  private async proveAttemptSuccessorOnce(attempt: SeatHandoverAttempt, cwd: string | null): Promise<{ ok: true; currentToken?: string; launchForkParent?: string; currentUnread?: true; onLaunchConversation?: true } | { ok: false; message: string; unprovable?: undefined } | { ok: false; message: string; unprovable: true; foreground: string }> {
    const token = attempt.resumeToken?.trim();
    if (!token) return { ok: false, message: "The failed handover did not capture its successor's session id, so the pane's process can't be proven to be that successor." };
    const onlyPane = () => this.attemptPaneIsOnlyPane(attempt);
    const notOnlyPane = () => this.attemptPaneNotOnlyMessage(attempt);
    // #3044 review S1: proven as the adapter's readiness proves the launch (claude-code-adapter assessManagedProbe): with
    // its frozen executable and, for a #! wrapper that starts Claude without exec (#2341), as the script's child.
    const selectedExecutable = attempt.executable ?? undefined;
    const scriptLaunch = attempt.executableIsScript;
    const list: NativeProcessLister = this.injectedListProcesses
      ?? (() => listNativeProcesses({ claudeLaunchPaths: scriptLaunch, frozenExecutable: selectedExecutable }));
    const proofInput = { target: attempt.pane, tmux: this.tmuxAdapter, listProcesses: list, expectedToken: token, selectedExecutable, scriptLaunch };
    try {
      if (!await onlyPane()) return { ok: false, message: await notOnlyPane() };
      const native = await verifyClaudePaneProcess(proofInput);
      if (!native) {
        const panePid = await this.tmuxAdapter.getPanePid(attempt.pane);
        const rows = panePid ? await list() : [];
        const why = panePid ? explainNativeRejection(rows, panePid, "claude-code", token, false, null, selectedExecutable, scriptLaunch) : null;
        // #3044 delta review SR1: a classic launch (no permission mode: the floor posture) records no executable, so a
        // Claude that a #! wrapper starts without exec, or a renamed binary, is never proven here. When the pane's
        // foreground runs the launch's conversation and none of it is a Claude the proof accepts, that is this case:
        // running the recovery again never changes it. Two recognized Claudes are not this case: one may exit. Nor is a
        // native Claude whose executable witness this sample missed (the macOS path read timed out): a later one may read it.
        const root = rows.find(row => row.pid === panePid);
        if (why?.kind === "no_single_process" && !selectedExecutable && root?.tpgid && root.tpgid > 0
          && nativeCandidateCount(rows, panePid!, "claude-code", selectedExecutable, scriptLaunch) === 0
          && !rows.some(row => row.pid !== panePid && row.pgid === root.tpgid && unwitnessedClaudeRow(row))
          && rows.some(row => row.pid !== panePid && row.pgid === root.tpgid && row.command.includes(token))) {
          const foreground = rows.filter(row => row.pgid === root.tpgid).map(row => `${row.pid} ${row.command}`).sort().join("\n");
          return { ok: false, unprovable: true, foreground, message: `Pane "${attempt.pane}" of ${attempt.canonicalSession} runs the failed handover's conversation, but not as a process the recovery can prove: the launch recorded no executable (a classic launch), so a Claude started by a #! wrapper without exec, or under another name, is not recognized.` };
        }
        const detail = why?.kind === "other_conversation" ? "its Claude runs another conversation, not the one the failed handover launched"
          : why?.kind === "names_no_conversation" ? "its Claude names no conversation"
          : why?.kind === "no_single_process" ? "it does not hold exactly one Claude in the foreground (none yet, or more than one)"
          : "its process could not be proven the same in two samples";
        return { ok: false, message: `Pane "${attempt.pane}" of ${attempt.canonicalSession} is not proven to run the failed handover's successor: ${detail}.` };
      }
      if (!await onlyPane() || await this.tmuxAdapter.getPanePid(attempt.pane) !== native.panePid) {
        return { ok: false, message: `Pane "${attempt.pane}" of ${attempt.canonicalSession} changed while its successor was being proven.` };
      }
      // #3044 review S2: the argv names the launch's conversation, not the current one: a /clear before the recovery
      // rotates it, and its SessionStart was answered generation_uncommitted. Claude's own sessions/<pid>.json of the
      // proven process says the current one (read only, as the resume refresher reads it), bracketed by a third equal
      // observation of the same process.
      const configDir = nodePath.resolve(cwd ?? process.cwd(), claudeConfigRootFor(this.db, attempt.nodeId));
      const current = readClaudePidSessionId({ configDir, pid: native.process.pid, startedAt: native.process.startedAt });
      // #3044 review (:1050): a file that confirms the launch's conversation changes nothing; one that can't be read (missing,
      // older than the process, or a Claude that writes none) leaves the launch's conversation as the
      // record, said as unconfirmed, never a refusal. The fork parent its launch named comes from the proven argv either
      // way: only the session file is unread (#3246 review).
      const launched = claudeCommandForkParent(native.process);
      const launchParent = launched ? { launchForkParent: launched } : {};
      if (!current) return { ok: true, currentUnread: true, ...launchParent };
      // #3218 item 1: a successor still on its launch's conversation is classified too (a fork parent may have run
      // /resume on it since).
      if (current === token) return { ok: true, onLaunchConversation: true, ...launchParent };
      const again = await observeClaudePaneProcess(proofInput);
      if (!again || !mergeNativeProcessEvidence(nativeProcessEvidence(native), nativeProcessEvidence(again))) {
        return { ok: false, message: `Pane "${attempt.pane}" of ${attempt.canonicalSession} changed while its successor's current conversation was being read.` };
      }
      // #3044 2nd review (B2): the conversation a fork launch forked from, as the proven process's own argv names it
      // (`--resume <parent> --fork-session`): the same value the launch used, whatever the seat's rows say now.
      const forked = claudeCommandForkParent(native.process);
      return { ok: true, currentToken: current, ...(forked ? { launchForkParent: forked } : {}) };
    } catch (err) {
      return { ok: false, message: `Could not inspect pane "${attempt.pane}": ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  /** #3044 2nd review: the conversation the proven successor holds now (read from its own session file) is what it
   *  resumes, so it is recorded even when it is not its own: the retiring occupant's, or its fork parent's. The result
   *  says so, and a fork on such a conversation is not reported as a distinct fork. Nothing of the parent or of the
   *  retiring occupant changes: the token is written to the successor's own session row only.
   *  The parent of a fork of another seat is that seat's conversation now (resolved again), and the one it was on when
   *  the fork was launched (launchForkParent: the proven process's argv). A fork of the seat itself has the retiring
   *  occupant as its parent: a successor on the conversation its launch forked from (launchForkParent) or on the
   *  retiree's recorded one is no distinct fork; the seat's live context row, which by now may name the successor's own,
   *  is never read. A parent that can't be established is said, never taken as distinct. */
  private recoveredConversation(current: string, source: SeatHandoverSource | null, attempt: SeatHandoverAttempt,
    runtime: string | null, launchForkParent: string | null, parentNow: ForkParentNow | null = null,
    onLaunch: false | "on" | "unread" = false):
    { token: string; shared?: "retiring_occupant" | "fork_parent"; forkRef?: string; note?: string; sourcesDisagree?: true } {
    const retiree = (this.db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(attempt.predecessorSessionId) as
      { resume_token: string | null } | undefined)?.resume_token?.trim() || null;
    const forkRef = source?.mode === "fork" ? source.ref ?? attempt.canonicalSession : null;
    const target = onLaunch === "on"
      ? "That conversation, the one its launch named and the process is still on, is recorded as the seat's resume target."
      : onLaunch === "unread"
        ? "That conversation, the one its launch named, is recorded as the seat's resume target; the one the process holds now couldn't be read."
        : "That conversation is recorded as the seat's resume target: the one the process is on now, not the one its launch named.";
    const ofRetiree = current === retiree;
    if (!forkRef) {
      return ofRetiree ? { token: current, shared: "retiring_occupant", note: `The successor holds the retiring occupant's conversation. ${target}` } : { token: current };
    }
    // The ref as the fork resolved it (a derived seat address included, as discoverResumeToken reads it).
    const selfFork = isSelfFork(this.db, forkRef, attempt);
    // The parent the launch forked from, as the proven process's argv names it: never guessed from a seat's rows, which
    // need not hold what the launch used (it reads the seat's context row first).
    const notChecked = `The successor's conversation is recorded as the seat's resume target, but the conversation its fork of ${forkRef} started from could not be read from its process, so it was not checked that this conversation is distinct from the parent's.`;
    if (selfFork) {
      // Its parent is the retiring occupant: the conversation the launch forked from, or the one recorded for it.
      if (current === launchForkParent || ofRetiree) {
        const which = current === launchForkParent ? `the one its fork of ${forkRef} started from` : "the one recorded for it";
        return { token: current, shared: "retiring_occupant", forkRef, note: `No distinct fork was recovered: the successor holds the retiring occupant's conversation, ${which}. ${target}` };
      }
      return launchForkParent ? { token: current } : { token: current, forkRef, note: notChecked };
    }
    const fork = this.resolveForkSource(forkRef, runtime);
    // #3218 item 2: the parent's current conversation from its process when it can be read; its records otherwise. A
    // disagreement between its sources is said in the result, never settled by picking one silently.
    const sources = fork.ok ? forkParentSources(forkRef, parentNow, fork.nativeId)
      : parentNow ? forkParentSources(forkRef, parentNow, null) : null;
    const said = sources?.disagreement ? ` ${sources.disagreement}` : "";
    // A result that says the disagreement is marked, so a caller that keeps only some outcomes keeps it too.
    const mark = <T extends object>(held: T): T & { sourcesDisagree?: true } => sources?.disagreement ? { ...held, sourcesDisagree: true } : held;
    if (sources?.holds(current)) {
      // A restore of the parent reads its resume token: only when that token names this conversation do both seats name
      // it for a restore. The parent's process on it, or only its stale telemetry, is said as such (#3246 review).
      const retiree = ofRetiree ? ", which is also the retiring occupant's" : "";
      const note = parentNow?.resumeToken === current
        ? `No distinct fork was recovered: the successor holds the conversation of its fork parent ${forkRef}${retiree}. ${target} ${forkRef} keeps its own binding and its process, so both seats now name the same conversation: a restore of either resumes it, and restoring both opens it twice.`
        : parentNow?.process === current
          ? `No distinct fork was recovered: the successor holds the conversation its fork parent ${forkRef} is on now${retiree}. ${target} ${forkRef} keeps its own binding and its process; ${parentNow.resumeToken ? "its resume token names another conversation" : `no resume token is recorded for ${forkRef}`}, so a restore of ${forkRef} would not resume this one.`
          : parentNow?.telemetry === current && parentNow.process
            ? `No distinct fork was recovered: the successor holds a conversation its fork parent ${forkRef} was on, which only its telemetry still names (${forkRef} has moved on since)${retiree}. ${target}`
            : parentNow?.telemetry === current && parentNow.resumeToken
              // its process unread: only its records, which disagree, so it is not said to have moved on (#3246 review)
              ? `No distinct fork was recovered: the successor holds the conversation its fork parent ${forkRef}'s telemetry names, while its resume token names another conversation${retiree}. ${target}`
              : parentNow?.telemetry === current
                ? `No distinct fork was recovered: the successor holds the conversation its fork parent ${forkRef}'s telemetry names${retiree}; the conversation ${forkRef} is on now could not be established (its process could not be read and it has no resume token). ${target}`
                : `No distinct fork was recovered: the successor holds the conversation of its fork parent ${forkRef}${retiree}. ${target} ${forkRef} keeps its own binding and its process.`;
      return mark({ token: current, shared: "fork_parent", forkRef, note: `${note}${said}` });
    }
    if (current === launchForkParent) {
      return mark({ token: current, shared: "fork_parent", forkRef, note: fork.ok
        ? `No distinct fork was recovered: the successor holds the conversation its fork parent ${forkRef} was on when the fork was launched (${forkRef} has moved on since). ${target}${said}`
        : `No distinct fork was recovered: the successor holds the conversation its fork parent ${forkRef} was on when the fork was launched; ${forkRef} could not be resolved again, so whether it is still on it was not checked. ${target}` });
    }
    if (ofRetiree) {
      return mark({ token: current, shared: "retiring_occupant", forkRef, note: fork.ok
        ? `No distinct fork was recovered: the successor holds the retiring occupant's conversation, not its fork parent ${forkRef}'s. ${target}${said}`
        : `No distinct fork was recovered: the successor holds the retiring occupant's conversation; its fork parent ${forkRef} could not be resolved again, so whether ${forkRef} is on it too was not checked. ${target}` });
    }
    if (!fork.ok) {
      return { token: current, forkRef, note: `The successor's conversation is recorded as the seat's resume target, but its fork parent ${forkRef} could not be resolved again, so it was not checked that this conversation is distinct from the parent's.` };
    }
    if (sources?.disagreement) {
      return mark({ token: current, forkRef, note: launchForkParent ? sources.disagreement : `${notChecked}${said}` });
    }
    return launchForkParent ? { token: current } : { token: current, forkRef, note: notChecked };
  }

  /** #3218 item 1: a fork successor still on the conversation its launch named is classified like one that moved: a
   *  fork parent that ran /resume on that conversation since (or the retiring occupant on it) makes it no distinct fork.
   *  That outcome is kept, and so is a disagreement of the parent's sources (item 2) or any other note, said in the
   *  launch's outcome; otherwise the launch's record stands as before. The same holds when the successor's session file is unread
   *  ("unread"): the launch's conversation is the one recorded, and the unconfirmed warning stays. */
  private sharedLaunchConversation(attempt: SeatHandoverAttempt, source: SeatHandoverSource, runtime: string | null,
    launchForkParent: string | null, parentNow: ForkParentNow | null = null, onLaunch: "on" | "unread" = "on"):
    ReturnType<SeatHandoverService["recoveredConversation"]> | null {
    const token = attempt.resumeToken?.trim();
    if (!token) return null;
    const held = this.recoveredConversation(token, source, attempt, runtime, launchForkParent, parentNow, onLaunch);
    // a note alone (the parent could not be resolved again, the parent not checked) is kept too (#3246 review)
    return held.shared || held.sourcesDisagree || held.note ? held : null;
  }

  /** #3218 item 2: the fork parent's sources for the conversation it is on, kept apart: its telemetry and its resume token
   *  (its records), and the one its recorded pane's Claude holds now, read from Claude's session file of that process
   *  (read only, bracketed by a second equal observation of the same pane, as the resume refresher reads it). Null when the parent is not a
   *  Claude seat the daemon knows; `process` is null when its process can't be read. Nothing of the parent changes. */
  private async readForkParentNow(forkRef: string): Promise<ForkParentNow | null> {
    const records = discoverClaudeConversationRecords(this.db, forkRef);
    if (!records) return null;
    // Its recorded pane (the binding), in both looks: the session's active pane may be another (#3246 review). No
    // recorded pane: the process is unread, and the result says so through its records.
    const pane = (this.db.prepare("SELECT tmux_pane FROM bindings WHERE node_id = ?").get(records.nodeId) as
      { tmux_pane: string | null } | undefined)?.tmux_pane?.trim() || null;
    let processNow: string | null = null;
    if (pane) try {
      const belongsToParent = async () => (await this.tmuxAdapter.listPanes(records.sessionName, true)).some(candidate => candidate.id === pane);
      if (!(await belongsToParent())) return { process: null, telemetry: records.telemetry, resumeToken: records.resumeToken };
      const input = { target: pane, tmux: this.tmuxAdapter, listProcesses: this.injectedListProcesses };
      const first = await observeClaudePaneRuntime(input);
      if (first) {
        const configDir = nodePath.resolve(records.nodeCwd ?? process.cwd(), claudeConfigRootFor(this.db, records.nodeId));
        const read = readClaudePidSessionId({ configDir, pid: first.process.pid, startedAt: first.process.startedAt });
        const again = read ? await observeClaudePaneRuntime(input) : null;
        if (read && again && mergeNativeProcessEvidence(nativeProcessEvidence(first), nativeProcessEvidence(again)) && await belongsToParent()) processNow = read;
      }
    } catch { processNow = null; }
    return { process: processNow, telemetry: records.telemetry, resumeToken: records.resumeToken };
  }

  /** The successor's own resume token from its launch: a fork's is never its parent's (the fork source) nor the retiring
   *  occupant's; either answer from the launch-time capture is treated as not captured. */
  private successorLaunchToken(forkSource: { value: string } | null, resumeToken: string | undefined, resumeType: string | undefined,
    retireeSessionId: string, provenance?: LaunchToken["provenance"]): LaunchToken | null {
    const launchedId = resumeToken?.trim() || null;
    if (!launchedId) return null;
    if (forkSource) {
      const retireeId = (this.db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(retireeSessionId) as
        { resume_token: string | null } | undefined)?.resume_token?.trim() || null;
      if (launchedId === forkSource.value || launchedId === retireeId) return null;
    }
    return { token: launchedId, resumeType, ...(provenance ? { provenance } : {}) };
  }

  /** #2985 / #2861: records a handover that failed with its successor launched in the respawned pane, so `--recover`
   *  can adopt it. Best-effort: a failed write never hides the handover's own failure. */
  private recordUnadoptedSuccessor(input: {
    node: NodeRow; latestSession: SessionRow; occupantGeneration: string | null; predecessorGeneration: string | undefined;
    sourceRaw: string; reason: string; operator: string | null; pane: string;
    launchToken: { token: string; resumeType?: string } | null; contextDelivery: "delivered" | "unconfirmed" | "not_sent";
    departingProcess: "ended-graceful" | "ended-forced"; launchAdditionNotes: string[]; startedWithoutRequired: string[];
    appliedLaunch: AppliedLaunchObservation | null; launchedExecutable: { path: string; isScript: boolean } | null;
    sourceOutcome?: SeatHandoverMutationResult["sourceOutcome"]; failedStep: string; failureCode: string;
  }): boolean {
    // Only what `--recover` can adopt is recorded (and offered): a Claude successor whose launch named its session id, or a
    // Codex successor, which its reserved generation proves (its thread, when the launch captured one, is kept too).
    const runtime = input.node.runtime;
    if (!input.occupantGeneration || (runtime !== "claude-code" && runtime !== "codex")
      || (runtime === "claude-code" && !input.launchToken?.token)) return false;
    try {
      recordFailedHandoverAttempt(this.db, {
        nodeId: input.node.id, canonicalSession: input.latestSession.session_name, pane: input.pane, runtime: input.node.runtime,
        successorGeneration: input.occupantGeneration, predecessorGeneration: input.predecessorGeneration ?? null,
        predecessorSessionId: input.latestSession.id, sourceRaw: input.sourceRaw, reason: input.reason, operator: input.operator,
        resumeType: input.launchToken?.resumeType ?? null, resumeToken: input.launchToken?.token ?? null,
        contextDelivery: input.contextDelivery, departingProcess: input.departingProcess,
        launchAdditionNotes: input.launchAdditionNotes, startedWithoutRequired: input.startedWithoutRequired,
        appliedLaunch: input.appliedLaunch, sourceOutcome: input.sourceOutcome ?? null, executable: input.launchedExecutable?.path ?? null,
        executableIsScript: input.launchedExecutable?.isScript === true, failedStep: input.failedStep, failureCode: input.failureCode,
      });
      return true;
    } catch {
      return false;
    }
  }

  private recoveredFrom(attempt: SeatHandoverAttempt): NonNullable<SeatHandoverMutationResult["recoveredFrom"]> {
    if (attempt.evidence) return { attemptId: null, failedStep: null, failureCode: null, failedAt: null, evidence: attempt.evidence };
    return { attemptId: attempt.id, failedStep: attempt.failedStep, failureCode: attempt.failureCode, failedAt: attempt.createdAt };
  }

  private recoverLine(quotedSeat: string): string {
    return `If the successor is running there, adopt it and keep its conversation, typing nothing into the pane: rig seat handover ${quotedSeat} --recover --reason "<why>".`;
  }

  /** #2456: the seat's send_text startup files a fresh start delivers, role first; none when the saved context can't be read. */
  private startupTextFiles(nodeId: string): SeatStartupTextFile[] {
    try { return seatStartupTextFiles(readNodeStartupSnapshot(this.db, nodeId), existsSync, (file) => readFileSync(file, "utf-8")); }
    catch { return []; }
  }

  /** #875: the seat's missing guidance blocks put back from its saved startup context, as an exact resume does. Returns
   *  notes, and the required files the successor starts without (#2456). */
  private putBackGuidance(nodeId: string, cwd: string | null | undefined, rigId: string): ReturnType<typeof putBackSeatGuidance> {
    let seatSkillsLineYes = false;
    try { seatSkillsLineYes = readFootprintAnswer(new SettingsStore()).state === "yes"; } catch { /* no recorded yes */ }
    let startupCtx;
    try { startupCtx = readNodeStartupSnapshot(this.db, nodeId); }
    catch (err) { return { notes: [`could not read the saved startup context: ${(err as Error).message}`], startedWithoutRequired: [] }; }
    return putBackSeatGuidance({
      startupCtx, cwd, claudeManagedBlockFile: this.rigRepo.getRigClaudeManagedBlockFile(rigId), seatSkillsLineYes, linkInfo: lstatLinkInfo,
      records: managedBlockRecords(this.db),
      fs: { exists: existsSync, readFile: (file) => readFileSync(file, "utf-8"), writeFile: (file, content) => writeFileSync(file, content, "utf-8"),
        mkdirp: (dir) => mkdirSync(dir, { recursive: true }) },
    });
  }

  /**
   * The shared discovered->commit path (validation + presence-verify + rebind).
   * `cleanup` is invoked before returning ANY failure so a composer-created
   * successor is unwound; the discovered-source caller passes null (nothing to
   * unwind). The `hasSession` probe here is the continuity/presence verify that
   * runs BEFORE the commit releases the original binding.
   */
  private async finalizeWithDiscovered(input: {
    seatRef: string;
    status: SeatStatus;
    node: NodeRow;
    latestSession: SessionRow;
    discoveredRef: string;
    reportedSource: SeatHandoverSource;
    reason: string;
    operator: string | null;
    contextDelivered: boolean;
    departingProcess: SeatHandoverMutationResult["sideEffects"]["departingProcess"];
    departingProcessDetail?: string;
    restorePacket?: SeatHandoverMutationResult["restorePacket"];
    /** The fresh packet carried an earlier-session recap (migration 210 records what was seen of it). */
    packetHasRecap?: boolean;
    /** Launch-scraped resume token for a fresh successor (persisted at commit). */
    launchToken: LaunchToken | null;
    /** The community harness the composer launched the successor for (recorded at commit); absent otherwise. */
    launchedHarness?: LaunchedHarness;
    /** Source-bound generation reserved before a fresh successor started; null for discovered seats. */
    occupantGeneration: string | null;
    /** Exact enforcing value returned by the launch adapter; absent for adopted/discovered successors. */
    appliedLaunch: AppliedLaunchObservation | null;
    /** OPR.0.5.5.5 — per-source execution outcome, threaded onto the result. */
    sourceOutcome?: SeatHandoverMutationResult["sourceOutcome"];
    launchAdditionNotes?: string[];
    startedWithoutRequired?: string[];
    /** #2426: what the successor's preparation named, as a launch's warnings (what became of openrig-core's earlier copies). */
    launchWarnings?: string[];
    /** #3253: the launch went ahead without the seat's requested process limit. */
    processLimits?: import("../adapters/tmux.js").SeatProcessLimitsNotice;
    cleanup: (() => Promise<void>) | null;
    /** The staged pane moves only after these validation reads and immediately before commit. */
    beforeCommit?: () => Promise<{ ok: true } | { ok: false; message?: string }>;
    /** Adopt staged launch evidence immediately after the canonical binding commits, before any await. */
    afterCommit?: () => void;
    expectedPredecessor?: { pane: string; generation: string | undefined };
    /** #2861 item 2: records the failed attempt of a composer-launched successor (returns whether it was recorded). */
    recordFailure?: (failureCode: string) => boolean;
    /** The staging session to copy the successor's seat-folder vars from (SEAT_FOLDER_ENV_NAMES) at commit,
     *  for the staged-fork case only - its own commit otherwise only carries runtime+occupantGeneration onto
     *  the canonical session, so a seat-folder change on the successor (a policy override, say) never reaches
     *  it. Other call sites omit this and skip the copy. */
    copySeatFolderEnvFrom?: string;
    /** #2985: this finalization adopts the running successor of a failed handover (`--recover`). */
    recovered?: { attempt: SeatHandoverAttempt; continuity?: "resumed"; conversationUnconfirmed?: string };
  }): Promise<SeatHandoverResult> {
    const fail = async (refused: SeatHandoverResult): Promise<SeatHandoverResult> => {
      if (input.cleanup) await input.cleanup();
      // #3253: a successor that went on without the seat's limit says so, also when its finalization fails.
      const limited = !refused.ok && input.processLimits ? { ...refused, processLimits: input.processLimits } as SeatHandoverResult : refused;
      // #3915: and its launch's warnings, as a successful finalization reports them.
      const result = !limited.ok && input.launchWarnings?.length ? { ...limited, warnings: input.launchWarnings } as SeatHandoverResult : limited;
      if (!result.ok && input.recordFailure?.(result.code) && "guidance" in result) {
        // #3044 review S6: the refusal's own guidance (retry, or discovered-source advice) would end the running
        // successor; the message already says what refused, so the recovery leads.
        return { ...result, guidance: `${this.recoverLine(shellQuote(input.latestSession.session_name))} Run it once what refused it is resolved. The successor is ready in the seat's pane but not adopted; ${NO_RETRY}` } as SeatHandoverResult;
      }
      return result;
    };

    const discovered = this.discoveryRepo.getDiscoveredSession(input.discoveredRef);
    if (!discovered) {
      return fail({
        ok: false,
        code: "discovered_not_found",
        message: `Discovery record "${input.discoveredRef}" not found.`,
        guidance: "Run discovery and list active discovered sessions before retrying.",
      });
    }
    // #981: a composer-launched successor respawns into the seat's own pane, whose discovery row the
    // previous handover claimed for this same node, and a rescan keeps that claim (#237). That claim is
    // this seat's own, so commit re-claims it. #2861: a deleted owner or a terminal owner in an archived
    // earlier rig can also leave that pane claimed. Other owners and discovered-source successors still refuse.
    const ownPaneClaim = input.reportedSource.mode !== "discovered"
      && discovered.status === "claimed"
      && discovered.tmuxSession === input.latestSession.session_name
      && (discovered.claimedNodeId === input.node.id || this.isStalePaneClaimOwner(discovered.claimedNodeId));
    if (discovered.status !== "active" && !ownPaneClaim) {
      return fail({
        ok: false,
        code: "discovered_not_active",
        message: `Discovery record "${discovered.id}" is ${discovered.status}, not active.`,
        guidance: "Use an active, unclaimed discovered successor session.",
      });
    }
    // A COMPOSER-LAUNCHED successor (fresh/fork/rebuild — OPR.0.5.5.5 executes all
    // three through the same cutover) INTENTIONALLY reuses the departing session's
    // canonical name — it respawns into the retiree's pane in place, preserving the
    // seat name (that is the whole point). Only a DISCOVERED-source successor must
    // be a DISTINCT session; handing a seat to its own current session is a no-op
    // there, so the guard applies to discovered only.
    if (input.reportedSource.mode === "discovered" && discovered.tmuxSession === input.latestSession.session_name) {
      return fail({
        ok: false,
        code: "successor_is_current",
        message: "Discovered successor is already the current occupant for this seat.",
        guidance: "Use a distinct successor session.",
      });
    }

    const runtimeMismatch = this.checkRuntimeMismatch(input.node.runtime, discovered.runtimeHint);
    if (runtimeMismatch) return fail(runtimeMismatch);

    // #141: a composer-launched successor reuses the seat's own session name, which an archived earlier
    // generation still names in its kept binding. Owners in archived rigs are skipped there, as in removeNode
    // (#174). A discovered successor is a separate session, so any other owner still blocks it.
    const managedOwner = this.lookupManagedOwner(discovered.tmuxSession, input.node.id, input.reportedSource.mode !== "discovered");
    if (managedOwner) {
      return fail({
        ok: false,
        code: "successor_already_managed",
        message: `Successor tmux session "${discovered.tmuxSession}" is already managed by ${managedOwner.logical_id}@${managedOwner.rig_name}.`,
        guidance: "Use an unclaimed discovered successor session.",
      });
    }

    try { this.sessionRegistry.assertAddressAvailable(input.node.id, discovered.tmuxSession); }
    catch (error) {
      if (!(error instanceof SessionAddressConflict)) throw error;
      return fail({ ok: false, code: "address_conflict", message: error.message, guidance: "Choose another member name; this discovered session was not bound." });
    }

    let tmuxPresent: boolean;
    try {
      tmuxPresent = await this.tmuxAdapter.hasSession(discovered.tmuxSession);
    } catch (err) {
      return fail({
        ok: false,
        code: "tmux_probe_failed",
        message: `Could not verify successor tmux session "${discovered.tmuxSession}": ${err instanceof Error ? err.message : String(err)}`,
        guidance: "Retry after tmux health is known; probe failures are not treated as absence.",
      });
    }
    if (!tmuxPresent) {
      return fail({
        ok: false,
        code: "successor_tmux_absent",
        message: `Successor tmux session "${discovered.tmuxSession}" is not present.`,
        guidance: "Run discovery again or provide a live discovered successor session.",
      });
    }

    if (input.beforeCommit) {
      const exchange = await input.beforeCommit();
      if (!exchange.ok) {
        return fail({
          ok: false, code: "handover_commit_failed",
          message: exchange.message ?? "The staged panes could not be exchanged.",
          guidance: "The current seat binding was kept.",
        });
      }
    }
    const committed = this.commit({
      seatRef: input.seatRef,
      status: input.status,
      node: input.node,
      latestSession: input.latestSession,
      reportedSource: input.reportedSource,
      reason: input.reason,
      operator: input.operator,
      discovered,
      contextDelivered: input.contextDelivered,
      departingProcess: input.departingProcess,
      ...(input.departingProcessDetail ? { departingProcessDetail: input.departingProcessDetail } : {}),
      restorePacket: input.restorePacket,
      packetHasRecap: input.packetHasRecap,
      launchToken: input.launchToken,
      launchedHarness: input.launchedHarness,
      occupantGeneration: input.occupantGeneration,
      appliedLaunch: input.appliedLaunch,
      sourceOutcome: input.sourceOutcome,
      launchAdditionNotes: input.launchAdditionNotes,
      startedWithoutRequired: input.startedWithoutRequired,
      recovered: input.recovered,
      expectedPredecessor: input.expectedPredecessor,
    });
    if (!committed.ok) return fail(committed);
    input.afterCommit?.();
    this.tmuxAdapter.deliveryGuard?.rebindLifecycle(input.node.id);
    // The seat's tmux session now names the occupant this handover committed, as a runtime switch's commit does,
    // so a later pane or relaunch there starts as it, not as the predecessor. The running successor already has its
    // generation in its own environment. Only a launched successor has one reserved (a discovered session has none).
    // Best-effort: the handover has committed, so a failed write is a warning.
    let sessionEnvWarning: string | undefined;
    if (input.occupantGeneration && input.node.runtime) {
      const written = await this.tmuxAdapter.setRuntimeSwitchEnvironment?.(discovered.tmuxSession, input.node.runtime, input.occupantGeneration)
        .catch((error: unknown) => ({ ok: false as const, message: error instanceof Error ? error.message : String(error) }));
      if (written && !written.ok) sessionEnvWarning = `The seat's session environment still names the previous occupant (${written.message}), so a later pane or relaunch in ${discovered.tmuxSession} may start as it.`;
    }
    // Best-effort, same reasoning as sessionEnvWarning above.
    let folderEnvWarning: string | undefined;
    if (input.copySeatFolderEnvFrom) {
      const stagingSession = input.copySeatFolderEnvFrom;
      try {
        const values: Record<string, string | undefined> = {};
        for (const name of SEAT_FOLDER_ENV_NAMES) values[name] = await this.tmuxAdapter.getSessionEnv(stagingSession, name);
        folderEnvWarning = seatFolderEnvWarning(discovered.tmuxSession, await recordSeatFolderEnvInSession(this.tmuxAdapter, discovered.tmuxSession, values));
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        folderEnvWarning = `The successor's seat-folder environment could not be copied onto ${discovered.tmuxSession} (${message}), so a later pane or relaunch there may start without it.`;
      }
    }

    // B2 (discovered): the successor is an operator-prepared live session we did
    // NOT launch, so no launch token was scraped. Best-effort capture its live
    // resume token AT COMMIT — reusing the FR-3 pure derive-helper — so a crash
    // right after handover can still resume (the window FR-3 closes elsewhere).
    // Post-commit + non-blocking (mirrors FR-3): the async derivation cannot run
    // inside better-sqlite3's synchronous transaction. Never logs the token.
    // A Codex recovery whose failed launch captured no conversation reads the successor's the same way, now that it is the
    // seat's occupant; one that still can't be read is said.
    const codexUnread = !!input.recovered && !input.launchToken && input.node.runtime === "codex";
    let conversationWarning: string | undefined;
    if ((input.reportedSource.mode === "discovered" || codexUnread) && "result" in committed) {
      const read = await this.captureDiscoveredResumeToken({
        rigId: input.status.rig_id,
        nodeId: input.node.id,
        sessionId: committed.result.newSessionId,
        sessionName: discovered.tmuxSession,
        runtime: input.node.runtime,
        cwd: input.node.cwd,
      });
      if (codexUnread && !read) conversationWarning = CODEX_CONVERSATION_UNREAD;
    }
    // #4551: a launcher that names its conversation at its first prompt may have written its record after the launch wait.
    // Read that attempt now, so the snapshot below carries it, as a runtime switch's commit does. Best-effort.
    if ("result" in committed && input.launchedHarness) {
      try { this.sessionRegistry.fillLateLaunchRecord(committed.result.newSessionId, input.launchedHarness.app); } catch { /* the periodic refresh reads it later */ }
    }
    // The newest default restore describes the committed successor, as a runtime switch's commit does: an older automatic
    // snapshot would resume the predecessor's conversation. Best-effort: the handover has committed.
    let snapshotWarning: string | undefined;
    try {
      new SnapshotCapture({ db: this.db, rigRepo: this.rigRepo, sessionRegistry: this.sessionRegistry, eventBus: this.eventBus,
        snapshotRepo: new SnapshotRepository(this.db), checkpointStore: new CheckpointStore(this.db) }).captureSnapshot(input.status.rig_id, "handover");
    } catch (error) {
      snapshotWarning = `No snapshot was taken after this handover (${(error as Error).message}). Until the next one is taken, a launch can resume the predecessor's conversation.`;
    }
    // Held messages are never replayed, so every source's result names them, as a started seat is told (#2431). The
    // successor is also told, typed as its packets are, unless OpenRig types nothing more into it: a discovered session it
    // didn't launch, or an unconfirmed packet, where an Enter could submit someone else's text. Best-effort: the handover
    // has committed.
    const held = heldMessagesNotice(this.db, input.node.id, discovered.tmuxSession);
    if (held && "result" in committed) {
      committed.result.warnings = [held];
      const typed = input.reportedSource.mode !== "discovered" && input.restorePacket?.status !== "unconfirmed" && !input.recovered;
      try {
        if (typed) {
          const delivered = await this.sendInteractiveText(discovered.tmuxSession, held, input.node.runtime);
          if (input.node.runtime === "omp-tui" && (!delivered.ok || delivered.confirmation === "unconfirmed")) {
            committed.result.warnings.push(`Held-message notice submission unconfirmed: ${delivered.ok ? delivered.reason : delivered.message}`);
          }
        }
      }
      catch { /* the notice is best-effort */ }
    }
    // #2426: the successor's preparation is named on the result, as a launch names it.
    if (input.launchWarnings?.length && "result" in committed) committed.result.warnings = [...(committed.result.warnings ?? []), ...input.launchWarnings];
    if (sessionEnvWarning && "result" in committed) committed.result.warnings = [...(committed.result.warnings ?? []), sessionEnvWarning];
    if (folderEnvWarning && "result" in committed) committed.result.warnings = [...(committed.result.warnings ?? []), folderEnvWarning];
    if (snapshotWarning && "result" in committed) committed.result.warnings = [...(committed.result.warnings ?? []), snapshotWarning];
    if (conversationWarning && "result" in committed) committed.result.warnings = [...(committed.result.warnings ?? []), conversationWarning];
    if (input.processLimits && "result" in committed) committed.result.processLimits = input.processLimits;
    return committed;
  }

  /**
   * B2 — best-effort discovered-mode resume-token capture at commit. Derives the
   * live token via the shared FR-3 derive-helper (pure read), persists it with
   * provenance "adoption" (the rank guard governs clobber), and emits the same
   * captured/preserved/skipped events FR-3 uses. Honest failure = persist
   * nothing + a redacted skip event. NEVER throws, never logs the token.
   * Returns whether the session now holds a token from it.
   */
  private async captureDiscoveredResumeToken(input: {
    rigId: string; nodeId: string; sessionId: string; sessionName: string; runtime: string | null; cwd: string | null;
  }): Promise<boolean> {
    try {
      // The seat's own directory, as adoption passes it: a relative Claude config dir resolves there, not in the daemon's.
      const derived = await deriveResumeToken(
        { runtime: input.runtime, sessionName: input.sessionName, nodeId: input.nodeId, cwd: input.cwd ?? undefined },
        this.captureDeps,
      );
      if (derived.outcome === "exempt" || derived.outcome === "noop") return false;
      const runtime = input.runtime as string; // non-null past exempt
      if (derived.outcome === "skipped") {
        this.emitCaptureSkip(input, runtime, derived.reason);
        return false;
      }
      const wrote = this.sessionRegistry.updateResumeToken(input.sessionId, derived.resumeType, derived.token, "adoption");
      try {
        this.eventBus.emit(wrote
          ? {
              type: "session.resume_token_captured",
              rigId: input.rigId, nodeId: input.nodeId, sessionName: input.sessionName, sessionId: input.sessionId,
              runtime, outcome: "captured", resumeType: derived.resumeType, provenance: "adoption", redacted: true,
            }
          : {
              type: "session.resume_token_captured",
              rigId: input.rigId, nodeId: input.nodeId, sessionName: input.sessionName, sessionId: input.sessionId,
              runtime, outcome: "preserved", resumeType: derived.resumeType, reason: "higher_rank_present", redacted: true,
            });
      } catch { /* best-effort */ }
      // Preserved: the session already holds a token of a higher rank.
      return true;
    } catch {
      // best-effort — capture never fails or blocks the handover
      return false;
    }
  }

  private emitCaptureSkip(
    input: { rigId: string; nodeId: string; sessionId: string; sessionName: string },
    runtime: string,
    reason: "missing_sidecar" | "parse_error" | "probe_timeout" | "process_unreadable" | "invalid_token" | "stale_sidecar",
  ): void {
    try {
      this.eventBus.emit({
        type: "session.resume_token_captured",
        rigId: input.rigId, nodeId: input.nodeId, sessionName: input.sessionName, sessionId: input.sessionId,
        runtime, outcome: "skipped", reason, redacted: true,
      });
    } catch { /* best-effort */ }
  }

  /** Best-effort capture of the departing seat's visible terminal before the
   *  successor is created. Never throws; an empty capture is honestly recorded
   *  as "no capture available" in the restore packet. */
  private async captureDepartingContext(departingSession: string): Promise<string> {
    try {
      const screen = await this.tmuxAdapter.capturePaneScreen(departingSession);
      if (!screen) return "";
      // Without Claude's faint prompt suggestion, so the successor isn't told the person typed it.
      return screenWithoutPromptSuggestion(screen, await this.tmuxAdapter.capturePaneScreen(departingSession, { escapeSequences: true }).catch(() => null));
    } catch {
      return "";
    }
  }

  /** OPR.0.5.5.5 — deliver the rebuild priming packet through the same shipped
   *  interactive-text transport as the restore packet. The packet points the
   *  successor at the durable artifacts (it reads them itself) and names every
   *  gap and an empty chain out loud — never a silent partial priming. */
  private async deliverRebuildPrimingPacket(
    successorSession: string,
    info: {
      runtime: string | null;
      seatRef: string;
      reason: string;
      departingSession: string;
      primedArtifacts: Array<{ address: string; label: string; optional?: true }>;
      gaps: string[];
      emptyChainReason?: string;
      /** #2456: the line naming managed guidance blocks left as they are. */
      guidanceNote?: string;
      startupFiles?: SeatStartupTextFile[];
    },
  ): Promise<RestorePacketDelivery> {
    const lines = [
      `# Seat rebuild handover — ${info.seatRef}`,
      `You are a REBUILT successor for this seat (reason: ${info.reason}, at ${this.now().toISOString()}). Your predecessor session was ${info.departingSession}; its live context was deliberately NOT carried. Prime yourself from the durable artifacts below, highest trust first.`,
    ];
    const startup = startupFilesSection(info.startupFiles ?? []);
    if (startup.length > 0) lines.push("", ...startup);
    const required = info.primedArtifacts.filter((artifact) => !artifact.optional);
    const history = info.primedArtifacts.filter((artifact) => artifact.optional);
    if (required.length > 0) {
      // #4324: a packet carrying the predates-recap hint may be read if needed;
      // every other required artifact stays "read each", in the same order.
      const hinted = required.some((artifact) => artifact.label.includes(PACKET_PREDATES_RECAP_HINT));
      lines.push("", hinted
        ? "Priming artifacts (in order; read each, except an item marked \"read if needed\", which you read only if you need it):"
        : "Priming artifacts (read each, in order):");
      for (const artifact of required) lines.push(`- ${artifact.address} — ${artifact.label}`);
    }
    const newest = history[0];
    if (newest) {
      lines.push("", "Older recaps, newest first (read these only if you need the seat's history):");
      const settings = new SettingsStore();
      let limit: number;
      try {
        limit = Number(settings.resolveOne("output.rebuild_recaps").value);
      } catch {
        // Optional presentation settings must not interrupt successor delivery.
        limit = 3;
      }
      const folder = dirname(newest.address);
      // A folder pointer replaces paths only when it covers EVERY optional artifact.
      // Custom resolvers with other layouts retain their complete explicit list.
      const bounded = limit > 0 && history.length > limit && basename(folder) === "recap-superseded"
        && history.every((artifact) => isAbsolute(artifact.address) && dirname(artifact.address) === folder);
      for (const artifact of bounded ? history.slice(0, limit) : history) lines.push(`- ${artifact.address} — ${artifact.label}`);
      if (bounded) lines.push(`All ${history.length} older recaps: ${folder}${sep} (optional history; list this folder for the rest).`);
    }
    if (info.gaps.length > 0) {
      lines.push("", "Declared but MISSING on disk (known gaps, named so nothing is silently dropped):");
      for (const gap of info.gaps) lines.push(`- ${gap}`);
    }
    if (info.emptyChainReason) {
      lines.push("", `The durable chain is EMPTY: ${info.emptyChainReason}. You start from seat identity alone — say so in your first status report.`);
    }
    if (info.guidanceNote) lines.push("", info.guidanceNote);
    const packet = lines.join("\n");
    const submitted = await this.sendInteractiveText(successorSession, packet, info.runtime);
    if (!submitted.ok || submitted.confirmation === "unconfirmed") return submitted;
    const delivered = await this.confirmPacketSubmission(successorSession, packet, info.runtime);
    if (!delivered.ok && delivered.kind === "staged") {
      return { ok: true, confirmation: "unconfirmed", reason: delivered.message };
    }
    return delivered;
  }

  /** Deliver the captured restore packet to a fresh successor via the shipped
   *  interactive-text transport (send_text + Enter), mirroring the startup
   *  orchestrator's initial-prompt delivery. */
  private async deliverRestorePacket(
    successorSession: string,
    info: {
      runtime: string | null;
      seatRef: string;
      reason: string;
      departingSession: string;
      capturedContext: string;
      /** The predecessor's bounded from-record recap + record path (omitted when unresolved). */
      recap?: JsonlExchange[];
      recordPath?: string;
      /** B16 — when the recap did not resolve, the NAMED reason (rendered, never silent). */
      recapUnavailableReason?: string;
      authoredRecap?: { address: string; chainLength: number };
      authoredRecapAbsentReason?: string;
      guidanceNote?: string;
      startupFiles?: SeatStartupTextFile[];
    },
  ): Promise<RestorePacketDelivery> {
    const packet = buildRestorePacket({ ...info, handoverAt: this.now().toISOString() });
    const submitted = await this.sendInteractiveText(successorSession, packet, info.runtime);
    if (!submitted.ok || submitted.confirmation === "unconfirmed") return submitted;
    return this.confirmPacketSubmission(successorSession, packet, info.runtime);
  }

  /** All handover input uses the runtime's receipt when available, including the post-commit notice. */
  private async sendInteractiveText(successorSession: string, packet: string, runtime: string | null): Promise<RestorePacketDelivery> {
    let received: ReturnType<NonNullable<RuntimeAdapter["prepareInput"]>> | undefined;
    if (runtime === "omp-tui") {
      try {
        const adapter = this.runtimeAdapters["omp-tui"];
        if (!adapter?.prepareInput) throw new Error("OMP input acknowledgement unavailable; no text was sent.");
        received = adapter.prepareInput(successorSession, packet);
      } catch (error) {
        return { ok: false, message: (error as Error).message };
      }
    }
    try {
      const sent = await this.tmuxAdapter.sendText(successorSession, packet);
      if (!sent.ok) {
        const message = (sent as { message?: string }).message ?? "send_text failed";
        return { ok: false, message: received ? `${message} Input may be staged; inspect it before retrying.` : message };
      }
      if (received) {
        try { await received(); }
        catch (error) {
          return { ok: true, confirmation: "unconfirmed", reason: `${(error as Error).message} Enter was not sent; input may be staged. Inspect it before retrying.` };
        }
      } else await this.sleep(200);
      const submit = await this.tmuxAdapter.sendKeys(successorSession, ["Enter"]);
      if (!submit.ok) {
        const message = (submit as { message?: string }).message ?? "submit failed";
        return { ok: false, message: received ? `${message} Input may be staged; inspect it before retrying.` : message };
      }
      return { ok: true, confirmation: "confirmed" };
    } catch (error) {
      if (!received) throw error;
      return { ok: false, message: `${error instanceof Error ? error.message : String(error)} Input delivery is unconfirmed; inspect the composer before retrying.` };
    } finally {
      received?.cancel?.();
    }
  }

  private async confirmPacketSubmission(
    successorSession: string,
    packet: string,
    runtime: string | null,
  ): Promise<RestorePacketDelivery> {
    // Only a runtime declared to support it has its input box read, and the only reader is Claude Code's; anywhere else
    // the packet was typed and submitted, and that's all that's known.
    if (declaredCapabilities("typed", runtime).continuity.restorePacketConfirmation !== "supported" || runtime !== "claude-code") {
      return { ok: true, confirmation: "accepted",
        reason: `${runtime ?? "this runtime"}'s input box isn't read, so the packet was typed and submitted but not seen consumed` };
    }
    // Claude Code, the runtime declared to support it: its composer is read until the packet leaves it.
    const afterSubmit = await this.waitForClaudeRestorePacketComposer(successorSession, packet);
    if (afterSubmit.state === "clear") return { ok: true, confirmation: "confirmed" };
    if (afterSubmit.state === "unverified") return { ok: true, confirmation: "unconfirmed", reason: afterSubmit.reason === "unobservable"
      ? STARTUP_UNCONFIRMED_REASON.unobservable : STARTUP_UNCONFIRMED_REASON.unclear };

    // Retry only when full-text captures show this exact packet still in Claude's composer.
    await this.sleep(200);
    const beforeRetry = await this.readClaudeRestorePacketComposer(successorSession, packet);
    if (beforeRetry.state === "clear") return { ok: true, confirmation: "confirmed" };
    if (beforeRetry.state === "unverified") return { ok: true, confirmation: "unconfirmed", reason: beforeRetry.reason === "unobservable"
      ? STARTUP_UNCONFIRMED_REASON.unobservable : STARTUP_UNCONFIRMED_REASON.unclear };

    const retry = await this.tmuxAdapter.sendKeys(successorSession, ["Enter"]);
    if (!retry.ok) {
      return { ok: false, message: (retry as { message?: string }).message ?? "retry submit failed" };
    }
    const afterRetry = await this.waitForClaudeRestorePacketComposer(successorSession, packet);
    if (afterRetry.state === "clear") return { ok: true, confirmation: "confirmed" };
    if (afterRetry.state === "unverified") return { ok: true, confirmation: "unconfirmed", reason: afterRetry.reason === "unobservable"
      ? STARTUP_UNCONFIRMED_REASON.unobservable : STARTUP_UNCONFIRMED_REASON.unclear };
    return { ok: false, kind: "staged", message: STARTUP_UNCONFIRMED_REASON.staged };
  }

  private async waitForClaudeRestorePacketComposer(
    session: string,
    packet: string,
  ): Promise<ClaudeRestorePacketObservation> {
    let consecutiveStaged = 0;
    let lastUnverified: ClaudeRestorePacketObservation = { state: "unverified", reason: "unobservable", settling: false };
    for (let attempt = 0; attempt < 26; attempt++) {
      const state = await this.readClaudeRestorePacketComposer(session, packet);
      if (state.state === "clear") return state;
      if (state.state === "staged") {
        consecutiveStaged += 1;
        if (consecutiveStaged >= 2) return state;
      } else {
        consecutiveStaged = 0;
        lastUnverified = state;
        if (!state.settling) return state;
      }
      if (attempt < 25) await this.sleep(200);
    }
    return lastUnverified;
  }

  private async readClaudeRestorePacketComposer(
    session: string,
    packet: string,
  ): Promise<ClaudeRestorePacketObservation> {
    let pane: string | null;
    try {
      // The predecessor's retained scrollback can still contain a Claude
      // composer. Only the visible screen is evidence about this successor.
      pane = await this.tmuxAdapter.capturePaneScreen(session);
    } catch {
      return { state: "unverified", reason: "unobservable", settling: false };
    }
    if (!pane?.trim()) return { state: "unverified", reason: "unobservable", settling: false };
    const staged = inspectStartupStagedText(pane, packet, "claude-code");
    if (staged === "clear" || staged === "staged") return { state: staged };
    const collapsedPaste = startupOwnCollapsedPaste(pane, packet, "claude-code");
    const noInputLine = startupNoInputLine(pane, "claude-code");
    return { state: "unverified", reason: noInputLine ? "unobservable" : "unclear", settling: collapsedPaste || noInputLine };
  }

  private checkRuntimeMismatch(nodeRuntime: string | null, discoveredRuntime: string): SeatHandoverResult | null {
    if (!nodeRuntime || discoveredRuntime === "unknown" || nodeRuntime === discoveredRuntime) {
      return null;
    }
    return {
      ok: false,
      code: "runtime_mismatch",
      message: `Seat expects runtime "${nodeRuntime}", but discovered successor is "${discoveredRuntime}".`,
      guidance: "Use a discovered successor with a matching runtime hint.",
    };
  }

  /** The fork source's native conversation id, or the refusal the handover returns. The dry run asks the same question. */
  private resolveForkSource(forkRef: string, runtime: string | null | undefined):
    { ok: true; nativeId: string } | Extract<SeatHandoverResult, { ok: false }> {
    const discovery = discoverResumeToken(this.db, forkRef);
    if (!discovery.ok) {
      return {
        ok: false,
        code: discovery.failure.code === "session_not_found" ? "fork_source_not_found" : "resume_token_unavailable",
        message: discovery.failure.message,
        guidance: "Fork needs a resolvable native conversation id. Inspect the source session with: rig ps --nodes",
      };
    }
    if (!discovery.result.nativeId) {
      return {
        ok: false,
        code: "resume_token_unavailable",
        message: `No native resume id is discoverable for fork source "${forkRef}" — the conversation may not have produced output yet. No successor was created and the seat is untouched.`,
        guidance: "Retry after the source session has a native conversation id, or use --source fresh.",
      };
    }
    if (runtime && discovery.result.runtime && runtime !== discovery.result.runtime) {
      return {
        ok: false,
        code: "runtime_mismatch",
        message: `Seat expects runtime "${runtime}", but fork source "${forkRef}" is "${discovery.result.runtime}".`,
        guidance: "Fork from a source session that runs the seat's runtime.",
      };
    }
    return { ok: true, nativeId: discovery.result.nativeId };
  }

  private lookupNode(status: SeatStatus): NodeRow {
    return this.db.prepare(
      "SELECT id, runtime, cwd, model, codex_config_profile, effort, advisor, permission_policy FROM nodes WHERE rig_id = ? AND logical_id = ?"
    ).get(status.rig_id, status.logical_id) as NodeRow;
  }

  private rebuildPredecessorIdentity(nodeId: string, sessionName: string): RebuildPredecessorIdentity {
    const unavailable = { sessionId: null, transcriptPath: null };
    try {
      const discovered = discoverResumeToken(this.db, sessionName, nodeId);
      const sessionId = discovered.ok ? discovered.result.nativeId : null;
      if (!sessionId) return unavailable;
      const row = this.db.prepare("SELECT session_id, session_name, occupant_generation, transcript_path FROM context_usage WHERE node_id = ?")
        .get(nodeId) as { session_id: string | null; session_name: string | null; occupant_generation: string | null; transcript_path: string | null } | undefined;
      const owned = row?.session_id === sessionId && contextSampleOwnership(this.db, nodeId, {
        sessionId: row.session_id, sessionName: row.session_name, occupantGeneration: row.occupant_generation }) === "current";
      return { sessionId, transcriptPath: owned ? row.transcript_path : null };
    } catch { return unavailable; }
  }

  private lookupLatestSession(nodeId: string): SessionRow | null {
    return this.db.prepare(
      "SELECT id, session_name, status FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1"
    ).get(nodeId) as SessionRow | undefined ?? null;
  }

  private lookupManagedOwner(tmuxSession: string, targetNodeId: string, ignoreArchived: boolean): BindingOwnerRow | null {
    return findOtherSessionOwner(this.db, tmuxSession, targetNodeId, { ignoreArchived });
  }

  private isStalePaneClaimOwner(nodeId: string | null): boolean {
    if (nodeId === null) return true; // ON DELETE SET NULL retains the claim after its owner is removed.
    return this.db.prepare(`
      SELECT 1 FROM nodes n JOIN rigs r ON r.id = n.rig_id
      WHERE n.id = ? AND r.archived_at IS NOT NULL
        AND (SELECT status FROM sessions WHERE node_id = n.id ORDER BY id DESC LIMIT 1) IN ('superseded', 'detached', 'exited')
    `).pluck().get(nodeId) === 1;
  }

  private commit(input: {
    seatRef: string;
    status: SeatStatus;
    node: NodeRow;
    latestSession: SessionRow;
    reportedSource: SeatHandoverSource;
    reason: string;
    operator: string | null;
    discovered: ReturnType<DiscoveryRepository["getDiscoveredSession"]> & NonNullable<unknown>;
    contextDelivered: boolean;
    departingProcess: SeatHandoverMutationResult["sideEffects"]["departingProcess"];
    departingProcessDetail?: string;
    restorePacket?: SeatHandoverMutationResult["restorePacket"];
    /** The fresh packet carried an earlier-session recap (migration 210 records what was seen of it). */
    packetHasRecap?: boolean;
    launchToken: LaunchToken | null;
    launchedHarness?: LaunchedHarness;
    occupantGeneration: string | null;
    appliedLaunch: AppliedLaunchObservation | null;
      sourceOutcome?: SeatHandoverMutationResult["sourceOutcome"];
      launchAdditionNotes?: string[];
      startedWithoutRequired?: string[];
      /** #2985: the commit adopts the running successor of this failed attempt (`--recover`). */
      recovered?: { attempt: SeatHandoverAttempt; continuity?: "resumed"; conversationUnconfirmed?: string };
      expectedPredecessor?: { pane: string; generation: string | undefined };
  }): SeatHandoverResult {
    const handoverAt = this.now().toISOString();
    const tx = this.db.transaction(() => {
      const previous = input.expectedPredecessor;
      if (previous && (this.lookupLatestSession(input.node.id)?.id !== input.latestSession.id
        || this.sessionRegistry.getBindingForNode(input.node.id)?.tmuxPane !== previous.pane
        || this.sessionRegistry.currentOccupantTenure(input.node.id)?.generationUuid !== previous.generation)) {
        throw new Error("The incumbent binding or generation changed while the fork was staged.");
      }
      // The presence probe awaited after validation. Reclaim only the same still-stale foreign claim,
      // inside the transaction that assigns it, so a resumed owner or a new claimant cannot be overwritten.
      if (input.discovered.status === "claimed" && input.discovered.claimedNodeId !== input.node.id) {
        const current = this.discoveryRepo.getDiscoveredSession(input.discovered.id);
        if (current?.status !== "claimed" || current.claimedNodeId !== input.discovered.claimedNodeId
          || !this.isStalePaneClaimOwner(current.claimedNodeId)) {
          return null;
        }
      }
      // #2985: the recovery's checks ran before its proof's awaits; a writer outside the lease could have taken the seat
      // since. Checked again where it commits, after every refusal above (a refusal returns, and the transaction keeps
      // what it wrote), and the attempt must still be open.
      // An attempt read from the live process has no record to close: its reserved generation, registered below, is what
      // a repeated recovery finds taken.
      if (input.recovered && (!this.attemptStillCurrent(input.node.id, input.recovered.attempt)
        || (!input.recovered.attempt.evidence && !closeHandoverAttempt(this.db, input.recovered.attempt.id, "adopted", `adopted by a recovery: ${input.reason}`)))) {
        throw new RecoveryAttemptSuperseded();
      }
      const rows = this.db.prepare(
        "SELECT id FROM sessions WHERE node_id = ? AND status NOT IN ('superseded', 'detached', 'exited') ORDER BY id"
      ).all(input.node.id) as Array<{ id: string }>;
      const previousSessionIdsSuperseded = rows.map((row) => row.id);

      if (previousSessionIdsSuperseded.length > 0) {
        const placeholders = previousSessionIdsSuperseded.map(() => "?").join(",");
        this.db.prepare(
          `UPDATE sessions SET status = 'superseded', last_seen_at = datetime('now') WHERE id IN (${placeholders})`
        ).run(...previousSessionIdsSuperseded);
      }

      this.upsertBinding(input.node.id, {
        tmuxSession: input.discovered.tmuxSession,
        tmuxWindow: input.discovered.tmuxWindow,
        tmuxPane: input.discovered.tmuxPane,
      });
      // (e/Class-B): capture the RETIRING occupant's generation BEFORE registerClaimedSession mints the
      // successor's tenure below — after that mint the node's "current" generation IS the successor's
      // (the name is reused), so this is the only point the retiree's generation is resolvable. It is read by
      // this node, not by its session name: an earlier generation of the seat (an archived rig of the same
      // name) can hold a newer session row under that name.
      const tenureBefore = this.readOccupantTenure(input.node.id);
      const retiringGeneration = tenureBefore?.generationUuid ?? undefined;
      // atom-B: a seat handover mints a HANDOVER-kind occupant generation (not the default 'adopt').
      const newSession = this.sessionRegistry.registerClaimedSession(
        input.node.id,
        input.discovered.tmuxSession,
        "handover",
        input.occupantGeneration,
      );
      // A recovered or staged successor already runs with this reserved generation. Its hooks need that
      // generation registered. If the best-effort mint failed, roll back before retiring the staged incumbent.
      if ((input.recovered || previous)
        && this.sessionRegistry.currentOccupantTenure(input.node.id)?.generationUuid !== input.occupantGeneration) {
        throw new Error("the successor's reserved occupant generation could not be registered; nothing was adopted");
      }
      // Keep the handover tenure/ready registration; only discovered successors are adopted.
      if (input.reportedSource.mode !== "discovered") {
        this.db.prepare("UPDATE sessions SET origin = 'launched' WHERE id = ?").run(newSession.id);
        // It was launched in the seat's saved folder (the successor launch's node.cwd).
        this.sessionRegistry.recordLaunchedCwd(newSession.id, input.node.cwd);
        // A successor launched for a community harness records it with its launch's runner and hook declarations, as a start does,
        // so its relaunch or restore resolves the same harness. A successor OpenRig didn't launch records none.
        if (input.launchedHarness) {
          this.sessionRegistry.recordCommunityHarnessSelection(newSession.id, input.launchedHarness.app, input.launchedHarness.runner,
            input.launchedHarness.activityHooks);
          if (input.launchedHarness.launchResultFile) this.sessionRegistry.recordLaunchResultFile(newSession.id, input.launchedHarness.launchResultFile);
        }
      }
      // The receipt's lineage record: that mint is best-effort (a failure is logged and swallowed), so read it back.
      const tenure = this.readOccupantTenure(input.node.id);
      const provenanceRecordWritten = tenure !== null && tenure.kind === "handover" && tenure.id !== tenureBefore?.id
        && (input.occupantGeneration === null || tenure.generationUuid === input.occupantGeneration);
      // W3: registerClaimedSession mints the successor generation. Only now may
      // the exact adapter-returned launch effect be attached to that tenure.
      // The store is best-effort, so observation persistence can never make an
      // otherwise successful handover fail.
      if (input.appliedLaunch) {
        const successorGeneration = this.sessionRegistry.currentOccupantTenure(input.node.id)?.generationUuid;
        if (successorGeneration) {
          this.appliedLaunchObservations.recordGeneration(successorGeneration, input.appliedLaunch);
        }
      }
      // B2 (launched/fresh): persist the launch-scraped resume token atomically
      // with the claim, provenance "scrape" (mirrors StartupOrchestrator's
      // launch-token capture). Validity-guarded; a malformed token is dropped,
      // never a bad write. The token is never logged.
      // A community harness's own conversation (`community:<name>`, a type the built-in validator doesn't know) is recorded
      // as a start records it: with its launcher's or OpenRig's provenance, else (Pi RPC's validated session file) scraped.
      // The type and shape are checked as a runtime switch's commit checks them.
      const harness = input.launchedHarness;
      if (input.launchToken && harness) {
        const { token, resumeType, provenance } = input.launchToken;
        if (resumeType === `community:${harness.app}` && usableCommunityNativeRef(token)) {
          if (provenance) this.sessionRegistry.recordLauncherReportedToken(newSession.id, resumeType, token, provenance);
          else this.sessionRegistry.updateResumeToken(newSession.id, resumeType, token, "scrape");
        }
      } else if (input.launchToken) {
        const validated = validateResumeToken(input.node.runtime, input.launchToken.token);
        if (validated.ok) {
          this.sessionRegistry.updateResumeToken(newSession.id, validated.resumeType, validated.token, "scrape");
        }
      }
      if (previous) {
        // The staged fork retires the predecessor as seat owner at commit, even if its terminal cleanup must retry.
        if (previous.generation) this.appliedLaunchObservations.invalidateGeneration(previous.generation);
        this.db.prepare("UPDATE discovered_sessions SET status = 'vanished', claimed_node_id = NULL WHERE claimed_node_id = ? AND tmux_session = ? AND tmux_pane = ?")
          .run(input.node.id, input.latestSession.session_name, previous.pane);
      }
      this.discoveryRepo.markClaimed(input.discovered.id, input.node.id);
      // KI-14: the continuity label must describe THIS launch. A NULL here let node-inventory derive
      // the seat's continuity from restore_outcome — a stamp from a restore days earlier — so the
      // 2026-08-22 wave's seats reported fresh/fresh-primed while their panes ran resumed contexts.
      // fresh mode is now verified-blank at launch (successor_pane_not_blank guards it), so 'fresh'
      // is earned; a discovered successor's continuity is genuinely unknown and stays NULL.
      // OPR.0.5.5.5 — the executed source records its own continuity vocabulary
      // (the startup-orchestrator set): fresh->fresh, fork->forked,
      // rebuild->rebuilt; discovered stays null (continuity unknown to us).
      // #2985: an adopted rebuild successor whose priming packet never reached it is a fresh conversation.
      // A recovery with no record doesn't know how its successor started (fresh or rebuilt): unknown, as a discovered one's.
      const continuityOutcome = input.recovered?.attempt.evidence ? null : input.recovered?.continuity ?? (input.reportedSource.mode === "fresh" ? "fresh"
        : input.reportedSource.mode === "fork" ? "forked"
        : input.reportedSource.mode === "rebuild" ? (input.recovered?.attempt.contextDelivery === "not_sent" ? "fresh" : "rebuilt")
        : null);
      this.db.prepare(`
        UPDATE nodes SET
          occupant_lifecycle = 'active',
          continuity_outcome = ?,
          handover_result = 'complete',
          previous_occupant = ?,
          handover_at = ?
        WHERE id = ?
      `).run(continuityOutcome, input.latestSession.session_name, handoverAt, input.node.id);
      // The successor's own row says how it started (migration 210); a discovered successor stays unknown. A fork or a
      // rebuild carries no predecessor recap; a fresh successor's is recorded from what its packet's send showed.
      if (continuityOutcome) {
        this.sessionRegistry.setContinuity(newSession.id, continuityOutcome);
        // What was seen of the packet: its own status, else (a packet sent and seen consumed) consumed.
        this.sessionRegistry.setRecap(newSession.id, !input.packetHasRecap ? "none"
          : input.restorePacket?.status === "accepted" ? "accepted"
          : input.restorePacket?.status === "unconfirmed" || !input.contextDelivered ? "unconfirmed" : "consumed");
      }

      // Ghost-stage (e) re-key seam — the rebind is done; now invalidate the RETIRING occupant's
      // seat-name-keyed stores so the successor never inherits a ghost (drained compaction stage, frozen
      // telemetry sample, delayed lifecycle message to the retired generation). The ghost-stage slice
      // owns the per-store impls behind OccupantInvalidator; this seat owns this single call. Under the
      // cutover the successor reuses the seat name, so retiring === successor here — Class-A is safe by
      // TIMING (runs before the successor writes) and Class-B is gen-scoped via retiringGeneration (the
      // retiree's generation, captured above pre-mint). Optional dep: absent → skipped, never blocks.
      // #3044 C3: a recovery's successor has already run, so the timing doesn't cover its sidecar; the successor's
      // generation keeps a sidecar it wrote itself, best effort (the collector writes from another process).
      this.occupantInvalidator?.invalidateRetiringOccupant({
        retiringSessionName: input.latestSession.session_name,
        successorSessionName: input.discovered.tmuxSession,
        retiringGeneration,
        ...(input.occupantGeneration ? { successorGeneration: input.occupantGeneration } : {}),
      });

      const event = this.eventBus.persistWithinTransaction({
        type: "seat.handover_completed",
        rigId: input.status.rig_id,
        nodeId: input.node.id,
        logicalId: input.status.logical_id,
        previousOccupant: input.latestSession.session_name,
        currentOccupant: input.discovered.tmuxSession,
        source: input.reportedSource.raw,
        reason: input.reason,
        operator: input.operator,
        ...(input.restorePacket ? { restorePacket: input.restorePacket } : {}),
        ...(input.sourceOutcome ? { sourceOutcome: input.sourceOutcome } : {}),
        ...(input.launchAdditionNotes?.length ? { launchAdditionNotes: input.launchAdditionNotes } : {}),
        // #2456: the seat list reads this while the successor's session is the seat's current one.
        ...(input.startedWithoutRequired?.length ? { startedWithoutRequired: input.startedWithoutRequired, successorSessionId: newSession.id } : {}),
        ...(input.recovered ? { recoveredFrom: this.recoveredFrom(input.recovered.attempt) } : {}),
        // #3218 item 6: the seat's history says when the recorded conversation was not confirmed (its session file unread).
        ...(input.recovered?.conversationUnconfirmed ? { conversationUnconfirmed: input.recovered.conversationUnconfirmed } : {}),
      });
      // A later handover took the seat: a successor an earlier failed one left is no longer adoptable.
      if (!input.recovered) abandonOpenHandoverAttempt(this.db, input.node.id, "a later handover took the seat");
      return { newSessionId: newSession.id, previousSessionIdsSuperseded, event, provenanceRecordWritten };
    });

    let committed: { newSessionId: string; previousSessionIdsSuperseded: string[]; event: PersistedEvent; provenanceRecordWritten: boolean };
    try {
      const outcome = tx();
      if (outcome === null) {
        return {
          ok: false,
          code: "discovered_not_active",
          message: `Discovery record "${input.discovered.id}" no longer has a stale owner claim.`,
          guidance: "Inspect the current discovery owner and successor state before retrying.",
        };
      }
      committed = outcome;
    } catch (err) {
      if (err instanceof RecoveryAttemptSuperseded && input.recovered) {
        if (!input.recovered.attempt.evidence) closeHandoverAttempt(this.db, input.recovered.attempt.id, "abandoned", "another occupant took the seat during the recovery");
        return { ok: false, code: "handover_attempt_superseded",
          message: "Another occupant took the seat while the recovery was proving the successor; nothing was adopted.",
          guidance: `Inspect the seat with: rig seat status ${shellQuote(input.seatRef)}` };
      }
      return {
        ok: false,
        code: "handover_commit_failed",
        message: `Seat handover commit failed: ${err instanceof Error ? err.message : String(err)}`,
        guidance: "Inspect daemon logs and retry after the seat state is consistent.",
      };
    }

    // S19 ruling 01530 — the SOLE narrow call: after the commit lands, the activity
    // oracle sees the swap as its own event, keyed by the durable node id, identified
    // by the successor tenure (never the retiree's). In-memory, post-commit, optional.
    try {
      this.activityOracle?.declareOccupantSwap(input.node.id, committed.newSessionId);
    } catch (err) {
      // A notification failure cannot roll back the committed binding or abandon its grant.
      console.warn(`Seat activity swap notification failed: ${err instanceof Error ? err.name : typeof err}`);
    }

    this.eventBus.notifySubscribers(committed.event);
    // Read back the node this handover selected, by its id: a rebuilt name can find another seat (a dotted logical-id spelling
    // matches a seat whose tmux session holds that exact name, as delivery does).
    const postStatus = this.statusService.getStatusByNodeId(input.node.id);
    const currentStatus = postStatus.ok
      ? {
          sessionStatus: postStatus.status.session_status,
          startupStatus: postStatus.status.startup_status,
          occupantLifecycle: postStatus.status.occupant_lifecycle,
          continuityOutcome: postStatus.status.continuity_outcome,
          handoverResult: postStatus.status.handover_result,
          previousOccupant: postStatus.status.previous_occupant,
          handoverAt: postStatus.status.handover_at,
          restoreOutcome: postStatus.status.restore_outcome,
        }
      : {
          sessionStatus: "running",
          startupStatus: "ready" as const,
          occupantLifecycle: "active" as const,
          continuityOutcome: null,
          handoverResult: "complete" as const,
          previousOccupant: input.latestSession.session_name,
          handoverAt,
          restoreOutcome: input.status.restore_outcome,
        };

    return {
      ok: true,
      result: {
        ok: true,
        dryRun: false,
        mutated: true,
        continuityTransferred: false,
        seat: {
          ref: input.seatRef,
          rigId: input.status.rig_id,
          rigName: input.status.rig_name,
          logicalId: input.status.logical_id,
          podId: input.status.pod_id,
          podNamespace: input.status.pod_namespace,
          runtime: input.status.runtime,
        },
        source: input.reportedSource,
        reason: input.reason,
        operator: input.operator,
        previousOccupant: input.latestSession.session_name,
        currentOccupant: input.discovered.tmuxSession,
        previousSessionIdsSuperseded: committed.previousSessionIdsSuperseded,
        newSessionId: committed.newSessionId,
        discovery: {
          id: input.discovered.id,
          status: "claimed",
          tmuxSession: input.discovered.tmuxSession,
          tmuxPane: input.discovered.tmuxPane,
        },
        currentStatus,
        handoverAt,
        eventSeq: committed.event.seq,
        ...(input.sourceOutcome ? { sourceOutcome: input.sourceOutcome } : {}),
        ...(input.launchAdditionNotes?.length ? { launchAdditionNotes: input.launchAdditionNotes } : {}),
        ...(input.startedWithoutRequired?.length ? { startedWithoutRequired: input.startedWithoutRequired } : {}),
        ...(input.recovered ? { recoveredFrom: this.recoveredFrom(input.recovered.attempt) } : {}),
        ...(input.restorePacket ? { restorePacket: input.restorePacket } : {}),
        sideEffects: {
          departingSessionKilled: false,
          departingProcess: input.departingProcess,
          ...(input.departingProcessDetail ? { departingProcessDetail: input.departingProcessDetail } : {}),
          startupContextDelivered: input.contextDelivered,
          provenanceRecordWritten: committed.provenanceRecordWritten,
        },
      },
    };
  }

  /** The node's current occupant tenure, or null when the ledger can't be read (then nothing proves a write). */
  private readOccupantTenure(nodeId: string): ReturnType<SessionRegistry["currentOccupantTenure"]> {
    try { return this.sessionRegistry.currentOccupantTenure(nodeId); } catch { return null; }
  }

  private upsertBinding(nodeId: string, fields: { tmuxSession: string; tmuxWindow: string | null; tmuxPane: string | null }): void {
    const existing = this.db.prepare("SELECT id FROM bindings WHERE node_id = ?").get(nodeId) as { id: string } | undefined;
    if (existing) {
      this.db.prepare(`
        UPDATE bindings SET
          attachment_type = 'tmux',
          tmux_session = ?,
          tmux_window = ?,
          tmux_pane = ?,
          external_session_name = NULL,
          updated_at = datetime('now')
        WHERE node_id = ?
      `).run(fields.tmuxSession, fields.tmuxWindow, fields.tmuxPane, nodeId);
      return;
    }

    this.db.prepare(`
      INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_window, tmux_pane)
      VALUES (?, ?, 'tmux', ?, ?, ?)
    `).run(ulid(), nodeId, fields.tmuxSession, fields.tmuxWindow, fields.tmuxPane);
  }
}

/** Assemble the restore packet delivered to a fresh successor: seat identity + handover reason +
 *  predecessor session + the captured predecessor terminal, and a bounded LABELED-FROM-RECORD recap
 *  of the last few predecessor exchanges + a receipt line naming the predecessor record path
 *  (honest-degraded). The recap is the permanent claude-runtime leg of scrollback preservation —
 *  claude-code seats run in the tmux alternate screen, which keeps no scrollback buffer, so no
 *  successor pane can natively scroll into the predecessor conversation there; the cutover's
 *  respawn-pane owns native scrollback on codex seats. Never called "scrollback": the label must
 *  make replay unmistakable, because passing a replayed recap off as native history is the one
 *  thing the requirement cannot survive. Exported for unit test. */
/** #2456: the first section of a fresh or rebuild successor's turn: the seat's startup files to read, by path, role first.
 *  A pointer asks the successor to read; it isn't the pasted text a start sends. */
function startupFilesSection(files: SeatStartupTextFile[]): string[] {
  if (files.length === 0) return [];
  return [
    "--- Your seat's startup files: read each before anything else, in order ---",
    ...files.map((file) => file.present
      ? `- ${file.absolutePath}${file.role ? " (your role)" : ""}`
      : `- MISSING: ${file.absolutePath}${file.required ? " (required; OpenRig couldn't find it, so you start without it)" : ""}`),
  ];
}

export function buildRestorePacket(info: {
  seatRef: string;
  reason: string;
  departingSession: string;
  handoverAt: string;
  capturedContext: string;
  /** The last few predecessor exchanges read from the provider JSONL, bounded on count and per-exchange length. */
  recap?: Array<{ role: string; content: string }>;
  /** The predecessor provider record path (claude transcript_path / codex rollout_path). */
  recordPath?: string | null;
  /** B16 — the NAMED reason when no recap resolved; rendered as its own labeled line so the absence
   *  is visible in the pane (honest-degraded means labeled, not silent). */
  recapUnavailableReason?: string;
  /** OPR.0.5.3.5 mini-req 7 — the AUTHORED seat recap (decisions-with-rationale, written by the
   *  outgoing occupant): rendered as a POINTER to its address (no-copy composition — the packet
   *  never inlines the bytes; the successor pulls by address). */
  authoredRecap?: { address: string; chainLength: number };
  /** Labeled absence for the authored leg (B16 doctrine — never a silent omission). */
  authoredRecapAbsentReason?: string;
  /** #2456: the line naming managed guidance blocks the handover left as they are (edited, or possibly stale). */
  guidanceNote?: string;
  /** #2456: the seat's send_text startup files, listed first so the successor reads them before the predecessor's context. */
  startupFiles?: SeatStartupTextFile[];
}): string {
  const captured = info.capturedContext.trim();
  const startup = startupFilesSection(info.startupFiles ?? []);
  const lines = [
    "=== OpenRig seat handover — restore context ===",
    `Seat: ${info.seatRef}`,
    `Reason: ${info.reason}`,
    `Predecessor session: ${info.departingSession}`,
    `Handover at: ${info.handoverAt}`,
    "",
    ...(startup.length > 0 ? [...startup, ""] : []),
    "--- Predecessor terminal (captured) ---",
    captured.length > 0 ? captured : "(no capture available)",
  ];
  // The from-record recap + receipt, ONLY when a record is actually available (no fabrication).
  // B16 — an absent recap is no longer a silent omission: the packet names the reason, so a
  // successor (and the operator reading the pane) can tell "nothing resolved because X" from
  // "the feature never ran".
  lines.push(...recapSectionLines(info));
  // The AUTHORED recap leg (mini-req 7): a pointer, never inlined bytes — the
  // successor pulls by address so there is exactly one copy to trust.
  if (info.authoredRecap) {
    const chainNote = info.authoredRecap.chainLength > 0
      ? ` (${info.authoredRecap.chainLength} superseded predecessor${info.authoredRecap.chainLength === 1 ? "" : "s"} retained on the seat tree)`
      : "";
    lines.push(
      "",
      `--- Authored seat recap: ${info.authoredRecap.address}${chainNote} ---`,
      "Composed into handover/post-compaction profiles automatically (rig context profile <pack> --situation handover --rig <rig> --seat <seat>); or read it directly at the seat tree address above.",
    );
  } else if (info.authoredRecapAbsentReason) {
    lines.push(
      "",
      `--- Authored seat recap: ${info.authoredRecapAbsentReason} ---`,
    );
  }
  if (info.guidanceNote) lines.push("", info.guidanceNote);
  return lines.join("\n");
}
