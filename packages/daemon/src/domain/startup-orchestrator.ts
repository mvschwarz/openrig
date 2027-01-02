import { DEFAULT_CLAUDE_MANAGED_BLOCK_FILE } from "./managed-blocks.js";
import { managedBlockRecords, removeDeselectedGuidance } from "./managed-block-records.js";
import { TYPED_FIRST_INPUT_FOLD_BUDGET_BYTES, IDENTITY_ONLY_STARTUP_ASK } from "./startup-first-input.js";
import fs from "node:fs";
import { currentSessionIdentityAction } from "./session-identity-action.js";
import { ActivityGrantStore } from "./activity-grants.js";
import { CLAUDE_ACTIVITY_HOOKS_RESOURCE_TYPE } from "./claude-activity-hooks.js";
import { codexGuidanceWarning, type CodexGuidanceObservation } from "./codex-guidance-budget.js";
import { applyStartupTextOverrides } from "./seat-startup-text.js";
import { nonInterruptiveNotice } from "../adapters/non-interruptive.js";
import { planModelAliasNotice } from "../adapters/yolo-mode.js";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { SessionRegistry } from "./session-registry.js";
import type { EventBus } from "./event-bus.js";
import type { TmuxAdapter } from "../adapters/tmux.js";
import { isClaudeResumeType } from "../adapters/claude-resume.js";
import type { StartupAction, StartupProofSelection, StartupFailureStage } from "./types.js";
import type {
  RuntimeAdapter, NodeBinding, ResolvedStartupFile, HarnessLaunchResult,
  ProjectionResult, StartupDeliveryResult, ForkSource, ReadinessResult, PreparedInput,
} from "./runtime-adapter.js";
import { isAttentionRequiredReadinessCode, resolveConcreteHint } from "./runtime-adapter.js";
import { isClaudeFragmentEntry, savedProjectionEntry, type ProjectionPlan, type ResolveClaudeFragments } from "./projection-planner.js";
import { hasVerifiedStartupProof, issueStartupChallenge, STARTUP_PROOF_INSTRUCTION_LINE } from "./startup-proof.js";
import { resolveStartupProof } from "./startup-resolver.js";
import { AppliedLaunchObservationStore } from "./applied-launch-observation-store.js";
import { NativePermissionStore } from "./native-permission-store.js";
import { readSeatClaudeMcp } from "./claude-mcp.js";
import { isLaunchWrapperRuntime, readSeatLaunchWrapper } from "./launch-wrapper.js";
import { RigRepository } from "./rig-repository.js";
import { refreshRigClaudeManagedBlockFile } from "./claude-managed-block-source.js";
import { SessionTransport, inspectStartupStagedText } from "./session-transport.js";
import { watchPromptSubmit, type PromptSubmitWatch } from "./prompt-submit-watch.js";
import { settleOwnStartupPaste, startupLonePasteLabel, startupSubmissionEvidence, STARTUP_SUBMIT_CAPTURE_LINES, STARTUP_SUBMIT_EVIDENCE_WAIT_MS, STARTUP_SUBMIT_RETRIES, STARTUP_UNCONFIRMED_REASON, waitForClaudeInputBox, type StartupSubmissionDiagnostic } from "./startup-submission-evidence.js";
import type { AppliedLaunchObservation } from "./permission-drift.js";
import { resolveReadinessTimeoutMs } from "./readiness-timeout.js";
import { describeUnrunLaunch, withUnrunLaunch } from "./unrun-launch.js";
import { SettingsStore } from "./user-settings/settings-store.js";
import { shellQuote } from "../adapters/shell-quote.js";
import { claudeCommandSessionToken, observeClaudePaneRuntime, observeClaudeResumeLaunch, processArgv, verifyAgentExitedToShell, verifyClaudePaneRuntime, verifyPaneEmptyShell, type ClaudeLaunchedProcess, type NativeProcessLister } from "./native-process-lineage.js";
import { readNativeProcessLaunch, type NativeProcessLaunch } from "./native-process-arguments.js";
import { readProcessTableCensusNow } from "./process-table.js";
import { claudeVersion } from "./hook-bridge.js";
import { isCustomLauncherScript, isVersionFile, launcherTarget, resolveClaudeLauncher, runningClaudeFile, versionOfRunningFile } from "./claude-launch-record.js";
import { readNativeExecutablePaths } from "./native-process-executable.js";
import { rebindAndVerifyPaneIdentity } from "./seat-attention-reconciler.js";
import { CommunityHarnessRuntimeAdapter, launchedCommunityHarness } from "../adapters/community-harness-runtime-adapter.js";
import { join } from "node:path";
import { guidanceFileIsLink, readFootprintAnswer, readGuidanceFile, routerLineSkipReason, type FootprintAnswer, type RouterLineWriteResult } from "./footprint-choice.js";
import { SEAT_SKILLS_BOOTSTRAP_BLOCK_ID, describeSkillRouterFootprint, seatSkillsLineEdited, refusedSeatSkillsRootForNode, seatCatalogKeptNote, seatRouterKeptNote, seatSkillRejectionNotes, seatSkillPathsForNode, seatSkillPluginDirForNode, writeSeatSkillCatalog, writeSeatSkillRouter } from "./seat-skill-storage.js";
import { claudeSideloadOffNotes, persistedActivityHooksSelected, pluginPathsOf, seatCorePluginSelection } from "./claude-core-plugin-env.js";
import { recordConversationPromptForNode, recordForkConversationPromptForNode, seatLaunchAdditionsForLaunch, systemPromptPendingNoteForNode } from "./seat-launch-additions.js";
import { launchHeldMessagesNotice } from "./outbox-handler.js";
import { guidanceFileSharedByLink, lstatLinkInfo, claudeContextGuidanceFile, keptGuidanceSeatLine, seatGuidanceFile } from "./restore-guidance.js";
import { claudeConversationNeverSaved, seatNativeRecord, type SessionRecap } from "./native-session-history.js";
import { claudeForkForResume, forkReopenResult, forkUnavailableMessage, recordForkReopen } from "./claude-fork-reopen.js";
import { buildFreshRecapPacket, recapFromRecord } from "./predecessor-recap-resolver.js";
import { resumeNotice, type ResumeNotice } from "./resume-notice.js";
import { launchedRigRecord } from "./seat-rig-cli.js";

// Why a startup prompt's submission could not be confirmed, as told to the operator when the
// proof line is held back.
const UNCONFIRMED_STAGED = STARTUP_UNCONFIRMED_REASON.staged;
const UNCONFIRMED_UNOBSERVABLE = STARTUP_UNCONFIRMED_REASON.unobservable;
const UNCONFIRMED_UNCLEAR = STARTUP_UNCONFIRMED_REASON.unclear;
// A lone collapsed label after the terminal was used since OpenRig's paste: it may be a person's paste, so no Enter is pressed.
const LONE_LABEL_NOT_PROVEN = "Startup submission is unverified: the terminal was used after OpenRig's paste, so the collapsed paste label "
  + "in the input box may not be OpenRig's, and nothing more was pressed.";
const UNCONFIRMED_RETRY_REFUSED = STARTUP_UNCONFIRMED_REASON.retryRefused;
const UNCONFIRMED_NOT_REPORTED = STARTUP_UNCONFIRMED_REASON.notReported;
/** The most a community harness's launch-time first input folds (UTF-8 bytes). Its launcher gets it as one file, and the
 *  example launchers pass that text as one argument. Linux refuses a single exec argument of 128 KiB or more
 *  (MAX_ARG_STRLEN; on a 7.0 kernel with 4 KiB pages, one of 131,071 bytes runs and one of 131,072 fails with E2BIG), so
 *  this leaves room for text a launcher adds around it. A startup file that would take it past this is left out whole,
 *  with every file after it, and warned about as not delivered, as before. */
export const COMMUNITY_FIRST_INPUT_BUDGET_BYTES = 100 * 1024;
/** The most a typed first input (Claude, Codex and other terminal seats) folds beyond its first file (UTF-8 bytes). On a live
 *  kernel boot, Claude Code left a pasted first input of about 70 KB unsubmitted in its input box while one of about 62 KB
 *  went through, so a later file is folded only while the whole input stays well under that; a first file is taken
 *  whatever its size, as before. */
export { TYPED_FIRST_INPUT_FOLD_BUDGET_BYTES, IDENTITY_ONLY_STARTUP_ASK } from "./startup-first-input.js";

/**
 * The proof line is held back on purpose when the startup prompt isn't confirmed submitted. Say that
 * only this one line was skipped, so it doesn't read as the agent or the rig failing to start.
 */
export function startupProofHeldBackWarning(reason: string | undefined): string {
  return "Startup proof instruction held back: only the extra line asking the agent to run its startup check "
    + "was not sent, so nothing is typed over input that may still be in the box. The startup prompt itself was "
    + `sent, but its submission could not be confirmed: ${reason ?? "it was not observed submitted"}.`;
}

type PendingForkContext = { parentToken: string; isRestore: boolean };
/** An earlier session's recap a fresh start selected and held, never typed, because its turn was refused first. */
export type HeldPredecessorRecap = { nativeId: string; runtime: "claude-code" | "codex"; why: "fallback" | "requested" };
export type SigninContinuation = {
  generationUuid: string; bindingId: string; tmuxSession: string; tmuxPane: string;
  /** The original failure's boundary, retained when a retry writes a newer failure. */
  cancellationAfterSeq?: number;
};
/** `claudeSideload`: launch.claude_sideload as the launch read it (#3245); absent in an event from before it was recorded. */
export type PendingStartupContext = { eventSeq: number; claudeSideload?: boolean; signinContinuation?: SigninContinuation } & (
  | { mode: "fresh"; guidanceLaunchInstructions?: true; predecessorRecap?: HeldPredecessorRecap }
  | ({ mode: "fork" } & PendingForkContext)
);

/** Pending context belongs to this occupant and is consumed before delivery starts. */
export function readPendingStartupContext(db: Database.Database, nodeId: string, sessionId: string): PendingStartupContext | null {
  const row = db.prepare("SELECT seq, payload FROM events WHERE node_id = ? AND type IN ('node.startup_pending', 'node.startup_ready', 'node.startup_failed') ORDER BY seq DESC LIMIT 1").get(nodeId) as { seq: number; payload: string } | undefined;
  if (!row) return null;
  const event = JSON.parse(row.payload);
  if (event.type !== "node.startup_failed" || event.sessionId !== sessionId) return null;
  const sideload = typeof event.claudeSideload === "boolean" ? { claudeSideload: event.claudeSideload as boolean } : {};
  if (event.freshContextPending === true) {
    // The recap a refused start held, so the continuation types it once (it was never typed); see sendPredecessorRecap.
    const held = event.heldRecap as Partial<HeldPredecessorRecap> | undefined;
    const recap = typeof held?.nativeId === "string" && held.nativeId.trim() && (held.runtime === "claude-code" || held.runtime === "codex")
      && (held.why === "fallback" || held.why === "requested") ? { nativeId: held.nativeId, runtime: held.runtime, why: held.why } : undefined;
    const signinContinuation = event.signinContinuation
      ? { ...event.signinContinuation, cancellationAfterSeq: event.signinContinuation.cancellationAfterSeq ?? row.seq } : undefined;
    return { eventSeq: row.seq, mode: "fresh", ...sideload, ...(signinContinuation ? { signinContinuation } : {}), ...(event.guidanceLaunchInstructions === true ? { guidanceLaunchInstructions: true as const } : {}),
      ...(recap ? { predecessorRecap: recap } : {}) };
  }
  const fork = event.forkContextPending;
  if (typeof fork?.parentToken === "string" && fork.parentToken.trim() && typeof fork.isRestore === "boolean") {
    return { eventSeq: row.seq, mode: "fork", ...sideload, parentToken: fork.parentToken, isRestore: fork.isRestore };
  }
  return null;
}

export function hasClaudeResumeIdentityWork(
  sessionRegistry: SessionRegistry,
  sessionId: string,
  runtime: string | undefined,
  resumeToken: string | undefined | null,
  resumeType: string | undefined | null,
  skipHarnessLaunch?: boolean,
  continuityOutcome?: string,
): boolean {
  if (skipHarnessLaunch || runtime !== "claude-code" || !resumeToken) {
    return false;
  }
  if (continuityOutcome !== undefined && continuityOutcome !== "resumed") {
    return false;
  }
  if (resumeType !== undefined && resumeType !== null && !isClaudeResumeType(resumeType)) {
    return true;
  }
  const matches = sessionRegistry.resumeTokenMatches(sessionId, "claude_id", resumeToken.trim())
    || sessionRegistry.claudeResumeRotatedFrom(sessionId, resumeToken);
  return !matches;
}

export function hasPendingStartupWork(db: Database.Database, nodeId: string, sessionId: string): boolean {
  const row = db.prepare(
    "SELECT payload FROM events WHERE node_id = ? AND type IN ('node.startup_pending', 'node.startup_ready', 'node.startup_failed') ORDER BY seq DESC LIMIT 1",
  ).get(nodeId) as { payload: string } | undefined;
  if (!row) return true;
  try {
    const event = JSON.parse(row.payload);
    if (event.type !== "node.startup_failed") return true;
    if (event.sessionId !== sessionId) return true;
    if (event.freshContextPending === true || event.forkContextPending) return true;
    if (event.hasPendingWork !== false) return true;
    return false;
  } catch {
    return true;
  }
}

export function getLatestStartupFailedEvent(db: Database.Database, nodeId: string, sessionId: string): {
  type: string;
  sessionId?: string;
  freshContextPending?: boolean;
  forkContextPending?: { parentToken: string; isRestore: boolean };
  hasPendingWork?: boolean;
  stage?: StartupFailureStage;
  /** The failure's error text, as the event recorded it. */
  error?: string;
  notContinuable?: string;
  requestedResumeToken?: string | null;
  requestedResumeType?: string | null;
  readinessCode?: string;
} | null {
  const row = db.prepare(
    "SELECT payload FROM events WHERE node_id = ? AND type IN ('node.startup_pending', 'node.startup_ready', 'node.startup_failed') ORDER BY seq DESC LIMIT 1",
  ).get(nodeId) as { payload: string } | undefined;
  if (!row) return null;
  try {
    const event = JSON.parse(row.payload);
    if (event.type !== "node.startup_failed") return null;
    if (!event.sessionId || event.sessionId !== sessionId) return null;
    return event;
  } catch {
    return null;
  }
}

export function isRecoverableStartupFailure(db: Database.Database, nodeId: string, sessionId: string): boolean {
  if (readPendingStartupContext(db, nodeId, sessionId)) return false;
  if (hasPendingStartupWork(db, nodeId, sessionId)) return false;

  const sess = db.prepare("SELECT resume_type, resume_token FROM sessions WHERE id = ?").get(sessionId) as { resume_type?: string | null; resume_token?: string | null } | undefined;
  if (sess?.resume_token && sess.resume_type !== null && sess.resume_type !== undefined && !isClaudeResumeType(sess.resume_type)) {
    const node = db.prepare("SELECT runtime FROM nodes WHERE id = ?").get(nodeId) as { runtime?: string } | undefined;
    if (node?.runtime === "claude-code") return false;
  }

  const event = getLatestStartupFailedEvent(db, nodeId, sessionId);
  if (!event) return false;
  if (event.freshContextPending === true || event.forkContextPending) return false;
  if (event.hasPendingWork !== false) return false;
  if (event.stage !== "post_delivery_readiness" && event.stage !== "readiness_check") return false;
  return true;
}

// -- Types --

/** The seat-skills bootstrap line among a seat's startup files: the built-in guidance merged into its managed block
 *  (never the Codex catalog, which shares the logical name but is sent as text). */
export function isSeatSkillsBootstrapLine(file: Pick<ResolvedStartupFile, "path" | "deliveryHint">): boolean {
  return file.path === SEAT_SKILLS_BOOTSTRAP_BLOCK_ID && file.deliveryHint === "guidance_merge";
}

export interface StartupInput {
  /** Actions came from a snapshot and must not be changed by today's live recipe. */
  snapshotStartupActions?: boolean;
  /** Explicit history startup checks its exact source after awaited preparation. */
  beforeNativeLaunch?: () => boolean;
  /** Internal attempt state: a launch input may already have reached the harness, so it cannot be replayed. */
  firstInputPassed?: boolean;
  rigId: string;
  nodeId: string;
  sessionId: string;
  binding: NodeBinding;
  /** #3245: `launch.claude_sideload` as this launch applied it (the node launcher's result), so its startup and harness
   *  launch apply the same. */
  claudeSideload: boolean;
  adapter: RuntimeAdapter;
  plan: ProjectionPlan;
  resolvedStartupFiles: ResolvedStartupFile[];
  startupActions: StartupAction[];
  /** Whether actions were loaded from the seat's saved startup context. */
  startupActionsSource?: "saved" | "resolved";
  isRestore: boolean;
  /** Existing-seat fresh launch: resolve these Claude fragment types through today's agent spec. */
  refreshClaudeFragments?: boolean;
  deselectedGuidance?: string[];
  /**
   * OPR.0.7.0.13: a fresh relaunch's decisions about the seat's own skills (seatSkillReplay): saved skill entries and
   * startup skill files that this start must not project or install again. They stay in the saved startup context.
   */
  replaySkip?: { entryIds: ReadonlySet<string>; files: ReadonlySet<string> };
  /** Session name for harness launch (used as --name flag). */
  sessionName?: string;
  /** Resume token for restore path. Mutually exclusive with forkSource. */
  resumeToken?: string;
  /** Runtime-native type for resumeToken (for example claude_id or codex_id). */
  resumeType?: string;
  /**
   * Fork-source for new-seat-from-prior-conversation path. Mutually
   * exclusive with resumeToken. v1: kind="native_id" only. The captured
   * post-fork token (returned by the adapter) is what gets persisted on
   * the new seat — the parent token is NEVER persisted.
   */
  forkSource?: ForkSource;
  /**
   * Rebuild-mode artifact set (operator-declared via
   * `session_source.mode: rebuild`). When set, the orchestrator merges
   * these artifacts into the post-launch delivery path, fresh-launches
   * the harness with NO `resumeToken` and NO `forkSource`, and records
   * `continuityOutcome: "rebuilt"` on the seat. NEVER paired with
   * `resumeToken` or `forkSource` — rebuild is a distinct creation path.
   */
  rebuildArtifacts?: ResolvedStartupFile[];
  /** Skip harness launch (legacy nodes that already resumed via old helpers). */
  skipHarnessLaunch?: boolean;
  /** Allow runtime adapter retry_fresh fallback when native resume data is stale. */
  allowFreshFallback?: boolean;
  /** #4527: even where `allowFreshFallback` is false, start fresh when the runtime itself reports that the conversation to
   *  resume doesn't exist (`missingConversation`), and only then. For a seat that never started, whose recorded id may have
   *  nothing behind it. This resume's own plan replays nothing, so the fresh start runs again with what this returns: the
   *  seat's fresh-start plan, files, actions and binding, as a fresh launch of it has them. Read only then. Null: it can't
   *  start fresh (the caller names why), and the missing conversation fails the start as without this. No earlier-session
   *  recap is sent: there was no conversation to recap. */
  freshOnMissingConversation?: () => FreshStartInputs | null;
  /** An explicit fresh start that asked for an earlier session's recap: the native id Core recorded for that session. The
   *  recap goes in as the last startup input. A resume that falls back to fresh gets the recap of the conversation it
   *  couldn't resume without this. */
  predecessorRecap?: { nativeId: string; runtime: "claude-code" | "codex"; why?: "fallback" | "requested" };
  /** Exact resume preserves saved context; its empty Claude plan must not disable activity hooks. */
  preserveStartupContext?: boolean;
  /** Continue the same fresh occupant after a prerequisite, without another harness launch. */
  continueFreshStartup?: boolean;
  /** Only the automatic sign-in continuation carries its input condition to the adapter's paste boundary. */
  automaticContinuation?: { original: SigninContinuation; beforePaste: (pane: string) => Promise<void>;
    /** Attention can be cleared without the continuation lease; don't make its refusal automatically eligible again. */
    cancelled: () => boolean };
  /** Deliberate fresh replacement retains the seat’s durable destination obligations. */
  includeDurableObligations?: boolean;
  /** Readiness timeout in ms (defaults to runtime.readiness_timeout_seconds). */
  readinessTimeoutMs?: number;
}

/** #4527: what a fresh start after a missing conversation runs with, in place of the contained resume's. */
export type FreshStartInputs = Pick<StartupInput, "binding" | "plan" | "resolvedStartupFiles" | "startupActions" | "replaySkip" | "refreshClaudeFragments">;

type StartupSendFailure = { error: string };

type StartupDeliveryInput = StartupInput & {
  submissionWarnings: string[]; stagedSubmissionWarning?: string;
  warnings: string[];
  startupAttemptId: string; sendOrder: number; submissionDiagnostics: StartupSubmissionDiagnostic[];
  /** Claude only: whether the latest interactive send was observed submitted (a clear composer). */
  lastSubmissionConfirmed?: boolean;
  /** Claude only: why the latest interactive send was not confirmed, in words for the operator. */
  lastSubmissionUnconfirmedReason?: string;
  /** Claude only: the runtime refused an earlier startup turn (an expired login, say), so later inputs are held. */
  refusedTurn?: ReadinessResult;
  /** The automatic continuation stopped at beforePaste; that input was never typed. */
  continuationDeferred?: string;
  /** A later input was pasted before the refusal appeared; its submission is uncertain, so never replay it. */
  refusedWithStagedInput?: boolean;
  /** How many startup inputs were held after that refusal, and so are still owed. */
  heldInputs?: number;
  /** The earlier session's recap this start held without typing, for the offered continuation to type once. */
  heldRecap?: HeldPredecessorRecap;
  /** A one-shot (non-idempotent) startup action was typed, so the startup must not be delivered again as a whole. */
  oneShotSent?: boolean;
  /** Later startup actions must not paste over unconfirmed input or press Enter. */
  inputDeliveryFailure?: string;
  /** A paste this start made reached the pane, or may have. `sendOrder` counts every send attempt, including one that stopped
   *  before any paste (an OMP input that couldn't be prepared), so the ready event's `inputSent` reads this instead. */
  inputIssued?: boolean;
  /** Input was held because the agent had exited to its shell; `emptyShell`: nothing else runs under that shell. */
  agentExited?: { emptyShell: boolean };
  /** A resumed conversation's notice: it leads the first text this start types (sendLed), and is `told` once that is typed. */
  resumeNotice?: ResumeNotice & { told?: boolean };
};

export type StartupResult = {
  warnings?: string[];
  /** #4475 r2: startup's own final seat-catalog scan ran, so its rejection notes are in `warnings`. An early failure, or a
   *  catalog write that throws, leaves it unset. */
  seatCatalogScanned?: true;
  /** The deny list a Claude harness launch was given (null: none), absent when nothing launched. `notApplied` says why the
   *  saved list was left out. */
  claudeDeniedMcpServersLaunched?: NonNullable<NodeBinding["claudeDeniedMcpServers"]> | { notApplied: string } | null;
} & (
  | { ok: true; startupStatus: "ready"; continuityOutcome: "resumed" | "fresh" | "forked" | "rebuilt"; submission?: { status: "unverified" | "staged"; reasons: string[]; warning?: string; diagnostics?: StartupSubmissionDiagnostic[] };
    /** OPR.0.7.0.13 (router): what happened to the one-line bootstrap at this start, when the seat has one. */
    routerLine?: RouterLineWriteResult;
    /** #4527: this fresh start followed the runtime's own report that the conversation to resume doesn't exist, under
     *  `freshOnMissingConversation`. */
    freshAfterMissingConversation?: true;
    /** Codex (#1524): the native process the managed resume was proven on, carried to restore's join. */
    resumedProcess?: { pid: number; startedAt: string } }
  // `evidence` carries the last-N pane lines for `attention_required`
  // outcomes so restore-orchestrator's per-node mapping can populate
  // `attentionEvidence` on the RestoreNodeResult. Internal type only;
  // not persisted on the failure event.
  | { ok: false; startupStatus: "attention_required" | "failed"; errors: string[]; evidence?: string; recovery?: string; missingConversation?: true;
    claudeForkUnavailable?: true;
    /** The harness launch kept a resume it couldn't prove (the adapter's `resumeUnproven`): no gate, no proof of another
     *  conversation. Not a failed resume: the conversation is unverified. */
    resumeUnproven?: true;
    probe?: import("./native-resume-probe-evidence.js").NativeResumeProbeEvidence });

/** What one start gathers on the way, whichever way it returns. */
interface StartupScan { ran: boolean; deniedLaunched?: StartupResult["claudeDeniedMcpServersLaunched"] }

interface StartupOrchestratorDeps {
  db: Database.Database;
  sessionRegistry: SessionRegistry;
  eventBus: EventBus;
  tmuxAdapter: TmuxAdapter;
  /** Read file content for concrete-hint resolution. */
  readFile?: (path: string) => string;
  /** Sleep between paste and submit for tmux-driven TUIs. */
  sleep?: (ms: number) => Promise<void>;
  readinessSettings?: Pick<SettingsStore, "resolveOne">;
  /** Process observation for a Claude resume launch's own record of its process (#1077). */
  listProcesses?: NativeProcessLister;
  resolveClaudeFragments?: ResolveClaudeFragments;
  /** #3766: a Claude launch's record reads the launched process's own command line and environment, and the selected
   *  file's version (bounded). */
  claudeLaunchIo?: { readLaunch(pid: number): Promise<NativeProcessLaunch | null>; readVersion(executable: string): Promise<string | null>;
    /** The OS's file for a process, when the process table didn't name it. */
    readExecutable?(pid: number): Promise<string | null> };
}

/**
 * Drives one node from projected resources to startup_status: ready.
 *
 * Sequence (NS-T05):
 * 1. Mark pending, emit node.startup_pending
 * 2. Project resources (filesystem)
 * 3. Deliver pre-launch files (guidance_merge, skill_install → filesystem)
 * 4. Launch harness via adapter.launchHarness()
 * 5. Wait for harness ready (retry with exponential backoff, configurable timeout)
 * 6. For fresh sessions, inject the built-in identity anchor as the first prompt
 *    and deliver remaining post-launch files (send_text → TUI)
 * 7. Execute after_files actions
 * 8. Execute after_ready actions
 * 9. Persist startup context + resume token
 * 10. Mark ready, emit node.startup_ready
 *
 * Failure leaves startup_status: failed, node visible.
 * The caller creates session + binding first via NodeLauncher,
 * then calls startNode() with the full startup payload.
 */
export class StartupOrchestrator {
  readonly db: Database.Database;
  private sessionRegistry: SessionRegistry;
  private eventBus: EventBus;
  private tmuxAdapter: TmuxAdapter;
  private sleep: (ms: number) => Promise<void>;
  private appliedLaunchStore: AppliedLaunchObservationStore;
  private sessionTransport: SessionTransport;
  private readinessSettings: Pick<SettingsStore, "resolveOne">;
  private listProcesses: NativeProcessLister | undefined;
  private claudeLaunchIo: NonNullable<StartupOrchestratorDeps["claudeLaunchIo"]>;
  private readonly resolveClaudeFragments?: ResolveClaudeFragments;

  constructor(deps: StartupOrchestratorDeps) {
    if (deps.db !== deps.sessionRegistry.db) throw new Error("StartupOrchestrator: sessionRegistry must share the same db handle");
    if (deps.db !== deps.eventBus.db) throw new Error("StartupOrchestrator: eventBus must share the same db handle");
    this.db = deps.db;
    this.sessionRegistry = deps.sessionRegistry;
    this.eventBus = deps.eventBus;
    this.tmuxAdapter = deps.tmuxAdapter;
    this.readFile = deps.readFile ?? (() => "");
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.readinessSettings = deps.readinessSettings ?? new SettingsStore();
    this.listProcesses = deps.listProcesses;
    this.claudeLaunchIo = deps.claudeLaunchIo ?? { readLaunch: readNativeProcessLaunch, readVersion: claudeVersion,
      readExecutable: async (pid) => (await readNativeExecutablePaths([pid])).get(pid) ?? null };
    this.resolveClaudeFragments = deps.resolveClaudeFragments;
    this.appliedLaunchStore = new AppliedLaunchObservationStore(deps.db);
    this.sessionTransport = new SessionTransport({
      db: deps.db,
      rigRepo: new RigRepository(deps.db),
      sessionRegistry: deps.sessionRegistry,
      tmuxAdapter: deps.tmuxAdapter,
      eventBus: deps.eventBus,
    });
  }

  private readFile: (path: string) => string;
  private wakeGate?: import("./wake-gate.js").WakeGate;

  /** The one wake decision, for this orchestrator's own notices (its private transport included). */
  attachWakeGate(gate: import("./wake-gate.js").WakeGate): void {
    this.wakeGate = gate;
    this.sessionTransport.attachWakeGate(gate);
  }

  /** The process this Claude resume launch started, as the launch itself observes it (#1077): the one
   *  the adapter's readiness check pinned first, else one observed now. A rotation its hook later
   *  reports counts only for this process; unobserved, none counts. */
  private async recordClaudeResumeLaunch(sessionId: string, target: string | null | undefined, token: string,
    pinned: ClaudeLaunchedProcess | undefined): Promise<void> {
    try {
      if (pinned) {
        this.sessionRegistry.recordResumeLaunchProcess(sessionId, token, pinned);
        return;
      }
      if (!target) return;
      const launched = await observeClaudeResumeLaunch({ target, tmux: this.tmuxAdapter, listProcesses: this.listProcesses, token });
      if (launched) this.sessionRegistry.recordResumeLaunchProcess(sessionId, token, launched);
    } catch { /* best-effort: without it a rotation stays unproved, as before */ }
  }

  /** #3766: a fresh launch of a seat whose launch fence applies (it was restarted in place, same occupant) publishes its
   *  process for the fence, as the launch observes it (the pane's one stable foreground Claude, no resume token): its own
   *  waiters and hooks are then admitted, and the earlier process's are not. An unfenced seat observes nothing here. */
  private async recordClaudeFreshLaunch(nodeId: string, sessionId: string, target: string | null | undefined): Promise<void> {
    try {
      if (!target || !this.sessionRegistry.launchFence(nodeId)) return;
      const observed = await verifyClaudePaneRuntime({ target, tmux: this.tmuxAdapter, ...(this.listProcesses ? { listProcesses: this.listProcesses } : {}) });
      if (observed?.process.startedAt) this.sessionRegistry.recordFreshLaunchProcess(sessionId, { pid: observed.process.pid, startedAt: observed.process.startedAt });
    } catch { /* unobserved: the fence stays pending, and the seat's delivery stays typed */ }
  }

  /** #3766: what this Claude launch started, for a later in-place restart's "running before": the launched process (the
   *  pane's one stable foreground Claude; for a resume, the process its readiness pinned, seen once more), the
   *  installation's launcher (the one the launch named, else the process's `claude` looked up on its own PATH; none when
   *  only the selected file is known), the file it selected, and that file's version. The version is credited only when
   *  that file is the one the process runs, unchanged since it started: an update landing between the launch and this
   *  read would otherwise be recorded as the running version. startNode's launches (classic, managed, pod-aware restore,
   *  fork) come through here; a handover's successor and a legacy node's restore don't yet. Unobserved, nothing is
   *  recorded, and the version stays unknown. */
  private async recordClaudeLaunch(sessionId: string, target: string | null | undefined, cwd: string | undefined,
    launched: { path: string; isScript: boolean; script?: string; launcher?: string; launcherHow?: string; launcherReconstructed?: boolean } | undefined,
    pinned: ClaudeLaunchedProcess | undefined, freshToken?: string, lookupFile?: string): Promise<void> {
    try {
      if (!target) return;
      const observation = { target, tmux: this.tmuxAdapter, ...(this.listProcesses ? { listProcesses: this.listProcesses } : {}),
        ...(launched ? { selectedExecutable: launched.path, scriptLaunch: launched.isScript, ...(launched.script ? { selectedScript: launched.script } : {}) } : {}) };
      const observed = pinned ? await observeClaudePaneRuntime(observation) : await verifyClaudePaneRuntime(observation);
      if (!observed?.process.startedAt) return;
      if (pinned && (observed.process.pid !== pinned.pid || observed.process.startedAt !== pinned.startedAt)) return;
      // A fresh launch's process, when its argv names the --session-id this launch gave it: kept as a resume launch keeps
      // its process, so a later /clear in it re-anchors the rotation instead of reading as another conversation.
      if (freshToken && claudeCommandSessionToken(observed.process) === freshToken) {
        this.sessionRegistry.recordFreshLaunchConversation(sessionId, freshToken, { pid: observed.process.pid, startedAt: observed.process.startedAt });
      }
      const process = { pid: observed.process.pid, startedAt: observed.process.startedAt,
        executablePath: observed.process.executablePath ?? await this.claudeLaunchIo.readExecutable?.(observed.process.pid).catch(() => null) ?? null };
      // The launched process's own command line and environment, read at most once for this record.
      let launchRead: NativeProcessLaunch | null | undefined;
      const readLaunch = async (): Promise<NativeProcessLaunch | null> =>
        launchRead !== undefined ? launchRead : (launchRead = await this.claudeLaunchIo.readLaunch(process.pid).catch(() => null));
      let launcher: string | null;
      let how: string;
      let reconstructed = false;
      let executable: string | null;
      let paneShell: "path" | "alias" | "function" | undefined;
      // What a classic launch's pane shell found when it looked `claude` up (written before Claude started).
      const lookedUp = !launched && lookupFile ? readClassicLookup(lookupFile) : null;
      if (lookedUp?.kind === "path") {
        launcher = lookedUp.path;
        how = "the pane shell's `claude`, as it resolved it at this launch";
        executable = launcherTarget(lookedUp.path);
        paneShell = "path";
      } else if (lookedUp) {
        launcher = null;
        how = `the pane shell's \`claude\` is an ${lookedUp.kind}; only that shell can run it again`;
        // The file it runs: an npm install's Claude runs as node's script, and node's version isn't Claude's.
        executable = runningClaudeFile(process.executablePath, processArgv(observed.process.command));
        paneShell = lookedUp.kind;
      } else if (launched) {
        // A launch that names only its executable (a kept pane's resolved file) names no launcher: never take the file for one.
        // A Node-run Claude's file is its script: Node is only the process that runs it, and Node's version isn't Claude's.
        executable = launched.script ?? launched.path;
        launcher = launched.launcher && !isVersionFile(launched.launcher) ? launched.launcher : null;
        how = launcher ? launched.launcherHow ?? "the launch's `claude`, found on its PATH"
          : `the launch named only the file it runs (${executable}), not the installation's launcher`;
        reconstructed = !!launcher && launched.launcherReconstructed === true;
      } else {
        const launch = await readLaunch();
        // No executable named: the classic launch typed a bare `claude` into the pane's shell.
        const found = resolveClaudeLauncher({ argv: launch?.argv ?? processArgv(observed.process.command), env: launch?.env ?? null,
          cwd: cwd ?? null, executablePath: process.executablePath, typed: "claude" });
        ({ launcher, how } = found);
        executable = launcher ? launcherTarget(launcher) : found.file;
      }
      // A custom wrapper isn't the file the process runs (it exec'd its Claude): the running version is that file's.
      const read = executable && isCustomLauncherScript(executable) ? process.executablePath : executable;
      // Its version counts only when the file is unchanged since the process started and across the version read.
      const { version, note } = read ? await versionOfRunningFile(read, process, (file) => this.claudeLaunchIo.readVersion(file))
        : { version: null, note: "the launch's file couldn't be established" };
      // The rig command this Claude's own PATH leads to (seat-rig-cli.ts): its seat link, or for a managed launch the first
      // rig on the PATH it was given. rig ps and rig doctor compare it with the daemon's. Only those paths are kept from
      // the environment. The environment read is by pid: it counts only while that pid is still this process, read again
      // after it by a census begun then (a shared read already under way may have listed the processes before a pid was
      // reused), so a pid another process took meanwhile adds no rig to this record.
      const env = (await readLaunch())?.env;
      const listed = async (): Promise<Array<{ pid: number; startedAt?: string }>> =>
        this.listProcesses ? await this.listProcesses() : (await readProcessTableCensusNow()).rows;
      const still = !!env && (await listed().catch(() => [])).some((row) => row.pid === process.pid && row.startedAt === process.startedAt);
      const rig = still ? launchedRigRecord(env) : null;
      this.sessionRegistry.recordClaudeLaunch(sessionId, { pid: process.pid, startedAt: process.startedAt, launcher,
        launcherHow: how, ...(reconstructed ? { launcherReconstructed: true } : {}), ...(paneShell ? { paneShell } : {}), executable, version, ...(note ? { versionNote: note } : {}), by: "startup", recordedAt: new Date().toISOString(),
        ...(rig ?? {}) });
    } catch { /* unrecorded: a later restart reports the running version as unknown */ }
  }

  async startNode(input: StartupInput): Promise<StartupResult> {
    if (input.startupActions.some(isSessionIdentityAction)) {
      const current = currentSessionIdentityAction(this.db, input.nodeId, input.binding.tmuxSession ?? input.sessionName ?? "", input.adapter.runtime);
      if (current) input = { ...input, startupActions: input.startupActions.map(action =>
        isSessionIdentityAction(action) ? { ...action, value: current.value } : action) };
    }
    const warnings: string[] = [];
    const scan: StartupScan = { ran: false };
    const guidance: CodexGuidanceObservation | undefined = input.adapter.runtime === "codex" && !input.binding.codexGuidance ? {} : undefined;
    if (guidance) input = { ...input, binding: { ...input.binding, codexGuidance: guidance } };
    const result = await this.startNodeWithWarnings({ ...input, binding: { ...input.binding, claudeSideload: input.claudeSideload } }, warnings, scan);
    const guidanceWarning = guidance && codexGuidanceWarning(guidance);
    if (guidanceWarning) warnings.push(`${input.nodeId}: ${guidanceWarning}`);
    return { ...result, ...(warnings.length ? { warnings: [...new Set(warnings)] } : {}), ...(scan.ran ? { seatCatalogScanned: true as const } : {}),
      ...(scan.deniedLaunched !== undefined ? { claudeDeniedMcpServersLaunched: scan.deniedLaunched } : {}) };
  }

  private async startNodeWithWarnings(input: StartupInput, warnings: string[], scan: StartupScan = { ran: false }): Promise<StartupResult> {
    const guard = this.tmuxAdapter.deliveryGuard;
    if (guard && !guard.ownsLifecycle(input.nodeId)) {
      return guard.lifecycle([input.nodeId], () => this.startNodeWithWarnings(input, warnings, scan));
    }
    const fork = !input.skipHarnessLaunch && input.adapter.runtime === "claude-code"
      ? claudeForkForResume(this.db, input.nodeId, input.resumeType, input.resumeToken?.trim()) : undefined;
    const forkGeneration = fork ? this.sessionRegistry.currentOccupantTenure(input.nodeId)?.generationUuid : undefined;
    let forkReadyProcess: ClaudeLaunchedProcess | undefined;
    if (fork && forkReopenResult(fork) === "unavailable") {
      return {
        ...this.fail(input, "failed", [forkUnavailableMessage(this.db, fork)], undefined, false,
          undefined, true, "harness_launch", false),
        claudeForkUnavailable: true,
      };
    }
    if (!input.isRestore && !input.continueFreshStartup && !input.skipHarnessLaunch && !input.snapshotStartupActions && input.startupActions.length) {
      const actions = applyStartupTextOverrides(this.db, input.nodeId, input.startupActions, warnings, input.startupActionsSource);
      input = { ...input, startupActions: actions };
    }
    // A contained runtime reconciles saved execution before the ordinary startup prelude writes state or files.
    if (input.adapter.environment) {
      input = { ...input, binding: { ...input.binding, launchGeneration: input.binding.launchGeneration ?? this.sessionRegistry.currentOccupantTenure(input.nodeId)?.generationUuid } };
      try {
        if (!input.adapter.preflightEnvironmentStartup) throw new Error("Selected environment lacks startup reconciliation");
        await input.adapter.preflightEnvironmentStartup(input.binding, { resumeToken: input.resumeToken, resumeType: input.resumeType, forkSource: input.forkSource });
      } catch (error) {
        return { ok: false, startupStatus: "attention_required", errors: [(error as Error).message] };
      }
    }
    try {
      input = { ...input, binding: new NativePermissionStore(this.db).apply(input.binding, input.adapter.runtime) };
      if (input.adapter.runtime === "claude-code") {
        input = { ...input, binding: { ...input.binding, claudeMcp: readSeatClaudeMcp(this.db, input.nodeId) } };
      }
      if (isLaunchWrapperRuntime(input.adapter.runtime)) {
        const launchWrapper = readSeatLaunchWrapper(this.db, input.nodeId);
        const { launchWrapper: _prior, ...restBinding } = input.binding;
        input = { ...input, binding: launchWrapper ? { ...restBinding, launchWrapper } : restBinding };
      }
    } catch (error) {
      return this.fail(input, "failed", [`Permission selection: ${(error as Error).message}`], undefined, false, undefined, false, "permission_selection", true);
    }
    // #25: launch, restore replay, relaunch, continue and added members deliver
    // guidance through here, so the rig's managed-block destination is bound once
    // for the adapter. Handover does not come here: the successor launches directly
    // and reads the file already written in its cwd.
    // #4547: a fresh Claude launch (`rig seat launch --fresh`, a restore that doesn't resume natively) takes the
    // destination from the rig's spec as it is now, unless its caller already resolved it (an added member, whose
    // conflict check used it). A resume, or a continuation of a conversation already started (`rig seat continue`),
    // keeps the destination it was launched with: its caller passes the seat's pin, else the rig's saved destination.
    const rigRepo = new RigRepository(this.db);
    input = { ...input, binding: { ...input.binding, nonInterruptive: rigRepo.getRigNonInterruptive(input.rigId) } };
    const freshClaudeLaunch = input.adapter.runtime === "claude-code" && !input.resumeToken && !input.forkSource && !input.skipHarnessLaunch;
    let claudeManagedBlockFile = input.binding.claudeManagedBlockFile;
    if (!claudeManagedBlockFile && freshClaudeLaunch) {
      const refreshed = refreshRigClaudeManagedBlockFile(rigRepo, input.rigId);
      if (refreshed.warning) warnings.push(`${input.sessionName ?? input.nodeId}: ${refreshed.warning}`);
      claudeManagedBlockFile = refreshed.file;
    }
    claudeManagedBlockFile ??= rigRepo.getRigClaudeManagedBlockFile(input.rigId) ?? undefined;
    if (claudeManagedBlockFile) input = { ...input, binding: { ...input.binding, claudeManagedBlockFile } };
    // OPR.0.7.0.13: a Claude seat whose plugin OpenRig keeps (already on its CLAUDE_CODE_PLUGIN_DIRS) gets every skill
    // there, profile resources and startup skill files too. A seat without one keeps the project, as before, so a
    // skill never lands where nothing points.
    if (input.adapter.runtime === "claude-code" && !input.binding.seatSkillsRoot) {
      const seatPlugin = seatSkillPluginDirForNode(this.db, input.nodeId);
      if (seatPlugin) input = { ...input, binding: { ...input.binding, seatSkillsRoot: join(seatPlugin, "skills") } };
    }
    // OPR.0.7.0.13 (Codex C2): a Codex seat with its own storage gets its skills there, and its catalog, rebuilt after
    // this launch's projection, is what its per-seat startup text delivers.
    if (input.adapter.runtime === "omp-tui" && !input.binding.seatSkillsRoot) {
      const storage = seatSkillPathsForNode(this.db, input.nodeId);
      if (storage) input = { ...input, binding: { ...input.binding, seatSkillsRoot: storage.skillsRoot } };
    }
    const codexSeatSkills = input.adapter.runtime === "codex" ? seatSkillPathsForNode(this.db, input.nodeId) : undefined;
    if (codexSeatSkills && !input.binding.seatSkillsRoot) input = { ...input, binding: { ...input.binding, seatSkillsRoot: codexSeatSkills.skillsRoot } };
    // A seat whose storage a link refused keeps its skills' target there, where each is refused and named; they never
    // fall back into the project.
    if (!input.binding.seatSkillsRoot && (input.adapter.runtime === "claude-code" || input.adapter.runtime === "codex")) {
      const refused = refusedSeatSkillsRootForNode(this.db, input.nodeId);
      if (refused) input = { ...input, binding: { ...input.binding, seatSkillsRoot: refused.skillsRoot, seatSkillsRefused: refused.reason } };
    }
    // OPR.0.7.0.9: a Claude seat's own launch additions, the copies present in its seat storage; a missing copy is named.
    if (input.adapter.runtime === "claude-code" && !input.binding.launchAdditions) {
      const { additions, missing, refused } = seatLaunchAdditionsForLaunch(this.db, input.nodeId, input.claudeSideload !== false);
      if (additions) input = { ...input, binding: { ...input.binding, launchAdditions: additions } };
      for (const file of missing) warnings.push(`${input.sessionName ?? input.nodeId}: seat_launch_addition_missing: ${file} is not in this seat's storage; launched without it`);
      for (const reason of refused) warnings.push(`${input.sessionName ?? input.nodeId}: seat_launch_addition_refused: ${reason}; launched without it`);
    }
    const launchGeneration = this.sessionRegistry.currentOccupantTenure(input.nodeId)?.generationUuid;
    if (input.adapter.environment || input.adapter.runtime === "claude-code") input = { ...input, binding: { ...input.binding, launchGeneration: input.binding.launchGeneration ?? launchGeneration } };
    const deliveryInput: StartupDeliveryInput = { ...input, warnings, submissionWarnings: [], startupAttemptId: randomUUID(), sendOrder: 0, submissionDiagnostics: [] };
    const startupAssisted = input.adapter instanceof CommunityHarnessRuntimeAdapter && input.adapter.startupAssisted();
    const errors: string[] = [];
    let continuityOutcome: "resumed" | "fresh" | "forked" | "rebuilt" = input.resumeToken
      ? "resumed"
      : input.forkSource
        ? "forked"
        : input.rebuildArtifacts && input.rebuildArtifacts.length > 0
          ? "rebuilt"
          : "fresh";
    let appliedLaunch: AppliedLaunchObservation | undefined;
    let activityGrantId: string | undefined;
    let resumedProcess: { pid: number; startedAt: string } | undefined;
    let launchedExecutable: Extract<HarnessLaunchResult, { ok: true }>["launchedExecutable"];
    let classicLookupFile: string | undefined;
    // A fresh Claude launch's own --session-id, kept from the launch itself (never a later hook's token), so its record can
    // be taken again once readiness shows the process.
    let freshClaudeToken: string | undefined;
    const forkContext: PendingForkContext | undefined = input.adapter.runtime === "codex"
      && input.forkSource?.kind === "native_id" && input.forkSource.value?.trim()
      ? { parentToken: input.forkSource.value.trim(), isRestore: input.isRestore } : undefined;

    // 1. Mark pending
    this.sessionRegistry.updateStartupStatus(input.sessionId, "pending");
    const context = input.isRestore ? "restore" : "fresh_start";
    let startupProof: StartupProofSelection;
    try {
      startupProof = resolveStartupProof(input.startupActions, context);
    } catch (err) {
      return this.fail(input, "failed", [`Startup proof selection: ${(err as Error).message}`], undefined, false, undefined, false, "proof_selection", true);
    }
    this.eventBus.emit({ type: "node.startup_pending", rigId: input.rigId, nodeId: input.nodeId, startupProof });

    // #875: a fresh launch decides once where its managed guidance goes; a restore carries its saved choice (null for an
    // older snapshot), and a continuation carries its launch's choice, so the adapter isn't asked again and an existing
    // seat isn't silently repointed. This runs after the pending mark: a continuation claims its attempt before any await.
    // A resume of the seat's own conversation (a restore, `rig up --existing`) whose saved choice is the repository file is
    // asked too, only whether its launch can carry the guidance: the saved file stays as it is.
    const resumingConversation = Boolean(input.resumeToken) && !input.forkSource && !input.skipHarnessLaunch;
    const savedRepositoryResume = resumingConversation && input.binding.guidanceFile === null && !input.binding.guidanceLaunchInstructions;
    if ((input.binding.guidanceFile === undefined || savedRepositoryResume) && input.adapter.guidanceFileFor) {
      // A continuation launches nothing, so it never chooses guidance that only a launch carries.
      const answer = input.adapter.guidanceFileFor(input.binding, { resuming: Boolean(input.resumeToken || input.forkSource || input.skipHarnessLaunch), resumingConversation });
      const chosen = answer instanceof Promise ? await answer : answer;
      if (chosen.note) warnings.push(chosen.note);
      const file = savedRepositoryResume ? null : chosen.file;
      const guidance = { guidanceFile: file, ...(chosen.launchInstructions && file === null ? { guidanceLaunchInstructions: true } : {}) };
      input = { ...input, binding: { ...input.binding, ...guidance } };
      // A failure recorded from the delivery input keeps the choice for a later continuation too.
      deliveryInput.binding = { ...deliveryInput.binding, ...guidance };
    }

    // 2. Project resources. A contained resume has an intentionally empty replay plan,
    // not a newly selected profile with Claude hooks or OMP plugins removed.
    // RestoreOrchestrator already reconciled Claude's saved activity selection before
    // native resume. OMP keeps its selected plugin manifest. Fresh launches still
    // project empty plans to support removal.
    if (input.deselectedGuidance?.length && !input.adapter.environment) {
      const target = input.adapter.runtime === "claude-code"
        ? join(input.binding.cwd, input.binding.claudeManagedBlockFile ?? DEFAULT_CLAUDE_MANAGED_BLOCK_FILE)
        : input.binding.guidanceFile ?? join(input.binding.cwd, "AGENTS.md");
      if (guidanceFileSharedByLink(target, lstatLinkInfo)) warnings.push(`guidance_blocks_deselected_kept: ${target} is shared by a link; deselected blocks were left in place`);
      else removeDeselectedGuidance({ exists: fs.existsSync, readFile: p => fs.readFileSync(p, "utf8"),
        writeFile: (p, text) => fs.writeFileSync(p, text) }, target, input.deselectedGuidance, managedBlockRecords(this.db), warnings);
    }
    let projectionPlan = input.plan;
    if (input.continueFreshStartup && input.adapter.runtime === "claude-code") {
      // The native start already had its chance to refresh these files. A context continuation must not rewrite them.
      projectionPlan = { ...input.plan, entries: input.plan.entries.filter(entry => !isClaudeFragmentEntry(entry)) };
    } else if (input.refreshClaudeFragments && input.adapter.runtime === "claude-code" && !input.adapter.environment && this.resolveClaudeFragments) {
      const saved = input.plan.entries.filter(isClaudeFragmentEntry);
      const otherEntries = input.plan.entries.filter(entry => !isClaudeFragmentEntry(entry));
      const current: Awaited<ReturnType<ResolveClaudeFragments>> = await this.resolveClaudeFragments(input.rigId, input.binding.nodeId)
        .catch(() => ({ ok: false as const, reason: "could not resolve today's selection" }));
      if (current.ok) {
        const entries = [...otherEntries, ...current.entries];
        for (const entry of saved) {
          if (!current.entries.some(candidate => candidate.resourceType === entry.resourceType && candidate.effectiveId === entry.effectiveId)) {
            warnings.push(`Claude fragment ${entry.effectiveId} is no longer selected. Previously merged values were left in place.`);
          }
        }
        projectionPlan = { ...input.plan, entries };
        input = { ...input, plan: projectionPlan };
      } else if (!current.missingRecipe || saved.length > 0) {
        const warning = "Today's Claude fragment selection couldn't be resolved.";
        if (current.missingRecipe && saved.length > 0) {
          warnings.push(`${warning} This seat has no launch recipe. Trying its saved Claude fragments.`);
          projectionPlan = { ...input.plan, skipUnavailableClaudeFragmentSources: true };
        } else {
          if (saved.length > 0) {
            projectionPlan = { ...input.plan, entries: otherEntries };
          }
          warnings.push(`${warning} Check the seat's agent spec and launch recipe before launching again.`);
        }
      }
    }
    let projectionResult: ProjectionResult;
    if (input.adapter.runtime === "claude-code" && !input.preserveStartupContext) {
      const claudeActivitySelected = input.plan.entries.some(entry => entry.category === "runtime_resource"
        && entry.resourceType === CLAUDE_ACTIVITY_HOOKS_RESOURCE_TYPE);
      input = { ...input, binding: { ...input.binding, claudeActivitySelected } };
    }
    if (!(input.preserveStartupContext && (input.adapter.runtime === "claude-code" || input.adapter.runtime === "omp-tui") && input.plan.entries.length === 0)) try {
      const skip = input.replaySkip;
      const projectedPlan = skip && skip.entryIds.size > 0
        ? { ...projectionPlan, entries: projectionPlan.entries.filter((e) => !(e.category === "skill" && skip.entryIds.has(e.effectiveId))) }
        : projectionPlan;
      projectionResult = await input.adapter.project(projectedPlan, input.binding);
      warnings.push(...(projectionResult.warnings ?? []));
      if (projectionResult.failed.length > 0) {
        for (const f of projectionResult.failed) {
          errors.push(`Projection failed for ${f.effectiveId}: ${f.error}`);
        }
        return this.fail(input, "failed", errors, undefined, false, undefined, false, "projection", true);
      }
    } catch (err) {
      errors.push(`Projection error: ${(err as Error).message}`);
      return this.fail(input, "failed", errors, undefined, false, undefined, false, "projection", true);
    }

    // 3. Partition startup files by concrete hint: pre-launch (filesystem) vs post-launch (TUI)
    // Note: new file-building paths (NS-T05+) emit only concrete hints. The auto fallback
    // is compatibility-only for pre-NS-T05 persisted startup contexts in node_startup_context.
    //
    // Rebuild-mode artifacts (when set) are merged in front of resolvedStartupFiles
    // so the operator's trust-precedence ordering is preserved when the post-launch
    // delivery loop walks the array. Rebuild artifacts are tagged
    // appliesOn: ["fresh_start"] by the resolver, which matches the rebuild context.
    const restoreEnvironmentContext = !!input.adapter.environment && !!input.binding.environmentRestore && !!input.preserveStartupContext;
    const sourceFiles = restoreEnvironmentContext ? [] : input.rebuildArtifacts && input.rebuildArtifacts.length > 0
      ? [...input.rebuildArtifacts, ...input.resolvedStartupFiles]
      : input.resolvedStartupFiles;
    // OPR.0.7.0.13 (router, R1.1): the one-line bootstrap is delivered on its own (below), only with a yes, and never
    // stops the launch. Every start reads the answer, so a saved context from before the line was opt-in (or from while
    // it was on) delivers it only while the yes stands. Nothing already written is removed.
    const bootstrapLine = sourceFiles.filter((f) => f.appliesOn.includes(context) && !input.replaySkip?.files.has(f.absolutePath)
      && isSeatSkillsBootstrapLine(f));
    const applicableFiles = sourceFiles.filter((f) => f.appliesOn.includes(context) && !input.replaySkip?.files.has(f.absolutePath)
      && !isSeatSkillsBootstrapLine(f));
    if (input.adapter.environment) {
      try {
        if (!input.adapter.prepareEnvironmentStartup) throw new Error("Selected environment does not support required startup projection");
        const prepared = await input.adapter.prepareEnvironmentStartup(restoreEnvironmentContext ? input.resolvedStartupFiles : applicableFiles, input.binding);
        if (prepared.failed.length) return this.fail(input, "failed", prepared.failed.map(file => `Required environment startup input ${file.path}: ${file.error}`), undefined, false, undefined, false, "pre_launch_files", true);
      } catch (error) { return this.fail(input, "failed", [`Environment startup preparation: ${(error as Error).message}`], undefined, false, undefined, false, "pre_launch_files", true); }
    }
    const preLaunchFiles: ResolvedStartupFile[] = [];
    let postLaunchFiles: ResolvedStartupFile[] = [];
    for (const f of applicableFiles) {
      const hint = f.deliveryHint === "auto"
        ? resolveConcreteHint(f.path, this.safeReadFile(f.absolutePath), f.orientation)
        : f.deliveryHint;
      if (hint === "send_text") {
        postLaunchFiles.push(f);
      } else {
        preLaunchFiles.push(f);
      }
    }

    // 4. Deliver pre-launch files (filesystem: guidance_merge, skill_install)
    // Always call even with empty list so adapters can provision runtime-specific config (e.g. context collectors)
    try {
      const deliveryResult = await input.adapter.deliverStartup(preLaunchFiles, input.binding);
      warnings.push(...(deliveryResult.warnings ?? []));
      if (deliveryResult.failed.length > 0) {
        for (const f of deliveryResult.failed) {
          errors.push(`Pre-launch file delivery failed: ${f.path}: ${f.error}`);
        }
        return this.fail(input, "failed", errors, undefined, false, undefined, false, "pre_launch_files", true);
      }
    } catch (err) {
      errors.push(`Pre-launch delivery error: ${(err as Error).message}`);
      return this.fail(input, "failed", errors, undefined, false, undefined, false, "pre_launch_files", true);
    }

    // OPR.0.7.0.13 (router, R1.1): the bootstrap line, on its own: with a yes it is delivered into the seat's guidance file;
    // otherwise it is skipped with the answer's reason. A line that can't be written is this start's named result (from
    // the delivery's own error), never a failed launch.
    let routerLine: RouterLineWriteResult | undefined;
    if (bootstrapLine.length > 0) {
      let answer: FootprintAnswer | null = null;
      try { answer = readFootprintAnswer(this.readinessSettings); } catch { /* unreadable: reported as such */ }
      const target = describeSkillRouterFootprint([{ seat: input.sessionName ?? input.nodeId, runtime: input.adapter.runtime,
        cwd: input.binding.cwd ?? ".", claudeManagedBlockFile: input.binding.claudeManagedBlockFile ?? null }]).files[0]?.path;
      if (target) {
        const skip = routerLineSkipReason(answer);
        if (skip) routerLine = { answer, files: [{ path: target, outcome: "skipped", reason: skip }] };
        else if (guidanceFileIsLink(target)) {
          // A linked guidance file is someone's layout, often a file outside the project: the line isn't written through it.
          routerLine = { answer, files: [{ path: target, outcome: "linked" }] };
          warnings.push(`seat_skills_line_linked: ${target} is a link, so the line wasn't written through it; the seat started without it`);
        } else if (seatSkillsLineEdited(readGuidanceFile(target))) {
          // Someone edited the line: a start leaves their block as it is, as rig down does.
          routerLine = { answer, files: [{ path: target, outcome: "edited" }] };
          warnings.push(`seat_skills_line_edited: ${target} holds an edited seat-skills line, so this start left it as it is`);
        } else {
          try {
            // The saved line is optional, and the adapters swallow an optional file's write error; for this one isolated
            // call, mark it required so the adapter reports the real error, which is handled here without failing the start.
            const delivered = await input.adapter.deliverStartup(bootstrapLine.map((f) => ({ ...f, required: true })), input.binding);
            warnings.push(...(delivered.warnings ?? []));
            const failed = delivered.failed.find((f) => f.path === bootstrapLine[0]!.path) ?? delivered.failed[0];
            routerLine = { answer, files: [failed ? { path: target, outcome: "unwritable", error: failed.error } : { path: target, outcome: "delivered" }] };
          } catch (err) {
            routerLine = { answer, files: [{ path: target, outcome: "unwritable", error: (err as Error).message }] };
          }
          const unwritable = routerLine.files.find((f) => f.outcome === "unwritable");
          if (unwritable && unwritable.outcome === "unwritable") warnings.push(`seat_skills_line_unwritable: ${unwritable.path}: ${unwritable.error}; the seat started without it`);
        }
      }
    }

    // OPR.0.7.0.13 (router): the seat's one generated router skill, after every pre-launch skill writer, so it lists
    // every skill the seat starts with. A router that can't be written is this seat's named result; the launch goes on.
    const routerSeatSkills = input.adapter.runtime === "claude-code" ? seatSkillPathsForNode(this.db, input.nodeId) : codexSeatSkills;
    // #3245: a Claude seat launched with launch.claude_sideload off reads its router and catalog as files, and both list
    // openrig-core's skills where the vendored plugin keeps them. A fresh launch hasn't saved its startup context yet, so
    // its own plan says what it selected, even an empty one. A launch that projects nothing and keeps its saved context reads
    // the saved one: a restore, or a native resume (a pod-aware one passes isRestore false, with its token).
    const sideloadOff = input.adapter.runtime === "claude-code" && input.claudeSideload === false;
    const keepsSavedContext = input.isRestore || input.preserveStartupContext === true || Boolean(input.resumeToken);
    const ownSelection = input.plan.entries.length > 0 || !keepsSavedContext;
    const coreDir = sideloadOff ? seatCorePluginSelection({ id: input.nodeId, runtime: "claude-code" }, this.db,
      ownSelection ? pluginPathsOf(input.plan.entries) : undefined) : undefined;
    const extraSkillsRoots = coreDir ? [join(coreDir, "skills")] : [];
    if (routerSeatSkills) {
      try {
        const router = writeSeatSkillRouter(routerSeatSkills, sideloadOff ? { claudeWithoutPlugin: true, extraSkillsRoots } : undefined);
        if (router.kept) warnings.push(seatRouterKeptNote(router));
      } catch (err) { warnings.push(`seat_router_not_written: ${(err as Error).message}`); }
    }

    // OPR.0.7.0.13 (Codex C2): the seat's catalog, built after every pre-launch skill writer (projection and startup
    // skill files) and before the post-launch text that sends it, so it lists every skill the seat starts with.
    if (codexSeatSkills) {
      try {
        const catalog = writeSeatSkillCatalog(codexSeatSkills);
        // Set once the scan's findings are in hand: a write that throws names no file, so the early notes stand.
        scan.ran = true;
        if (catalog.kept) warnings.push(`${seatCatalogKeptNote(catalog)}${catalog.reason === "edited" ? ", and that file is what the seat's startup text sends" : ""}`);
        warnings.push(...seatSkillRejectionNotes(catalog));
      } catch (err) { warnings.push(`seat skill catalog not written: ${(err as Error).message}`); }
    }

    // #3245: a Claude seat launched with launch.claude_sideload off loads no plugin folder, so it gets its skills the way a
    // Codex seat does: the catalog of what's in its storage, sent once it's ready, on a fresh start or a fresh-primed
    // restore. It isn't saved with the startup context, so each start follows the setting its launch read; with no skills,
    // nothing is sent. What the seat asked for and doesn't get is named.
    if (sideloadOff) {
      warnings.push(...claudeSideloadOffNotes({
        runtime: "claude-code",
        sideload: false,
        coreSelected: coreDir !== undefined,
        seatEnv: rigRepo.getEffectiveSeatEnv(input.nodeId),
        // A launch that projects decides it (projection strips the relay when the plan drops it); a restore or resume that
        // projects nothing keeps the selection it was last launched with.
        activityHooksSelected: ownSelection
          ? input.plan.entries.some((e) => e.category === "runtime_resource" && e.resourceType === "claude_activity_hooks")
          : persistedActivityHooksSelected(this.db, input.nodeId),
      }));
      const claudeSeatSkills = seatSkillPathsForNode(this.db, input.nodeId);
      if (claudeSeatSkills) {
        try {
          const catalog = writeSeatSkillCatalog(claudeSeatSkills, { claudeWithoutPlugin: true, extraSkillsRoots, coreNotLoaded: !!coreDir });
          scan.ran = true;
          if (catalog.kept) warnings.push(`${seatCatalogKeptNote(catalog)}${catalog.reason === "edited" ? ", and that file is what the seat's startup text sends" : ""}`);
          // #4475: each SKILL.md the list couldn't index is named, as for a Codex seat (no earlier write lists this seat's).
          warnings.push(...seatSkillRejectionNotes(catalog));
          // A linked catalog isn't read through its link (as `rig skill loadout --apply` refuses it), so it isn't sent.
          const sends = catalog.reason !== "linked" && (catalog.count > 0 || catalog.reason === "edited");
          // A resume types nothing into the resumed conversation, which may predate the setting: it's named instead. A
          // legacy restore resumes before this runs (no token, no launch here); only a fresh continuation or a fork's is sent.
          const resumed = Boolean(input.resumeToken) || (input.skipHarnessLaunch === true && !input.continueFreshStartup && !input.forkSource);
          if (sends && resumed) {
            warnings.push(`claude_sideload_off: the resumed conversation isn't sent this seat's skill list; it's in ${catalog.path}`);
          } else if (sends) {
            postLaunchFiles.push({ path: "openrig-seat-skills.md", absolutePath: catalog.path, ownerRoot: claudeSeatSkills.root,
              deliveryHint: "send_text", required: false, appliesOn: [context] });
          }
        } catch (err) { warnings.push(`seat skill catalog not written: ${(err as Error).message}`); }
      }
    }

    // 7. Persist startup context for restore replay
    if (!input.preserveStartupContext) try {
      this.db.prepare(
        "INSERT OR REPLACE INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)"
      ).run(
        input.nodeId,
        JSON.stringify(input.plan.entries.map(savedProjectionEntry)),
        JSON.stringify(input.resolvedStartupFiles),
        JSON.stringify(input.startupActions),
        input.adapter.runtime,
      );
      // The chosen guidance file rides with the context it was chosen for; the row above leaves it null otherwise. A Claude
      // context records the destination this startup selected above. It follows the rig setting (null) only while that
      // setting still names the same file here: another seat's fresh launch may have changed the setting, and pinned this
      // seat, while this startup awaited its launch.
      const guidanceFile = input.adapter.runtime === "claude-code"
        ? claudeContextGuidanceFile(input.binding.cwd ?? ".", claudeManagedBlockFile, rigRepo.getRigClaudeManagedBlockFile(input.rigId))
        : input.binding.guidanceFile;
      if (guidanceFile) {
        this.db.prepare("UPDATE node_startup_context SET guidance_file = ? WHERE node_id = ?").run(guidanceFile, input.nodeId);
      }
    } catch (error) {
      return this.fail(input, "failed", [`Startup context persistence failed: ${String(error)}`], undefined, false, undefined, false, "persistence", true);
    }

    // #2456: the seat is told, in one line after it's ready, which managed blocks the adapter's guidance writes left as they
    // are (named in this start's warnings). The line is this start's own: it's added after the startup context is saved,
    // so a later replay doesn't send it again. A resume types nothing into the resumed conversation; its result names them.
    const guidanceSeatLine = input.resumeToken ? undefined : keptGuidanceSeatLine(warnings);
    if (guidanceSeatLine) {
      input = { ...input, startupActions: [...input.startupActions, { type: "send_text", value: guidanceSeatLine, phase: "after_ready", appliesOn: [context], idempotent: true }] };
      deliveryInput.startupActions = input.startupActions;
    }

    const identityAction = this.extractSessionIdentityAction(input.startupActions, context);
    let launchPrompt: { prompt: string; remainingFiles: ResolvedStartupFile[]; overBudget?: ResolvedStartupFile[] } | undefined;
    let launchChallenge: ReturnType<typeof issueStartupChallenge> | null = null;

    // 5. Launch harness (unless skipped for legacy nodes)
    // A community harness's seat: record the selection on this session before the app starts. It's provenance for
    // later reads (identity, activity, labels, restore), not launch success or identity proof. Whether this launch's
    // preset declares a runner is recorded with it, so activity follows the occupant as launched, not a later edit:
    // only a harness launch samples it, and a continuation that launches nothing keeps what was recorded.
    // A protocol: pi-rpc preset runs under OpenRig's hosted Pi-protocol runner, and its launch records that protocol.
    const communityHarness = launchedCommunityHarness(input.adapter);
    if (communityHarness) {
      try { this.sessionRegistry.recordCommunityHarnessSelection(input.sessionId, communityHarness.app,
        input.skipHarnessLaunch ? undefined : communityHarness.runner, communityHarness.activityHooks); }
      catch (err) { errors.push(`Couldn't record the community harness selection: ${(err as Error).message}`); return this.fail(input, "failed", errors); }
    }

    if (!input.skipHarnessLaunch) {
      try {
        let launchResumeToken = input.resumeToken;
        let attemptedFreshFallback = false;

        while (true) {
          if (input.adapter.runtime === "claude-code") {
            // Before the launch: Claude's SessionStart hook can land before launchHarness returns.
            try {
              this.sessionRegistry.recordResumeLaunch(input.sessionId, launchResumeToken ?? null);
            } catch { /* best-effort: without it a rotation stays unproved, as before */ }
          }
          if (input.adapter.environment) {
            const selected = input.adapter.environment.forNode(input.nodeId, input.binding.tmuxSession ?? undefined);
            if (!selected) throw new Error("The selected environment destination is unavailable");
            launchChallenge = continuityOutcome === "fresh" && startupProof.mode === "authenticated" ? issueStartupChallenge(this.eventBus, {
              rigId: input.rigId, nodeId: input.nodeId, contractSource: JSON.stringify(input.resolvedStartupFiles),
            }) : null;
            const actions = input.startupActions.filter(a => a.type === "send_text" && !isSessionIdentityAction(a)
              && a.appliesOn.includes(context) && !(input.isRestore && !a.idempotent));
            const guestText = (text: string) => input.binding.cwd && input.binding.cwd !== "/"
              ? text.split(input.binding.cwd).join(`${selected.guestRoot}/work`) : text;
            const parts = [
              ...(identityAction ? [`OpenRig-generated identity context (not a project task):\n${guestText(identityAction.value)}\nEnd of generated identity context.`] : []),
              ...actions.filter(a => a.phase === "after_ready").map(a => guestText(a.value)),
              "Read the projected CLAUDE.md and its selected startup files in this guest.",
              ...postLaunchFiles.map(file => `Read ${selected.guestRoot}/work/.openrig/startup/${encodeURIComponent(file.path)}.`),
              ...actions.filter(a => a.phase === "after_files").map(a => guestText(a.value)), ...(launchChallenge ? [launchChallenge.promptBlock] : [])];
            launchPrompt = { prompt: parts.join("\n\n"), remainingFiles: [] };
          } else if (input.adapter instanceof CommunityHarnessRuntimeAdapter && input.adapter.firstInput()
            && !launchResumeToken && continuityOutcome === "fresh" && identityAction) {
            launchChallenge = startupProof.mode === "authenticated" ? issueStartupChallenge(this.eventBus, {
              rigId: input.rigId, nodeId: input.nodeId, contractSource: JSON.stringify(input.resolvedStartupFiles),
            }) : null;
            launchPrompt = this.composeInitialSessionPrompt(deliveryInput, identityAction, postLaunchFiles,
              launchChallenge?.promptBlock ?? null, input.includeDurableObligations, { foldAllSendText: true });
          }
          if (input.beforeNativeLaunch && !input.beforeNativeLaunch()) {
            return this.fail(input, "attention_required", ["The selected seat, settings or history changed after preparation; native resume was not dispatched."], undefined, false, undefined, false, "harness_launch", true);
          }
          const launchResult = await input.adapter.launchHarness(input.binding, {
            name: input.sessionName ?? input.binding.tmuxSession ?? "",
            ...(launchPrompt ? { firstInputText: launchPrompt.prompt } : {}),
            resumeToken: launchResumeToken,
            ...(launchResumeToken && input.resumeType ? { resumeType: input.resumeType } : {}),
            ...(input.beforeNativeLaunch ? { beforeNativeDispatch: input.beforeNativeLaunch } : {}),
            ...(fork ? { observeClaudeReopen: true } : {}),
            ...(input.forkSource && !launchResumeToken ? { forkSource: input.forkSource } : {}),
          });
          // Kept from here, so a failure after a launch that left the harness running still reports what it was given.
          if (input.adapter.runtime === "claude-code" && (launchResult.ok || launchResult.recovery === "attention_required")) {
            const notApplied = launchResult.ok ? launchResult.appliedLaunch?.claudeDeniedMcpNotApplied : undefined;
            scan.deniedLaunched = notApplied
              ? { notApplied: `The saved denied MCP server list was not applied: Claude Code's settings would have been ${notApplied.bytes} UTF-8 bytes, over its 2 MiB limit.` }
              : input.binding.claudeDeniedMcpServers ?? null;
          }
          if (fork) {
            const rejected = !launchResult.ok && launchResult.claudeReopenRejected === true;
            recordForkReopen(this.db, fork, input.sessionId, forkGeneration, rejected ? "unavailable" : "unknown");
            if (rejected) {
              return {
                ...this.fail(input, "failed", [forkUnavailableMessage(this.db, fork)], undefined, false,
                  undefined, true, "harness_launch", false, launchResult.probe),
                claudeForkUnavailable: true,
              };
            }
            if (launchResult.ok && launchResult.claudeReopenReady
              && launchResult.resumeType === "claude_id" && launchResult.resumeToken === fork.resume_token) {
              forkReadyProcess = launchResult.launchedProcess;
            }
          }
          if (launchResult.firstInput) {
            input.firstInputPassed = deliveryInput.firstInputPassed = true;
            this.eventBus.emit({ type: "node.startup_first_input_passed", rigId: input.rigId, nodeId: input.nodeId,
              sessionId: input.sessionId, ...launchResult.firstInput });
            warnings.push("First startup input passed at launch; submission is not confirmed.");
            if (launchPrompt?.overBudget?.length) warnings.push(`First startup input stops at ${COMMUNITY_FIRST_INPUT_BUDGET_BYTES / 1024} KiB, the room a launcher that passes it as one argument has: ${launchPrompt.overBudget.map(file => file.path).join(", ")} didn't fit and ${launchPrompt.overBudget.length === 1 ? "isn't" : "aren't"} in it.`);
          }
          if (launchResult.modelInput?.dispatch === "confirmed") {
            this.eventBus.emit({ type: "node.startup_model_passed", rigId: input.rigId, nodeId: input.nodeId,
              sessionId: input.sessionId, model: launchResult.modelInput.model, resume: !!launchResumeToken });
            warnings.push(`Model "${launchResult.modelInput.model}" passed to the launcher at launch; which model runs is not confirmed.`);
          } else if (launchResult.modelInput) {
            warnings.push(`Model "${launchResult.modelInput.model}": the launch command's send is uncertain, so it isn't recorded as passed.`);
          }
          if (launchResult.ok) {
            activityGrantId = launchResult.activityGrantId;
            appliedLaunch = launchResult.appliedLaunch;
            resumedProcess = launchResult.resumedProcess;
            launchedExecutable = launchResult.launchedExecutable;
            classicLookupFile = launchResult.classicLookupFile;
            if (input.adapter.runtime === "claude-code" && launchResumeToken?.trim()) {
              await this.recordClaudeResumeLaunch(input.sessionId, input.binding.tmuxPane ?? input.binding.tmuxSession, launchResumeToken.trim(), launchResult.launchedProcess);
            } else if (input.adapter.runtime === "claude-code") {
              await this.recordClaudeFreshLaunch(input.nodeId, input.sessionId, input.binding.tmuxPane ?? input.binding.tmuxSession);
            }
            if (input.adapter.runtime === "claude-code") {
              freshClaudeToken = launchResumeToken?.trim() ? undefined : launchResult.resumeToken?.trim() || undefined;
              await this.recordClaudeLaunch(input.sessionId, input.binding.tmuxPane ?? input.binding.tmuxSession, input.binding.cwd ?? undefined,
                launchResult.launchedExecutable, launchResumeToken?.trim() ? launchResult.launchedProcess : undefined, freshClaudeToken,
                launchResult.classicLookupFile);
            }
            const notice = nonInterruptiveNotice(input.adapter.runtime, input.binding);
            if (notice) warnings.push(`${input.sessionName ?? input.nodeId}: ${notice}`);
            const planNote = planModelAliasNotice(input.adapter.runtime, input.binding, input.sessionName ?? input.nodeId);
            if (planNote) warnings.push(`${input.sessionName ?? input.nodeId}: ${planNote}`);
            for (const note of launchResult.warnings ?? []) warnings.push(`${input.sessionName ?? input.nodeId}: ${note}`);
            const normalizedResumeToken = launchResult.resumeToken?.trim();
            if (launchResult.launchResultFile) {
              try { this.sessionRegistry.recordLaunchResultFile(input.sessionId, launchResult.launchResultFile); } catch { /* best-effort */ }
            }
            if (normalizedResumeToken) {
              try {
                if (launchResult.resumeProvenance) {
                  this.sessionRegistry.recordLauncherReportedToken(input.sessionId, launchResult.resumeType ?? "", normalizedResumeToken, launchResult.resumeProvenance);
                } else {
                  this.sessionRegistry.updateResumeToken(input.sessionId, launchResult.resumeType ?? "", normalizedResumeToken, "scrape");
                }
              } catch { /* best-effort */ }
            }
            // #3484: the Codex process the adapter proved this resume on (exact resume lineage) is the only process a later
            // `/clear` rotation may be recorded for. No proof, no record: the guard then refuses as it does today.
            if (input.adapter.runtime === "codex" && launchResumeToken?.trim() && launchResumeToken.trim() === normalizedResumeToken
              && launchResult.resumedProcess) {
              try { this.sessionRegistry.recordCodexResumeLaunchAnchor(input.sessionId, normalizedResumeToken, launchResult.resumedProcess); }
              catch { /* best-effort: without it a rotation stays unproved */ }
            }
            // OPR.0.7.0.9: the prompt a new conversation starts with; on a resume, a changed prompt is pending.
            if (input.adapter.runtime === "claude-code" && input.binding.launchAdditions?.appendSystemPromptFile) {
              const resumed = launchResumeToken?.trim();
              if (resumed) {
                const pending = systemPromptPendingNoteForNode(this.db, input.nodeId, resumed);
                if (pending) warnings.push(`${input.sessionName ?? input.nodeId}: ${pending}`);
              } else if (normalizedResumeToken) {
                // A fork starts from its parent's conversation: it takes the parent's recorded start (or none).
                try {
                  if (input.forkSource?.value) recordForkConversationPromptForNode(this.db, input.nodeId, normalizedResumeToken, input.forkSource.value);
                  else recordConversationPromptForNode(this.db, input.nodeId, normalizedResumeToken);
                } catch { /* best-effort */ }
              }
            }
            break;
          }

          // #4527: only the runtime's own "no such conversation" lifts a disallowed fallback, never another retry_fresh. The
          // fresh start runs again from the top with the seat's fresh-start inputs: this resume's plan replayed nothing, and a
          // seat that never started never received its startup context.
          const freshStart = input.allowFreshFallback === false && launchResult.missingConversation === true
            && !!launchResumeToken && !input.firstInputPassed && launchResult.recovery === "retry_fresh"
            ? input.freshOnMissingConversation?.() : undefined;
          if (freshStart) {
            // A fresh start, never a restore: its actions run in the fresh-start context, non-idempotent ones included.
            // #3245: its binding is the seat's fresh-start one, so it gets launch.claude_sideload as startNode put it on this one.
            const fresh = await this.startNodeWithWarnings({ ...input, ...freshStart, binding: { ...freshStart.binding, claudeSideload: input.claudeSideload },
              resumeToken: undefined, resumeType: undefined, isRestore: false, preserveStartupContext: false, freshOnMissingConversation: undefined }, warnings, scan);
            if (fresh.ok) return { ...fresh, freshAfterMissingConversation: true as const };
            // The fresh start can fail at its launch or after it, so this says what was tried and what a running seat holds.
            warnings.push(`${input.sessionName ?? input.nodeId}: its runtime found no conversation to resume, so a fresh start was made instead, and it failed. If the seat is running, it's in a new conversation, not the old one.`);
            return fresh;
          }
          const shouldRetryFresh =
            !!launchResumeToken && !fork && !input.firstInputPassed
            && input.allowFreshFallback !== false
            && launchResult.recovery === "retry_fresh"
            && !attemptedFreshFallback;

          if (shouldRetryFresh) {
            launchResumeToken = undefined;
            continuityOutcome = "fresh";
            attemptedFreshFallback = true;
            continue;
          }

          // Pod-aware Codex auth-refusal (probe → verifyResumeLaunch →
          // recovery: "attention_required"). Surface as attention_required
          // startup_status with evidence so restore-orchestrator's per-node
          // mapping at lines 867-877 can return RestoreNodeResult with
          // status: "attention_required" + attentionEvidence (mirroring the
          // legacy mapping at :725-735).
          if (launchResult.recovery === "attention_required") {
            if (launchResult.appliedLaunch && launchGeneration) {
              this.appliedLaunchStore.recordGeneration(launchGeneration, launchResult.appliedLaunch);
            }
            // Preserve the attempted lineage for later no-input reconciliation,
            // but do not certify it: attention also covers runner exits/timeouts.
            // retry_fresh already cleared launchResumeToken; ordinary failures
            // skip this branch.
            // A launch that captured its identity before it failed (a composer not yet verified) records that identity too.
            const normalizedResumeToken = (launchResult.resumeToken ?? launchResumeToken)?.trim();
            const normalizedResumeType = (launchResult.resumeType ?? input.resumeType)?.trim();
            if (normalizedResumeToken && normalizedResumeType) {
              try {
                this.sessionRegistry.recordResumeAttempt(
                  input.sessionId,
                  normalizedResumeType,
                  normalizedResumeToken,
                );
              } catch { /* best-effort */ }
            }
            // The launch is retained for reconciliation; record its process as it does when ready.
            if (input.adapter.runtime === "claude-code" && normalizedResumeToken) {
              await this.recordClaudeResumeLaunch(input.sessionId, input.binding.tmuxPane ?? input.binding.tmuxSession, normalizedResumeToken, launchResult.launchedProcess);
            }
            errors.push(`Harness launch requires attention: ${launchResult.error}`);
            // isRestore selects context, not native continuity: pod-aware exact
            // resume also uses false. Only an actual fresh launch may re-prime; an
            // unverified fork keeps its unsent context for a verified continuation.
            // The launch is kept, so its notes (such as rules not applied) still describe the process that runs. They join
            // this start's other notes, which startNode returns with every result, as on a verified launch.
            for (const note of launchResult.warnings ?? []) warnings.push(`${input.sessionName ?? input.nodeId}: ${note}`);
            // A resume's attention says whether it is only unproven, so status can call it unverified and a later proof can
            // settle it; a proven mismatch or a gate says false.
            return this.fail(input, "attention_required", errors, launchResult.evidence,
              launchResult.forkIdentityPending ? forkContext ?? false : continuityOutcome === "fresh",
              undefined, false, "harness_launch", true, launchResult.probe, undefined,
              normalizedResumeToken ? launchResult.resumeUnproven === true : undefined);
          }

          if (fork && launchResult.missingConversation) {
            return this.fail(input, "attention_required", ["Claude's output did not establish whether this fork can reopen. The launch was kept for inspection."],
              undefined, false, undefined, false, "harness_launch", true, launchResult.probe);
          }
          errors.push(`Harness launch failed: ${launchResult.error}`);
          return this.fail(input, "failed", errors, undefined, false, launchResult.recovery, launchResult.missingConversation === true, "harness_launch", true, launchResult.probe);
        }
      } catch (err) {
        errors.push(`Harness launch error: ${(err as Error).message}`);
        return this.fail(input, "failed", errors, undefined, false, undefined, false, "harness_launch", true);
      }
    }

    // A successful new lean launch replaces the occupant's proof boundary even
    // if readiness later fails. Failed launches and resume/adopt retain history.
    const isFreshLaunch = continuityOutcome === "fresh" && (!input.skipHarnessLaunch || input.continueFreshStartup === true);
    // Once a startup turn was refused, the result says what's owed, whatever error comes later. Continuing replays the
    // whole fresh startup, so don't offer it for a restore, a possibly delivered one-shot, or an uncertain staged input.
    const owed = (also: string[] = [], refused = deliveryInput.refusedTurn) => deliveryInput.continuationDeferred
      ? this.fail(deliveryInput, "attention_required", also, undefined, false, undefined, false, "post_delivery_readiness", true)
      : refused ? this.owedStartup(deliveryInput, refused, continuityOutcome, isFreshLaunch && !input.isRestore && !deliveryInput.oneShotSent && !deliveryInput.refusedWithStagedInput, also) : null;
    const shouldChallenge = isFreshLaunch
      && input.adapter.runtime !== "terminal" && startupProof.mode === "authenticated";
    if (isFreshLaunch && !shouldChallenge) {
      this.eventBus.emit({
        type: "node.startup_proof_skipped", rigId: input.rigId, nodeId: input.nodeId,
        reason: input.adapter.runtime === "terminal" ? "terminal" : "not_selected",
      });
    }

    // 6. Wait for harness readiness within the configured launch window.
    const getPendingReadinessWork = () => {
      const hasRemainingIdentityWork = hasClaudeResumeIdentityWork(
        this.sessionRegistry,
        input.sessionId,
        input.adapter.runtime,
        input.resumeToken,
        input.resumeType,
        input.skipHarnessLaunch,
        continuityOutcome,
      );
      return postLaunchFiles.length > 0 || (input.startupActions ?? []).some(
        (a) => a.phase === "after_files" || a.phase === "after_ready" || isSessionIdentityAction(a) || a.type === "send_text",
      ) || hasRemainingIdentityWork;
    };
    try {
      const readinessTimeoutMs = resolveReadinessTimeoutMs(input.readinessTimeoutMs, this.readinessSettings);
      const readiness = await this.waitForReady(input, readinessTimeoutMs);
      if (!readiness.ready) {
        if (activityGrantId) new ActivityGrantStore(this.db).revoke({ grantId: activityGrantId }, "readiness_failed");
        const hasPendingReadinessWork = getPendingReadinessWork();
        if (isAttentionRequiredReadinessCode(readiness.code)) {
          if (appliedLaunch && launchGeneration) {
            this.appliedLaunchStore.recordGeneration(launchGeneration, appliedLaunch);
          }
          errors.push(`Startup requires attention: ${readiness.reason ?? "unknown"}`);
          return this.fail(input, "attention_required", errors, undefined, isFreshLaunch || (forkContext ?? false), undefined, false, "readiness_check", hasPendingReadinessWork, undefined, readiness.code);
        }
        // #4347: a launch whose script is still present (its run unconfirmed) says so, with the pane's last lines.
        const unrun = await describeUnrunLaunch(this.tmuxAdapter, input.binding.tmuxSession, input.binding.tmuxPane);
        errors.push(withUnrunLaunch(`Readiness timeout after ${readinessTimeoutMs / 1000}s — harness did not become interactive: ${readiness.reason ?? "unknown"}`, unrun));
        return this.fail(input, forkContext ? "attention_required" : "failed", errors, undefined, forkContext ?? false, undefined, false, "readiness_check", hasPendingReadinessWork, undefined, readiness.code);
      }
    } catch (err) {
      if (activityGrantId) new ActivityGrantStore(this.db).revoke({ grantId: activityGrantId }, "readiness_failed");
      errors.push(`Readiness check error: ${(err as Error).message}`);
      return this.fail(input, "failed", errors, undefined, false, undefined, false, "readiness_check", getPendingReadinessWork());
    }

    // A fresh Claude launch is recorded right after it's sent, when the pane can still show only its shell. Once readiness
    // has seen Claude, a record that didn't complete is taken again with the launch's own token, under the same guards: the
    // fence's process only while the fence is still pending, and the conversation only for the process whose argv names that
    // token. A complete record isn't taken again.
    if (freshClaudeToken) {
      let complete = true;
      try { complete = this.sessionRegistry.launchedConversation(input.sessionId) === freshClaudeToken; } catch { /* unreadable: leave it */ }
      if (!complete) {
        const target = input.binding.tmuxPane ?? input.binding.tmuxSession;
        let pending = false;
        try { pending = this.sessionRegistry.launchFence(input.nodeId)?.state === "pending"; } catch { /* unreadable: publish nothing */ }
        if (pending) await this.recordClaudeFreshLaunch(input.nodeId, input.sessionId, target);
        await this.recordClaudeLaunch(input.sessionId, target, input.binding.cwd ?? undefined, launchedExecutable, undefined, freshClaudeToken, classicLookupFile);
      }
    }

    if (input.skipHarnessLaunch && forkContext) {
      // Continuing a fork is a read-only identity check, never another fork or
      // a resume of its parent. Do this after readiness, before any prompt.
      let identity: { resumeToken: string; resumeType: string } | null | undefined;
      let captureError: string | undefined;
      try {
        identity = await input.adapter.captureForkIdentity?.(input.binding, forkContext.parentToken);
      } catch (error) { captureError = String(error); }
      // Check even a missing/failed observation before publishing a failure.
      const current = this.db.prepare("SELECT id FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(input.nodeId) as { id: string } | undefined;
      const binding = this.sessionRegistry.getBindingForNode(input.nodeId);
      if (current?.id !== input.sessionId) {
        // The newer occupant owns the node's startup event stream. Update only
        // the previous session: a late event here could hide the new pending context.
        this.sessionRegistry.updateStartupStatus(input.sessionId, "attention_required");
        return { ok: false, startupStatus: "attention_required", errors: ["The occupant changed during fork verification; no startup context was sent."] };
      }
      if (binding?.tmuxPane !== input.binding.tmuxPane || binding?.tmuxSession !== input.binding.tmuxSession) {
        return this.fail(input, "attention_required", ["The terminal binding changed during fork verification; no startup context was sent."]);
      }
      if (captureError !== undefined) {
        return this.fail(input, "attention_required", [`Fork identity verification failed: ${captureError}; no startup context was sent.`], undefined, forkContext);
      }
      if (!identity?.resumeToken || identity.resumeToken === forkContext.parentToken || identity.resumeType !== "codex_id") {
        return this.fail(input, "attention_required", ["The fork's child identity is not verified yet; no startup context was sent."], undefined, forkContext);
      }
      try {
        this.sessionRegistry.updateResumeToken(input.sessionId, identity.resumeType, identity.resumeToken, "scrape");
        if (!this.sessionRegistry.resumeTokenMatches(input.sessionId, identity.resumeType, identity.resumeToken)) {
          return this.fail(input, "attention_required", ["The verified fork child conflicts with protected session metadata; no startup context was sent."], undefined, forkContext);
        }
      } catch (error) {
        return this.fail(input, "attention_required", [`Fork identity verification failed: ${String(error)}; no startup context was sent.`], undefined, forkContext);
      }
    }

    // The adapter returned the exact enforcing value it inserted, and readiness
    // proved this managed launch became live. Persistence is deliberately
    // best-effort: observation failure yields UNKNOWN, never a failed launch.
    if (appliedLaunch && launchGeneration) {
      this.appliedLaunchStore.recordGeneration(launchGeneration, appliedLaunch);
    }

    // Normally issue proof after readiness; an opted-in launcher already received its challenge in the first input.
    // Ground truth is persisted before either delivery path.
    const challenge = launchChallenge ?? (shouldChallenge
      ? issueStartupChallenge(this.eventBus, {
          rigId: input.rigId,
          nodeId: input.nodeId,
          contractSource: JSON.stringify(input.resolvedStartupFiles),
        })
      : null);

    // A selected proof still works without a session_identity action: deliver
    // its standalone prompt after the post-launch contract files below.
    const consumedActions = new Set<StartupAction>();
    const guestInputPassed = !!input.adapter.environment && !!input.firstInputPassed;
    if (guestInputPassed) {
      postLaunchFiles = []; // All resolved files were projected before the guest's initial input.
      for (const action of input.startupActions) if (action.type === "send_text") consumedActions.add(action);
    }
    let standaloneChallenge: typeof challenge = null;
    if (continuityOutcome === "fresh" && identityAction) {
      const initialPrompt = input.firstInputPassed && launchPrompt
        ? { ok: true as const, remainingFiles: launchPrompt.remainingFiles }
        : await this.deliverInitialSessionPrompt(deliveryInput, identityAction, postLaunchFiles, challenge?.promptBlock ?? null, input.includeDurableObligations);
      if (!initialPrompt.ok) {
        errors.push(initialPrompt.error);
        return this.fail(deliveryInput, "failed", errors, undefined, false, undefined, false, "initial_prompt", true);
      }
      postLaunchFiles = initialPrompt.remainingFiles;
      if (challenge) await this.sendProofInstruction(deliveryInput, challenge.challengeId);
    } else if (challenge && !guestInputPassed) {
      standaloneChallenge = challenge;
    }

    // OPR.0.4.7.17 restore-order-correction. On a resumed
    // restore the work-triggering guidance/role.md is delivered as a post-launch
    // send_text file (step 7 below) and starts the seat's first turn at once. An
    // after_ready send_text "BEFORE you do anything else, load skills" preload
    // delivered later (step 9) therefore lands AFTER work has begun — the locked
    // action-before-work contract fails. Fix CAUSALLY, not by widening the send
    // delay: on restore, bundle the applicable after_ready send_text preload
    // action(s) IN FRONT of the first send_text post-launch file and deliver them
    // as the single leading turn — the restore analogue of the fresh
    // deliverInitialSessionPrompt identity+role.md bundle. Sequencing (not
    // timing) guarantees the preload precedes the role-triggered work turn; the
    // bundled actions are marked consumed so step 9 does not re-send them.
    //
    // A resumed conversation is told first that it has resumed, and when it stopped as far as OpenRig recorded it, so it
    // checks what changed before acting on an older plan (resume-notice.ts). It leads the first text this start types (the
    // preload, a startup file typed through the checked send, the proof challenge, or a send_text action; sendLed), in that
    // same input, and adds no input or failure of its own there. When none of those types anything (an exact resume, above
    // all), it goes with the held-message notice at the end, as one input. A retry of the same resume isn't told again. A
    // fresh start (a resume's fallback included), a fork, a rebuilt seat and a forked seat's reopen (which starts no native
    // turn, as for the held-message notice) get none, and so does a start with no terminal.
    const notice = continuityOutcome === "resumed" && !fork && !input.skipHarnessLaunch && !guestInputPassed && input.binding.tmuxSession
      ? resumeNotice(this.db, input.nodeId, new Date()) : null;
    if (notice) deliveryInput.resumeNotice = { ...notice };
    if (continuityOutcome !== "fresh") {
      const preloadActions = input.startupActions.filter(
        (a) =>
          !isSessionIdentityAction(a) && !consumedActions.has(a) &&
          a.type === "send_text" &&
          a.phase === "after_ready" &&
          a.appliesOn.includes(context) &&
          !(input.isRestore && !a.idempotent),
      );
      if (preloadActions.length > 0) {
        const preload = await this.deliverRestorePreloadPrompt(deliveryInput, preloadActions, postLaunchFiles);
        if (!preload.ok) {
          errors.push(preload.error);
          return this.fail(deliveryInput, "failed", errors, undefined, false, undefined, false, "restore_preload", true);
        }
        postLaunchFiles = preload.remainingFiles;
        for (const a of preloadActions) consumedActions.add(a);
      }
    }

    // 7. Deliver post-launch files (send_text → TUI, now that harness is ready)
    if (postLaunchFiles.length > 0) {
      try {
        // Keep reads/provisioning and required/optional errors in the adapter. Check input as for startup actions.
        const checkedSend = input.adapter.runtime === "claude-code" || input.adapter.runtime === "omp-tui"
          || (input.adapter.runtime === "codex" && this.tmuxAdapter.isNativeWindows) ? async (content: string) => {
          const failure = await this.sendLed(deliveryInput, content, (text) => this.sendInteractiveText(deliveryInput, text, "post_launch_file"));
          if (failure) throw new Error(failure.error);
        } : undefined;
        // An adapter that types its own files (Codex, Pi) runs the same check before each one, so an agent that exits
        // between two files gets neither the later file nor any after it. Its file writes still happen.
        const beforeTyping = checkedSend || input.adapter.environment ? undefined : async () => {
          if (deliveryInput.inputDeliveryFailure) {
            deliveryInput.heldInputs = (deliveryInput.heldInputs ?? 0) + 1;
            throw new Error(`Later startup input was held: ${deliveryInput.inputDeliveryFailure}`);
          }
          const exited = await this.holdForExitedAgent(deliveryInput);
          if (exited) throw new Error(exited.error);
        };
        const deliveryResult = await input.adapter.deliverStartup(postLaunchFiles, input.binding, checkedSend, beforeTyping);
        warnings.push(...(deliveryResult.warnings ?? []));
        if (deliveryInput.inputDeliveryFailure) {
          // Codex: name each required file that was not delivered. An optional file's failure has no name here.
          const undelivered = input.adapter.runtime === "codex" ? deliveryResult.failed.map(f => `Post-launch file delivery failed: ${f.path}: ${f.error}`) : [];
          return this.fail(deliveryInput, "attention_required", undelivered.length ? undelivered : [deliveryInput.inputDeliveryFailure], undefined, false, undefined, false, "post_launch_files", true);
        }
        if (deliveryResult.failed.length > 0) {
          for (const f of deliveryResult.failed) {
            errors.push(`Post-launch file delivery failed: ${f.path}: ${f.error}`);
          }
          return owed(errors) ?? this.fail(deliveryInput, "failed", errors, undefined, false, undefined, false, "post_launch_files", true);
        }
      } catch (err) {
        errors.push(`Post-launch delivery error: ${(err as Error).message}`);
        return owed(errors) ?? this.fail(deliveryInput, "failed", errors, undefined, false, undefined, false, "post_launch_files", true);
      }
    }

    // Challenge-only delivery remains best-effort. Staging is reported without
    // turning a recoverable composer into a startup failure/occupant rollback.
    if (standaloneChallenge && input.binding.tmuxSession) {
      const challengeFailure = await this.sendLed(deliveryInput, standaloneChallenge.promptBlock,
        (text) => this.sendInteractiveText(deliveryInput, text, "challenge"));
      if (!challengeFailure) await this.sendProofInstruction(deliveryInput, standaloneChallenge.challengeId);
    }

    // 8. Execute after_files actions
    const afterFilesResult = await this.executeActions(deliveryInput, "after_files", consumedActions);
    if (!afterFilesResult.ok) {
      return owed(afterFilesResult.errors) ?? this.fail(deliveryInput, "failed", afterFilesResult.errors, undefined, false, undefined, false, "after_files", true);
    }

    // 9. Execute after_ready actions (skipping any preload actions already
    // delivered ahead of role.md by the restore-order bundling above).
    const afterReadyResult = await this.executeActions(deliveryInput, "after_ready", consumedActions);
    if (!afterReadyResult.ok) {
      return owed(afterReadyResult.errors) ?? this.fail(deliveryInput, "failed", afterReadyResult.errors, undefined, false, undefined, false, "after_ready", true);
    }

    // A fresh session that should know what came before: a resume that fell back to fresh, or a fresh launch that asked.
    // Its recap, from the earlier session's own record, is the last startup input. It goes through the same checked send
    // as the others, before the checks below, so a refusal holds it or leaves it staged and the start reads as owed,
    // never ready. The row records only what this send showed.
    // `rig seat continue` of a fresh start brings back a recap the first attempt held, and types it this once.
    const startsFresh = !input.skipHarnessLaunch || input.continueFreshStartup === true;
    const recap = startsFresh && continuityOutcome === "fresh"
      ? await this.sendPredecessorRecap(deliveryInput, input.resumeToken?.trim()
        ? { nativeId: input.resumeToken.trim(), runtime: input.adapter.runtime, why: "fallback" as const }
        : input.predecessorRecap ? { nativeId: input.predecessorRecap.nativeId, runtime: input.predecessorRecap.runtime,
          why: input.predecessorRecap.why ?? "requested" as const } : null)
      : "none";

    const held = owed();
    if (held) return held;
    if (deliveryInput.inputDeliveryFailure) {
      return this.fail(deliveryInput, "attention_required", [deliveryInput.inputDeliveryFailure], undefined, false, undefined, false, "post_delivery_readiness", true);
    }

    // Delivering the first native prompt can reveal a provider refusal or
    // interactive gate. Bundled identity/preload prompts consume their files,
    // so the remaining file list alone does not tell us whether context was sent.
    if (postLaunchFiles.length > 0 || deliveryInput.sendOrder > 0) {
      try {
        const readiness = await this.checkStartupReady(input);
        if (!readiness.ready && isAttentionRequiredReadinessCode(readiness.code)) {
          if (activityGrantId) new ActivityGrantStore(this.db).revoke({ grantId: activityGrantId }, "post_delivery_readiness_failed");
          // A fresh Claude start whose last startup turn was refused hasn't read what that turn sent: it's owed too.
          const refusedLast = input.adapter.runtime === "claude-code" && isFreshLaunch && deliveryInput.sendOrder > 0
            ? owed([], readiness) : null;
          if (refusedLast) return refusedLast;
          const hasRemainingIdentityWork = hasClaudeResumeIdentityWork(
            this.sessionRegistry,
            input.sessionId,
            input.adapter.runtime,
            input.resumeToken,
            input.resumeType,
            input.skipHarnessLaunch,
            continuityOutcome,
          );
          return this.fail(deliveryInput, "attention_required", [readiness.reason ?? "The native provider prerequisite failed after context delivery."], undefined, false, undefined, false, "post_delivery_readiness", hasRemainingIdentityWork);
        }
      } catch (error) {
        // An unavailable observation is not a positive provider prerequisite.
        this.recordSubmissionWarning(deliveryInput, `Post-delivery runtime state is unverified: ${(error as Error).message}`,
          `Post-delivery runtime state is unverified in ${input.binding.tmuxSession}: ${(error as Error).message}`);
      }
    }

    // Managed Claude resume needs agreement on the launched row, not a successful
    // scrape write: an equal hook/operator token may reject that lower-rank write.
    // Check after readiness/actions so a concurrent protected update is included.
    // Omitted type is inferred; claude_name may normalize to a proved claude_id.
    // An explicit type for another runtime is not that supported normalization.
    if (hasClaudeResumeIdentityWork(
      this.sessionRegistry,
      input.sessionId,
      input.adapter.runtime,
      input.resumeToken,
      input.resumeType,
      input.skipHarnessLaunch,
      continuityOutcome,
    )) {
      return this.fail(deliveryInput, "attention_required", [
        "Native resume was observed but its requested type or current session metadata conflicts or could not be retained; session preserved.",
      ], undefined, false, undefined, false, "identity_verification", false);
    }

    // Keep the running conversation, but don't call an explicitly assisted startup ready.
    // The paste and Enter were attempted; continuing startup must not paste that context a second time.
    if ((deliveryInput.sendOrder > 0 || input.firstInputPassed) && startupAssisted) {
      return this.fail(deliveryInput, "attention_required", [
        `Startup assisted for community harness "${input.adapter.runtime}" in ${input.binding.tmuxSession}: ${input.firstInputPassed ? "first input was passed at launch" : "text and Enter were sent"}, but submission isn't confirmed. `
          + `Check the pane and submit any staged startup text; don't resend it. Once the seat has responded, acknowledge it with `
          + `rig seat clear-attention ${shellQuote(input.binding.tmuxSession!)} --reason ${shellQuote("Startup submission checked; seat responded")}.`,
      ], undefined, false, undefined, false, "assisted_startup", false);
    }

    // Finish awaited startup effects before observing the runtime this result certifies (#3578).
    // A seat that starts with messages waiting is told once, as the launch is (#2431): those kept while it slept are typed
    // now, in order; any other held message isn't replayed.
    const heldNotice = input.binding.tmuxSession ? launchHeldMessagesNotice(this.db, input.nodeId, input.sessionName ?? input.binding.tmuxSession) : null;
    if (heldNotice) warnings.push(heldNotice);
    // A resume's notice that no earlier input carried (an exact resume's) goes first in the same input as the held-message line.
    const resumeLine = deliveryInput.resumeNotice && !deliveryInput.resumeNotice.told ? deliveryInput.resumeNotice.text : null;
    const typedNotice = [resumeLine, heldNotice].filter((line): line is string => !!line).join("\n\n");
    let noticeTyped = false;
    // For a fork reopen, report in the result without starting a native turn.
    if (typedNotice && !fork) {
      let typed: boolean;
      if (input.adapter.runtime === "omp-tui") {
        const held = deliveryInput.heldInputs ?? 0;
        // A held-message line in this input is a wake, recorded as one (#5185); a resume's notice alone isn't.
        const deferred = !!deliveryInput.continuationDeferred;
        const asked = heldNotice ? this.wakeGate?.consider({ sessionName: input.binding.tmuxSession!, decider: "startup-held-notice", kind: "notice",
          subject: input.binding.tmuxSession!, evidenceKey: `${Date.now()}`, route: "terminal" }) : undefined;
        const failure = await this.sendInteractiveText(deliveryInput, typedNotice, "after_ready");
        // Submission is confirmed when it returns nothing, unless the input was held for a deferred continuation.
        this.wakeGate?.complete(asked?.attemptId ?? null, { reporter: "openrig-observed", route: "terminal",
          fact: deferred ? "held" : failure ? "unknown" : "accepted" });
        typed = !failure && (deliveryInput.heldInputs ?? 0) === held;
        if (failure) warnings.push(`${resumeLine ? "Resume notice" : "Held-message notice"} submission unconfirmed: ${failure.error}`);
      } else {
        const sent = await this.sessionTransport.send(input.binding.tmuxSession!, typedNotice, { openrigNotice: true,
          ...(heldNotice ? { wake: { decider: "startup-held-notice", kind: "notice", subject: input.binding.tmuxSession!, evidenceKey: `${Date.now()}` } } : {}) }).catch(() => undefined);
        // Retained input (the seat's input protection kept it as a held message) was accepted, not typed.
        typed = sent?.ok === true && sent.sent !== false;
        // A failed send whose paste reached the pane, or may have, is input this startup issued: not the notice told, and
        // never typed again, but a turn may have begun from it.
        if (!typed && (sent?.inputPhase === "written" || sent?.inputPhase === "attempted")) deliveryInput.inputIssued = true;
        if (resumeLine && !typed) warnings.push(sent?.ok ? `Resume notice kept, not typed${sent.warning ? `: ${sent.warning}` : "."}`
          : `Resume notice not delivered${sent?.error ? `: ${sent.error}` : ""}.`);
      }
      // The held-message line alone counts as before; with the resume's notice, only a typed input began a turn.
      noticeTyped = resumeLine ? typed : true;
      if (resumeLine && typed) this.noticeTold(deliveryInput);
    }

    // Local native runtimes and terminal seats need a new pane observation after launch and context delivery,
    // not the periodic reconciler's cached verdict. Guest and runner-backed adapters own their readiness proof.
    let forkIdentityVerified = false;
    if (!input.adapter.environment && input.binding.tmuxSession
      && (input.adapter.runtime === "claude-code" || input.adapter.runtime === "codex" || input.adapter.runtime === "terminal")) {
      const current = () => {
        const session = this.sessionRegistry.getSessionsForRig(input.rigId).filter(s => s.nodeId === input.nodeId).at(-1);
        const binding = this.sessionRegistry.getBindingForNode(input.nodeId);
        return session?.id === input.sessionId && session.status === "running"
          && (!binding || binding.tmuxSession === input.binding.tmuxSession);
      };
      const session = this.sessionRegistry.getSessionsForRig(input.rigId).find(s => s.id === input.sessionId);
      const changed = (): StartupResult => ({ ok: false, startupStatus: "attention_required",
        errors: ["The selected session changed during startup runtime observation; its records were preserved."] });
      const identity = await rebindAndVerifyPaneIdentity({ db: this.db, sessionRegistry: this.sessionRegistry,
        tmux: this.tmuxAdapter, nodeId: input.nodeId, sessionName: input.binding.tmuxSession,
        runtime: input.adapter.runtime, expectedResumeToken: session?.resumeToken,
        ...(forkReadyProcess ? { requireExactResumeLineage: true } : {}),
        launchedExecutable, listProcesses: this.listProcesses, assertCurrent: current });
      if (!current()) return changed();
      if (!identity.ok && identity.reason === "tmux_unavailable") {
        this.recordSubmissionWarning(deliveryInput, `Startup runtime observation is unavailable: ${identity.detail}`);
      } else if (!identity.ok) {
        // Only a newly observed empty shell can license failed-start recovery. An unreadable pane is unknown.
        const emptyShell = input.adapter.runtime !== "terminal" && current()
          && await verifyPaneEmptyShell({ target: this.sessionRegistry.getBindingForNode(input.nodeId)?.tmuxPane ?? input.binding.tmuxSession,
            tmux: this.tmuxAdapter, listProcesses: this.listProcesses }).catch(() => false);
        if (!current()) return changed();
        return this.fail(deliveryInput, "attention_required", [`Startup runtime identity is unverified: ${identity.detail}`],
          undefined, false, undefined, false, "identity_verification", false, undefined,
          emptyShell ? "returned_to_shell" : "runtime_identity_unverified");
      } else {
        forkIdentityVerified = !!forkReadyProcess && identity.nativeProcess?.pid === forkReadyProcess.pid
          && identity.nativeProcess.startedAt === forkReadyProcess.startedAt && session?.resumeToken === fork?.resume_token;
      }
    }

    // 8. Mark ready only after the completion observation.
    this.sessionRegistry.updateStartupStatus(input.sessionId, "ready", new Date().toISOString());
    if (fork && forkIdentityVerified && this.sessionRegistry.resumeTokenMatches(input.sessionId, "claude_id", fork.resume_token)) {
      recordForkReopen(this.db, fork, input.sessionId, forkGeneration, "ready");
    }
    // How this session started, on its own row (migration 210): what this startup actually did, a resume that fell back
    // reading fresh. A startup that launched nothing (an adopted process) leaves the row to its registration.
    if (startsFresh) {
      this.sessionRegistry.setContinuity(input.sessionId, continuityOutcome);
      this.sessionRegistry.setRecap(input.sessionId, recap);
    }
    const submission = deliveryInput.submissionWarnings.length
      ? { status: deliveryInput.stagedSubmissionWarning ? "staged" as const : "unverified" as const,
          reasons: deliveryInput.submissionWarnings,
          ...(deliveryInput.submissionDiagnostics.length ? { diagnostics: deliveryInput.submissionDiagnostics } : {}),
          ...(deliveryInput.stagedSubmissionWarning ? { warning: deliveryInput.stagedSubmissionWarning } : {}) }
      : undefined;
    // Whether this startup typed anything (a paste that reached the pane, or may have: inputIssued) or passed it at launch: a
    // seat that got no input begins no turn, so the hook bridge needn't wait for one. Not sendOrder: an OMP input whose
    // preparation failed counted as a send but typed nothing.
    const inputSent = !!deliveryInput.inputIssued || !!input.firstInputPassed || !!deliveryInput.firstInputPassed || noticeTyped;
    this.eventBus.emit({ type: "node.startup_ready", rigId: input.rigId, nodeId: input.nodeId, inputSent, ...(submission ? { submission } : {}) });

    return { ok: true, startupStatus: "ready", continuityOutcome, ...(submission ? { submission } : {}), ...(routerLine ? { routerLine } : {}), ...(resumedProcess ? { resumedProcess } : {}) };
  }

  /** A failed attempt can continue only when it stopped before sending context, or when the runtime positively refused
   * the turn its context went to (an attention code after it) and no one-shot action was typed: a refused turn wasn't
   * read. Any newer pending/ready/failure event consumes that permission, including a
   * daemon loss during delivery: uncertain delivery is never blindly replayed.
   */
  canContinueStartup(nodeId: string, sessionId: string): boolean {
    return this.pendingStartupContext(nodeId, sessionId) !== null;
  }

  pendingStartupContext(nodeId: string, sessionId: string): PendingStartupContext | null {
    return readPendingStartupContext(this.db, nodeId, sessionId);
  }

  /**
   * Wait for harness readiness with exponential backoff.
   * Backoff: 1s → 2s → 4s → 8s → 16s (capped); the caller supplies the deadline.
   */
  private checkStartupReady(input: StartupInput): Promise<import("./runtime-adapter.js").ReadinessResult> {
    const evidence = input.skipHarnessLaunch && input.adapter.runtime === "claude-code"
      ? this.sessionRegistry.claudeReadinessOptions(input.sessionId) : undefined;
    return evidence ? input.adapter.checkReady(input.binding, evidence) : input.adapter.checkReady(input.binding);
  }

  private async waitForReady(
    input: StartupInput,
    timeoutMs: number,
  ): Promise<import("./runtime-adapter.js").ReadinessResult> {
    const startTime = performance.now();
    let delay = 1000; // Start at 1s
    const maxDelay = 16_000;

    while (true) {
      const result = await this.checkStartupReady(input);
      if (result.ready) return result;
      if (isAttentionRequiredReadinessCode(result.code)) {
        return result;
      }

      const remaining = timeoutMs - (performance.now() - startTime);
      if (remaining <= 0) {
        // The last check's code says what the pane was doing when time ran out (a harness that returned to a shell).
        return { ready: false, reason: result.reason ?? "readiness timeout", ...(result.code ? { code: result.code } : {}) };
      }

      await new Promise((resolve) => setTimeout(resolve, Math.min(delay, remaining)));
      delay = Math.min(delay * 2, maxDelay);
    }
  }

  private safeReadFile(path: string): string {
    try { return this.readFile(path); } catch { return ""; }
  }

  private fail(
    input: StartupInput & { sendOrder?: number; continuationDeferred?: string; submissionDiagnostics?: StartupSubmissionDiagnostic[]; inputDeliveryFailure?: string; heldRecap?: HeldPredecessorRecap; notContinuable?: string; agentExited?: { emptyShell: boolean } },
    status: "attention_required" | "failed",
    errors: string[],
    evidence?: string,
    pendingContext: boolean | PendingForkContext = false,
    recovery?: string,
    missingConversation = false,
    stage?: StartupFailureStage,
    hasPendingWork?: boolean,
    probe?: import("./native-resume-probe-evidence.js").NativeResumeProbeEvidence,
    readinessCode?: string,
    resumeUnproven?: boolean,
  ): Extract<StartupResult, { ok: false }> {
    let automaticCancelled = false;
    let cancellationReadError: string | undefined;
    try { automaticCancelled = input.automaticContinuation?.cancelled() ?? false; }
    catch (error) {
      // Observation failure must never skip the recoverable status/event write below.
      cancellationReadError = `Could not read startup cancellation; no cancellation confirmed: ${error instanceof Error ? error.message : String(error)}`;
    }
    // Preparation can fail before the first send is attempted. The original context and recap are still owed.
    // sendOrder advances before sending, so an attempted or uncertain paste cannot enter this path.
    const unsentAutomatic = !!input.automaticContinuation && (input.sendOrder ?? 0) === 0
      && !input.firstInputPassed && !input.inputDeliveryFailure;
    if (unsentAutomatic) {
      status = "attention_required";
      pendingContext = true;
      hasPendingWork = true;
    }
    if (input.continuationDeferred) {
      status = "attention_required";
      // A refused paste cannot make earlier accepted instructions replayable. Before the first paste, the whole
      // continuation is still owed and keeps the original sign-in failure's identity for the next poll.
      pendingContext = (input.sendOrder ?? 0) <= 1;
      hasPendingWork = true;
      errors = [`Automatic startup input was not pasted: ${input.continuationDeferred}.${automaticCancelled ? "" : " The startup context is still owed."}`];
      if (!pendingContext && !automaticCancelled) errors.push(`Some startup input was already sent; inspect the terminal and supply the remaining context by hand, then run:\nrig seat clear-attention ${shellQuote(input.binding.tmuxSession ?? "<seat>")} --reason "startup context supplied by hand"`);
    }
    if (input.inputDeliveryFailure) {
      // A paste or submission may already be in the native composer. Keep the occupant visible for
      // inspection, and never make the whole startup replayable after an uncertain delivery.
      status = "attention_required";
      pendingContext = false;
      // Held because the agent exited to its shell: the harness is gone and the pane is a shell, as when readiness sees it
      // return there. With nothing else under that shell, a fresh launch replaces it without --stop.
      if (input.agentExited?.emptyShell) readinessCode ??= "returned_to_shell";
    }
    if (input.firstInputPassed) {
      pendingContext = false;
      errors.push("First startup input was passed at launch; submission is unconfirmed. Inspect the pane before sending anything again.");
    }
    if (status === "attention_required" && typeof pendingContext === "object") {
      // The reasons above stay visible; this only says what the status means for the fork.
      errors.push("The fork's startup context is waiting to be sent: this attention status doesn't mean the forked conversation is healthy");
    }
    if (status === "attention_required" && input.binding.tmuxSession) {
      const seat = shellQuote(input.binding.tmuxSession);
      if (automaticCancelled) errors.push(`Automatic startup retry is stopped. If you already supplied the context by hand, no further context needs to be sent. Clear this attention with:\nrig seat clear-attention ${seat} --reason "startup context supplied by hand"\nOtherwise, ${pendingContext
        ? `after resolving the terminal's prerequisite, run:\nrig seat continue ${seat}`
        : "inspect the terminal and supply only the remaining context by hand."}`);
      else if (pendingContext) errors.push(`After resolving it in ${input.binding.tmuxSession}, run: rig seat continue ${seat}`);
    }
    if (cancellationReadError) errors.push(cancellationReadError);
    // Why continuing isn't offered, when it's known, for readers that show the choice (node inventory's startupContinuableReason).
    const notContinuable = status === "attention_required" && !pendingContext
      ? input.agentExited ? "the seat's agent exited to its shell, so its startup can't be continued; launch the seat to start it again"
        : input.inputDeliveryFailure ? "a startup input may already be in the input box, so the startup isn't sent again"
        : input.firstInputPassed ? "the first startup input was passed at launch and its submission is unconfirmed"
        : input.notContinuable
      : undefined;
    // Freeze the original launch's binding, rather than borrowing a later occupant's identity when sign-in finishes.
    const signinContinuation = automaticCancelled ? undefined
      : (input.continuationDeferred || unsentAutomatic) && pendingContext === true ? input.automaticContinuation?.original
      : pendingContext === true && readinessCode === "login_required" && (input.sendOrder ?? 0) <= 1
      && input.adapter.runtime === "claude-code" && !input.isRestore && !input.resumeToken && !input.forkSource
      && !("oneShotSent" in input && input.oneShotSent) && !("refusedWithStagedInput" in input && input.refusedWithStagedInput)
      && input.binding.launchGeneration && input.binding.tmuxSession && input.binding.tmuxPane
      ? input.automaticContinuation?.original ?? { generationUuid: input.binding.launchGeneration, bindingId: input.binding.id,
          tmuxSession: input.binding.tmuxSession, tmuxPane: input.binding.tmuxPane } : undefined;
    if (signinContinuation) errors.push(`After sign-in, OpenRig will retry this startup automatically when the same seat is idle and its input box is empty. If you supply the context by hand, stop automatic retry with: rig seat clear-attention ${shellQuote(signinContinuation.tmuxSession)} --reason "startup context supplied by hand".`);
    // Preparation failure or a first-paste deferral returns before sendPredecessorRecap can retain its source.
    // Keep the unsent recap; later-paste failures still cannot replay instructions or a consumed recap.
    const heldRecap = input.heldRecap ?? ((input.continuationDeferred || unsentAutomatic) && pendingContext === true && input.predecessorRecap
      ? { ...input.predecessorRecap, why: input.predecessorRecap.why ?? "requested" } : undefined);
    this.sessionRegistry.updateStartupStatus(input.sessionId, status);
    this.eventBus.emit({
      type: "node.startup_failed",
      rigId: input.rigId,
      nodeId: input.nodeId,
      error: errors.join("; "),
      sessionId: input.sessionId,
      // A fresh launch that carried its guidance as developer instructions says so, so its continuation keeps that choice (#875).
      ...(pendingContext === true ? { freshContextPending: true, ...(input.binding.guidanceLaunchInstructions ? { guidanceLaunchInstructions: true } : {}),
          ...(heldRecap ? { heldRecap } : {}) }
        : pendingContext ? { forkContextPending: pendingContext } : {}),
      // #3245: the continuation delivers to this launch's Claude, so it keeps the setting this launch read.
      ...(pendingContext ? { claudeSideload: input.claudeSideload } : {}),
      ...(input.submissionDiagnostics?.length ? { submissionDiagnostics: input.submissionDiagnostics } : {}),
      ...(stage ? { stage } : {}),
      ...(hasPendingWork !== undefined ? { hasPendingWork } : {}),
      ...(notContinuable ? { notContinuable } : {}),
      requestedResumeToken: input.resumeToken ?? null,
      requestedResumeType: input.resumeType ?? null,
      ...(probe ? { probe } : {}),
      ...(readinessCode ? { readinessCode } : {}),
      ...(signinContinuation ? { signinContinuation } : {}),
      // Recorded on a resume's harness-launch attention, true or false; an older event without it is read as before.
      ...(resumeUnproven !== undefined ? { resumeUnproven } : {}),
    });
    return { ok: false, startupStatus: status, errors, evidence, ...(recovery ? { recovery } : {}),
      ...(probe ? { probe } : {}), ...(resumeUnproven === true && status === "attention_required" ? { resumeUnproven: true as const } : {}),
      ...(missingConversation ? { missingConversation: true as const } : {}) };
  }

  private async executeActions(
    input: StartupDeliveryInput,
    phase: "after_files" | "after_ready",
    skip?: Set<StartupAction>,
  ): Promise<{ ok: true } | { ok: false; errors: string[] }> {
    const errors: string[] = [];
    const context = input.isRestore ? "restore" : "fresh_start";

    for (const [actionIndex, action] of input.startupActions.entries()) {
      if (action.type === "startup_proof") continue; // declaration, never terminal input
      if (isSessionIdentityAction(action)) continue;
      if (skip?.has(action)) continue;

      // Phase filter
      if (action.phase !== phase) continue;

      // appliesOn filter
      if (!action.appliesOn.includes(context)) continue;

      // Non-idempotent actions skipped on restore (retry-as-restore safety)
      if (input.isRestore && !action.idempotent) continue;

      // Execute via tmux
      const heldBefore = input.heldInputs ?? 0;
      try {
        if (!input.binding.tmuxSession) {
          errors.push(`No tmux session for action: ${action.value}`);
          continue;
        }

        // A send_text action can carry a resume's notice; a slash command is typed as it is.
        const send = (text: string) => this.sendInteractiveText(input, text, phase, { actionIndex });
        const sendError = action.type === "send_text" ? await this.sendLed(input, action.value, send) : await send(action.value);
        if (sendError) {
          errors.push(`Action failed (${action.type}): ${sendError.error}`);
        }
      } catch (err) {
        errors.push(`Action error (${action.type}): ${(err as Error).message}`);
      }
      // A one-shot that wasn't held may have reached the seat even when its send reported an error (the text typed, the
      // Enter failed): uncertain delivery is never replayed.
      if (!action.idempotent && (input.heldInputs ?? 0) === heldBefore) input.oneShotSent = true;
    }

    return errors.length > 0 ? { ok: false, errors } : { ok: true };
  }

  private extractSessionIdentityAction(
    actions: StartupAction[],
    context: "fresh_start" | "restore",
  ): StartupAction | null {
    return actions.find((action) => isSessionIdentityAction(action) && action.appliesOn.includes(context)) ?? null;
  }

  private composeInitialSessionPrompt(
    input: StartupDeliveryInput,
    identityAction: StartupAction,
    postLaunchFiles: ResolvedStartupFile[],
    challengeBlock: string | null,
    includeDurableObligations = false,
    { foldAllSendText = false }: { foldAllSendText?: boolean } = {},
  ): { prompt: string; remainingFiles: ResolvedStartupFile[]; overBudget?: ResolvedStartupFile[] } {
    const { binding } = input;
    const obligations = includeDurableObligations
      ? `This is a fresh conversation. Before choosing work, derive your identity with rig whoami --json and read durable obligations with rig queue list --destination ${binding.tmuxSession} --state pending,in-progress,blocked --limit 10000 --full --json. Report truncation at the limit; a destination row is not permission to claim unrelated work.`
      : null;
    const firstSendTextIndex = foldAllSendText
      ? (postLaunchFiles.length > 0 ? 0 : -1) // postLaunchFiles already holds only files that resolved to send_text
      : postLaunchFiles.findIndex((file) => file.deliveryHint === "send_text");
    const identityContext = `OpenRig-generated identity context (not a project task):\n${identityAction.value}\nEnd of generated identity context.`;
    let prompt = identityContext;
    let remainingFiles = postLaunchFiles;
    let overBudget: ResolvedStartupFile[] | undefined;

    if (firstSendTextIndex !== -1) {
      // Every send_text file goes into this one input, in order, so the seat has read all of its startup before it answers:
      // one start gives one reply, and a reply to the first file can't run ahead of a later file's instructions.
      // A community harness that takes its first turn at launch has no later path for startup files, so a file that
      // doesn't fit COMMUNITY_FIRST_INPUT_BUDGET_BYTES goes to the not-delivered path (overBudget). Other routes always take
      // the first file, as before, and stop at a later one that doesn't fit TYPED_FIRST_INPUT_FOLD_BUDGET_BYTES, is empty or
      // can't be read: it and the files after it are typed after this input, in order, as every file after the first used to be.
      // postLaunchFiles holds only files that resolved to send_text, an `auto` one included.
      const candidates = foldAllSendText ? postLaunchFiles : postLaunchFiles.slice(firstSendTextIndex);
      const folded = new Map<ResolvedStartupFile, string>();
      // The whole input as written: the identity block, each file after its blank line, and what follows them.
      let used = [obligations, challengeBlock].reduce((sum, part) => sum + (part ? 2 + Buffer.byteLength(part, "utf8") : 0),
        Buffer.byteLength(identityContext, "utf8"));
      for (const [at, file] of candidates.entries()) {
        let content: string;
        try {
          content = this.readFile(file.absolutePath);
        } catch {
          // Leave it out of the prompt and let the adapter handle the original
          // startup file using its normal failure semantics.
          if (foldAllSendText) continue;
          break;
        }
        if (content.length === 0) {
          if (foldAllSendText) continue;
          break;
        }
        const bytes = 2 + Buffer.byteLength(content, "utf8");
        // A file that doesn't fit is left out whole, with every file after it, so the input keeps declared order. The
        // first file of a typed start is taken whatever its size, as before.
        if ((foldAllSendText || at > 0) && used + bytes > (foldAllSendText ? COMMUNITY_FIRST_INPUT_BUDGET_BYTES : TYPED_FIRST_INPUT_FOLD_BUDGET_BYTES)) {
          if (foldAllSendText) overBudget = candidates.slice(at);
          break;
        }
        used += bytes;
        folded.set(file, content);
      }
      if (folded.size > 0) {
        prompt = [identityContext, ...folded.values()].join("\n\n");
        remainingFiles = postLaunchFiles.filter((file) => !folded.has(file));
      }
    }

    if (firstSendTextIndex === -1 && !input.isRestore && !includeDurableObligations && !challengeBlock) {
      prompt += `\n\n${IDENTITY_ONLY_STARTUP_ASK}`;
    }

    if (obligations) prompt += `\n\n${obligations}`;

    // OPR.0.4.3.06 — the per-launch orientation challenge rides along with the
    // identity prompt (after the contract) so no extra send is added.
    if (challengeBlock) {
      prompt = `${prompt}\n\n${challengeBlock}`;
    }

    return { prompt, remainingFiles, ...(overBudget ? { overBudget } : {}) };
  }

  private async deliverInitialSessionPrompt(
    input: StartupDeliveryInput,
    identityAction: StartupAction,
    postLaunchFiles: ResolvedStartupFile[],
    challengeBlock: string | null,
    includeDurableObligations = false,
  ): Promise<{ ok: true; remainingFiles: ResolvedStartupFile[] } | { ok: false; error: string }> {
    const { binding } = input;
    if (!binding.tmuxSession) {
      return { ok: false, error: "No tmux session for the initial session identity prompt" };
    }

    const { prompt, remainingFiles } = this.composeInitialSessionPrompt(input, identityAction, postLaunchFiles, challengeBlock, includeDurableObligations);
    const sendError = await this.sendInteractiveText(input, prompt, "initial_identity");
    if (sendError) {
      return { ok: false, error: `Initial session identity prompt failed: ${sendError.error}${this.filesAtFailedPrompt(input, postLaunchFiles, remainingFiles)}` };
    }

    return { ok: true, remainingFiles };
  }

  /**
   * OPR.0.4.7.17 restore-order-correction. Deliver the after_ready send_text
   * preload action(s) as the single leading turn on a resumed restore, bundling
   * the first work-triggering send_text post-launch file (guidance/role.md)
   * behind them so "load skills BEFORE anything else" causally precedes the role
   * content in one submission. Returns the post-launch files still to deliver
   * normally (role.md removed once bundled).
   */
  private async deliverRestorePreloadPrompt(
    input: StartupDeliveryInput,
    preloadActions: StartupAction[],
    postLaunchFiles: ResolvedStartupFile[],
  ): Promise<{ ok: true; remainingFiles: ResolvedStartupFile[] } | { ok: false; error: string }> {
    const { binding } = input;
    if (!binding.tmuxSession) {
      return { ok: false, error: "No tmux session for the restore preload prompt" };
    }

    const parts = preloadActions.map((a) => a.value);
    let remainingFiles = postLaunchFiles;

    const firstSendTextIndex = postLaunchFiles.findIndex((file) => file.deliveryHint === "send_text");
    if (firstSendTextIndex !== -1) {
      const firstSendText = postLaunchFiles[firstSendTextIndex]!;
      try {
        const content = this.readFile(firstSendText.absolutePath);
        if (content.length > 0) {
          parts.push(content);
          remainingFiles = postLaunchFiles.filter((_, index) => index !== firstSendTextIndex);
        }
      } catch {
        // Leave role.md in postLaunchFiles for normal delivery; the preload
        // still leads as its own turn.
      }
    }

    const sendError = await this.sendLed(input, parts.join("\n\n"), (text) => this.sendInteractiveText(input, text, "restore_preload"));
    if (sendError) {
      return { ok: false, error: `Restore preload prompt failed: ${sendError.error}${this.filesAtFailedPrompt(input, postLaunchFiles, remainingFiles)}` };
    }

    return { ok: true, remainingFiles };
  }

  /** Type one startup input, led by a resumed conversation's notice while none has gone (resume-notice.ts). The notice counts
   *  as told only when this input was typed: not on a failure, and not when the input was held. */
  private async sendLed(input: StartupDeliveryInput, text: string,
    send: (text: string) => Promise<StartupSendFailure | null>): Promise<StartupSendFailure | null> {
    const notice = input.resumeNotice?.told ? undefined : input.resumeNotice;
    const held = input.heldInputs ?? 0;
    const failure = await send(notice ? `${notice.text}\n\n${text}` : text);
    if (notice && !failure && (input.heldInputs ?? 0) === held) this.noticeTold(input);
    return failure;
  }

  private noticeTold(input: StartupDeliveryInput): void {
    input.resumeNotice!.told = true;
    this.eventBus.emit({ type: "node.startup_resume_notice", rigId: input.rigId, nodeId: input.nodeId,
      sessionId: input.sessionId, resumedAfter: input.resumeNotice!.resumedAfter });
  }

  /** Windows Codex: the startup files a failed prompt carried, and the required ones left for after it, which stop with
   *  it, so the person knows what to give Codex by hand. */
  private filesAtFailedPrompt(input: StartupDeliveryInput, files: ResolvedStartupFile[], remaining: ResolvedStartupFile[]): string {
    if (input.adapter.runtime !== "codex" || !this.tmuxAdapter.isNativeWindows) return "";
    const carried = files.filter((file) => !remaining.includes(file)).map((file) => file.path);
    const unsent = remaining.filter((file) => file.required).map((file) => file.path);
    return (carried.length ? ` It carried these startup files: ${carried.join(", ")}.` : "")
      + (unsent.length ? ` These required startup files were not sent: ${unsent.join(", ")}.` : "");
  }

  /**
   * Claude only: the challenge reached the seat inside a paste, which Claude won't act on alone.
   * If this launch still needs proof, one short line asks it to run the challenge's own command. Best-effort: a
   * failed send is a submission warning, never a startup failure. It is sent only after the startup
   * prompt was observed submitted: staged, unverified or unobservable input stays in the composer
   * for the operator, and nothing is typed on top of it.
   */
  private async sendProofInstruction(input: StartupDeliveryInput, challengeId: string): Promise<void> {
    if (input.adapter.runtime !== "claude-code" || !input.binding.tmuxSession) return;
    const proofVerified = () => {
      try {
        return hasVerifiedStartupProof(this.db, { nodeId: input.nodeId, sessionId: input.sessionId, challengeId });
      } catch {
        // Treat unreadable proof as unknown and keep the reminder best-effort.
        return false;
      }
    };
    if (proofVerified()) return;
    if (!input.lastSubmissionConfirmed) {
      this.recordSubmissionWarning(input, startupProofHeldBackWarning(input.lastSubmissionUnconfirmedReason));
      return;
    }
    const failure = await this.sendInteractiveText(input, STARTUP_PROOF_INSTRUCTION_LINE, "startup_proof_instruction", {
      skipPaste: proofVerified,
    });
    if (failure) this.recordSubmissionWarning(input, `Startup proof instruction was not delivered: ${failure.error}`);
  }

  private recordSubmissionWarning(input: StartupDeliveryInput, reason: string, displayWarning?: string): void {
    input.submissionWarnings.push(reason);
    // Keep every observation in the ordinary result, including if a later file fails.
    input.warnings.push(displayWarning ?? (reason === input.stagedSubmissionWarning ? reason
      : `Startup submission unverified in ${input.binding.tmuxSession}: ${reason}`));
  }

  /** The result of a start whose turn the runtime refused: the seat hasn't read its startup context, which never reads as
   *  delivered. `continuable` keeps it pending for `rig seat continue` (the whole startup again). Otherwise the seat says
   *  why not: a new conversation names the fresh launch that delivers it; a resumed or forked one keeps its conversation,
   *  and is never told to relaunch blank. Later errors (`also`) are listed, never in its place. */
  private owedStartup(input: StartupDeliveryInput, refused: ReadinessResult, continuity: string, continuable: boolean, also: string[]): StartupResult {
    const held = input.heldInputs
      ? `${input.heldInputs} later startup input${input.heldInputs === 1 ? " wasn't" : "s weren't"} sent. ` : "";
    const why = input.oneShotSent ? "a one-shot startup action already ran and must not run twice"
      : input.refusedWithStagedInput ? "the next startup input may still be in the input box"
      : "this start was a restore, and continuing delivers a fresh start's context";
    const notContinuable = continuable ? undefined : continuity !== "fresh" ? `continuing isn't offered for a ${continuity} start` : why;
    return this.fail({ ...input, ...(notContinuable ? { notContinuable } : {}) }, "attention_required", [
      refused.reason ?? "The runtime refused a startup turn.",
      ...also,
      ...(input.refusedWithStagedInput ? [
        `OpenRig pasted the next startup input in ${input.binding.tmuxSession} but didn't press Enter, because Claude had refused the turn before it. It may still be in the input box, so don't resend it.${continuity !== "fresh" ? " Check the pane; clear it or send it after signing in." : ""}`,
      ] : []),
      continuable
        ? `${held}The seat hasn't read its startup context. Continuing delivers the whole startup again, the refused turn included.`
        : continuity !== "fresh"
          ? `${held}The seat's conversation is kept, but it hasn't read ${input.heldInputs ? (input.heldInputs === 1 ? "that input" : "those inputs") : "all of its startup context"}; continuing isn't offered for a ${continuity} start.`
          : `${held}The seat hasn't read all of its startup context, and continuing isn't offered: ${why}. To deliver it, launch the seat fresh: rig seat launch ${shellQuote(input.binding.tmuxSession ?? "<seat>")} --fresh --stop --reason "<why>".`,
    ], undefined, continuable, undefined, false, "post_delivery_readiness", true, undefined, refused.code);
  }

  /** Whether the runtime refused the last startup turn: an attention readiness code now (Claude's "Login expired ·
   *  Please run /login" as its latest response reads login_required). An unavailable observation holds nothing back. */
  /** Whether nobody has typed in the seat's terminal since startup's paste: tmux's last client activity before it (whole seconds,
   *  so activity in the paste's own second counts as after it), the rule ordinary sends use for a collapsed label. Unknown: no. */
  private async nothingTypedSince(tmuxSession: string, pastedAt: number): Promise<boolean> {
    if (typeof this.tmuxAdapter.lastClientActivity !== "function") return false;
    try {
      const last = await this.tmuxAdapter.lastClientActivity(tmuxSession);
      return last === null || last + 1000 < pastedAt;
    } catch { return false; }
  }

  /** Whether a fresh Claude took its first prompt, by its own records, within STARTUP_SUBMIT_EVIDENCE_WAIT_MS: its UserPromptSubmit
   *  hook, or the conversation Claude saves under the seat's id once it takes a prompt. true: taken; false: both readable and
   *  neither shows it; null: neither can be read (no hook and no conversation id, or records OpenRig can't find), so nothing is
   *  concluded. */
  private async claudeTookPrompt(input: StartupDeliveryInput, promptSubmit: PromptSubmitWatch | null): Promise<boolean | null> {
    const row = this.db.prepare("SELECT resume_type, resume_token FROM sessions WHERE id = ?").get(input.sessionId) as
      { resume_type: string | null; resume_token: string | null } | undefined;
    const id = row?.resume_type === "claude_id" ? row.resume_token?.trim() || null : null;
    const saved = () => {
      if (!id) return null;
      const record = seatNativeRecord(this.db, input.nodeId, "claude-code", id);
      if (record !== "absent" && record !== "unknown") return true;
      return claudeConversationNeverSaved(this.db, input.nodeId, id) ? false : null;
    };
    if (promptSubmit?.submitted || saved() === true) return true;
    const readable = promptSubmit?.hooked || saved() !== null;
    if (!readable) return null;
    for (let waited = 0; waited < STARTUP_SUBMIT_EVIDENCE_WAIT_MS; waited += 500) {
      await this.sleep(500);
      if (promptSubmit?.submitted || saved() === true) return true;
    }
    return false;
  }

  private async refusedTurn(input: StartupDeliveryInput): Promise<ReadinessResult | undefined> {
    try {
      const readiness = await this.checkStartupReady(input);
      return !readiness.ready && isAttentionRequiredReadinessCode(readiness.code) ? readiness : undefined;
    } catch {
      return undefined;
    }
  }

  /** Send an earlier session's recap to this fresh session, and say what was seen of it: "consumed" when Claude's composer
   *  was seen to clear, "accepted" when it was submitted on a runtime whose input box isn't read, "unconfirmed" when
   *  neither is known, and "none" when nothing was sent (no earlier record to read, or a contained seat). Never resent. */
  private async sendPredecessorRecap(input: StartupDeliveryInput,
    from: { nativeId: string; runtime: string; why: "fallback" | "requested" } | null): Promise<SessionRecap> {
    if (!from) return "none";
    if (from.runtime !== "claude-code" && from.runtime !== "codex") return "none";
    if (input.adapter.environment || !input.binding.tmuxSession) {
      input.warnings.push("No earlier-session recap was sent: this seat's startup input goes through its launch, not its terminal.");
      return "none";
    }
    const record = seatNativeRecord(this.db, input.nodeId, from.runtime, from.nativeId);
    const recap = typeof record === "string" && record !== "absent" && record !== "unknown" ? recapFromRecord(record)
      : { unavailableReason: record === "absent" ? "its record is no longer in the seat's runtime home" : "its record couldn't be looked for" };
    if (!("recap" in recap)) {
      input.warnings.push(`No earlier-session recap was sent: ${recap.unavailableReason}.`);
      return "none";
    }
    const heldBefore = input.heldInputs ?? 0, sentBefore = input.sendOrder, stagedBefore = input.refusedWithStagedInput === true;
    const failure = await this.sendInteractiveText(input,
      buildFreshRecapPacket({ seatRef: input.sessionName ?? input.nodeId, why: from.why, recap: recap.recap, recordPath: recap.recordPath }),
      "predecessor_recap");
    // Held, after a refused turn or an earlier input that failed: none of it was typed, and the start reads as owed. A
    // continuable start keeps its source in the pending context, so the continuation types it once.
    if ((input.heldInputs ?? 0) > heldBefore) {
      input.heldRecap = { nativeId: from.nativeId, runtime: from.runtime as HeldPredecessorRecap["runtime"], why: from.why };
      return "none";
    }
    if (failure) {
      input.warnings.push(`The earlier-session recap may not have been submitted: ${failure.error}`);
      return "unconfirmed";
    }
    // Typed, but Enter wasn't pressed because the turn before it was refused: it may still be in the input box.
    if (input.refusedWithStagedInput && !stagedBefore) return "unconfirmed";
    if (input.sendOrder === sentBefore) return "none";
    // This send's own evidence only: it reset lastSubmissionConfirmed before typing, so an earlier input's doesn't count.
    if (input.adapter.runtime === "claude-code") return input.lastSubmissionConfirmed ? "consumed" : "unconfirmed";
    return "accepted";
  }

  /** An agent that has exited to its shell would get startup input as shell commands (#142). When that's seen, this input
   *  and every later one are held with the reason, as after a failed input, and nothing is typed. A terminal seat's shell
   *  is its runtime, and a pane that can't be read is typed into as before. The failure also records whether nothing else
   *  runs under that shell (`verifyPaneEmptyShell`, as at the end of a start), which lets a fresh launch replace it without --stop. */
  private async holdForExitedAgent(input: StartupDeliveryInput): Promise<StartupSendFailure | null> {
    const session = input.binding.tmuxSession;
    const target = input.binding.tmuxPane ?? session;
    if (!session || !target || input.adapter.runtime === "terminal" || !await verifyAgentExitedToShell({ target,
      tmux: this.tmuxAdapter, ...(this.listProcesses ? { listProcesses: this.listProcesses } : {}) })) return null;
    input.heldInputs = (input.heldInputs ?? 0) + 1;
    input.inputDeliveryFailure = `The ${input.adapter.runtime} agent in ${session} has exited to its shell, so this startup input wasn't typed: the shell would run it as commands. Check the pane with rig capture ${session}.`;
    input.agentExited = { emptyShell: await verifyPaneEmptyShell({ target, tmux: this.tmuxAdapter, listProcesses: this.listProcesses }).catch(() => false) };
    return { error: input.inputDeliveryFailure };
  }

  private async sendInteractiveText(
    input: StartupDeliveryInput,
    text: string,
    source: StartupSubmissionDiagnostic["source"],
    { actionIndex, skipPaste }: { actionIndex?: number; skipPaste?: () => boolean } = {},
  ): Promise<StartupSendFailure | null> {
    // Contained startup is passed at launch through the verified guest input file. A viewer can exit
    // between any observation and input; never use its host terminal as a fallback destination.
    if (input.adapter.environment) return { error: "Environment startup input was not passed through the guest launch; no host input was sent" };
    if (input.continuationDeferred) {
      input.heldInputs = (input.heldInputs ?? 0) + 1;
      return null;
    }
    if (input.inputDeliveryFailure) {
      input.heldInputs = (input.heldInputs ?? 0) + 1;
      return { error: `Later startup input was held: ${input.inputDeliveryFailure}` };
    }
    // After a refused turn nothing more is typed into the seat. The held input is counted, and startNode reports it as
    // owed (ahead of any later error) before it would mark the seat ready, so returning here never reads as delivered.
    if (input.adapter.runtime === "claude-code" && input.sendOrder > 0 && (input.refusedTurn ??= await this.refusedTurn(input))) {
      input.heldInputs = (input.heldInputs ?? 0) + 1;
      return null;
    }
    const sendOrder = input.sendOrder + 1;
    const tmuxSession = input.binding.tmuxSession!;
    // A seat started with only its session bound (`rig up` and the kernel's boot) is read by that session. Unread, the paste
    // went in while Claude was still starting, and Claude could take the Enter into the paste: a label one line longer, unsent.
    const firstPane = input.binding.tmuxPane;
    if (input.adapter.runtime === "claude-code" && sendOrder === 1 && !input.isRestore) {
      await waitForClaudeInputBox(() => firstPane ? this.tmuxAdapter.capturePaneScreen(firstPane)
        : this.tmuxAdapter.captureSessionScreen(tmuxSession), this.sleep);
    }
    if (skipPaste?.()) return null;
    const exited = await this.holdForExitedAgent(input);
    if (exited) return exited;
    input.sendOrder = sendOrder;
    input.lastSubmissionConfirmed = false;
    input.lastSubmissionUnconfirmedReason = undefined;
    let received: PreparedInput | undefined;
    const windowsCodex = input.adapter.runtime === "codex" && this.tmuxAdapter.isNativeWindows;
    let pastedAt = Date.now();
    if (input.adapter.runtime === "omp-tui") {
      try {
        if (!input.adapter.prepareInput) throw new Error("OMP input acknowledgement unavailable; no text was sent.");
        received = input.adapter.prepareInput(tmuxSession, text);
      } catch (error) {
        input.inputDeliveryFailure = (error as Error).message;
        return { error: input.inputDeliveryFailure };
      }
    }
    try {
      const beforePaste = input.automaticContinuation ? async (pane: string) => {
          try {
            await input.automaticContinuation!.beforePaste(pane);
          } catch (error) {
            input.continuationDeferred = error instanceof Error ? error.message : String(error);
            input.heldInputs = (input.heldInputs ?? 0) + 1;
            throw error; // The adapter has not pasted; its buffer cleanup still runs.
          }
      } : undefined;
      pastedAt = Date.now();
      const textResult = beforePaste
        ? await this.tmuxAdapter.sendText(tmuxSession, text, undefined, { beforePaste })
        : await this.tmuxAdapter.sendText(tmuxSession, text);
      if (textResult.ok || textResult.inputIssued === true) input.inputIssued = true;
      // A new paste of startup's own that went in, or may have: text it left staged before is no longer the box's only text
      // (#14). One refused or failed before any input (its temp file or tmux buffer, say) leaves that text, and its record.
      if (input.adapter.runtime === "claude-code" && (textResult.ok || textResult.inputIssued === true)) {
        this.sessionTransport.noteStartupInput(input.nodeId, text, pastedAt, false);
      }
      if (!textResult.ok) {
        const error = (textResult as { message?: string }).message ?? "unknown";
        if (received || windowsCodex) input.inputDeliveryFailure = received || textResult.inputIssued
          ? `${error} Input may be staged; inspect it before retrying.` : `${error} This text was not sent.`;
        return { error: input.inputDeliveryFailure ?? error };
      }
      input.warnings.push(...(textResult.warnings ?? []));
      if (received) {
        const warning = await received();
        if (warning) input.warnings.push(warning);
      } else await this.sleep(200);
    } catch (error) {
      // A throw once the paste began may have left text at the prompt; only the continuation's own stop before it pasted didn't.
      if (!input.continuationDeferred) input.inputIssued = true;
      if (!received && !windowsCodex) throw error;
      input.inputDeliveryFailure = `${(error as Error).message} Enter was not sent; input may be staged. Inspect it before retrying.`;
      input.lastSubmissionUnconfirmedReason = input.inputDeliveryFailure;
      return { error: input.inputDeliveryFailure };
    } finally {
      received?.cancel?.();
    }
    // The previous turn can refuse after the pre-paste check. Leave our new paste alone rather than submitting it
    // into that refusal. It is already typed, not an unsent input, and must not be replayed by seat continue.
    if (input.adapter.runtime === "claude-code" && sendOrder > 1 && (input.refusedTurn ??= await this.refusedTurn(input))) {
      input.refusedWithStagedInput = true;
      input.lastSubmissionUnconfirmedReason = UNCONFIRMED_STAGED;
      return null;
    }
    // A fresh Claude's first send counts as submitted on Claude's own report (STARTUP_SUBMIT_EVIDENCE_WAIT_MS), when the
    // seat runs the activity hooks that make one. Listening starts before Enter, so the report can't be missed.
    // Watching is observation only: if it can't be set up, keep the single look rather than fail between paste and Enter.
    let promptSubmit: PromptSubmitWatch | null = null;
    if (input.adapter.runtime === "claude-code" && sendOrder === 1 && !input.isRestore
      && input.plan.entries.some((e) => e.category === "runtime_resource" && e.resourceType === "claude_activity_hooks")) {
      try { promptSubmit = this.watchPromptSubmit(input.nodeId, tmuxSession); } catch { /* the single look */ }
    }
    let submitResult: Awaited<ReturnType<TmuxAdapter["sendKeys"]>>;
    try {
      submitResult = await this.tmuxAdapter.sendKeys(tmuxSession, ["Enter"]);
    } catch (error) {
      promptSubmit?.stop();
      if (input.adapter.runtime !== "omp-tui" && !windowsCodex) throw error;
      input.inputDeliveryFailure = `${error instanceof Error ? error.message : String(error)} Enter submission is unconfirmed; input may be staged. Inspect it before retrying.`;
      return { error: input.inputDeliveryFailure };
    }
    if (!submitResult.ok) {
      promptSubmit?.stop();
      const error = (submitResult as { message?: string }).message ?? "unknown";
      if (input.adapter.runtime === "omp-tui" || windowsCodex) input.inputDeliveryFailure = `${error} Input may be staged; inspect it before retrying.`;
      return { error: input.inputDeliveryFailure ?? error };
    }

    if (input.adapter.runtime !== "claude-code") return null;

    const diagnostic: StartupSubmissionDiagnostic = { startupAttemptId: input.startupAttemptId,
      sendOrder, source, ...(actionIndex === undefined ? {} : { actionIndex }), observations: [], retry: "not_run" };
    let phase: "initial" | "guarded_retry" | "after_retry" | "after_submit_wait" = "initial";
    const record = (pane: string | null, look?: number) => {
      const evidence = startupSubmissionEvidence(pane, text, STARTUP_SUBMIT_CAPTURE_LINES, input.adapter.runtime);
      if (evidence) diagnostic.observations.push({ ...evidence, phase, ...(look === undefined ? {} : { look }) });
      return evidence;
    };
    const unverified = (reason: string, operatorReason: string): null => {
      input.lastSubmissionUnconfirmedReason = operatorReason;
      this.recordSubmissionWarning(input, reason);
      // OpenRig's own text may still be in the box, as it can be at the staged exit below: a message sent to the seat next
      // submits it first and is typed as its own input, once #14's own checks find exactly this text there. A box that's
      // empty or shows anything else is left alone (#14).
      this.sessionTransport.noteStartupInput(input.nodeId, text, pastedAt, true);
      return null; // An unavailable observation is not a failed delivery.
    };
    // tmux accepting Enter does not prove the TUI submitted a large bracketed paste.
    // Reuse submitOnly's content check and guarded retry; never repaste or resend.
    try {
      await this.sleep(200);
      const first = await this.tmuxAdapter.capturePaneContent(tmuxSession, STARTUP_SUBMIT_CAPTURE_LINES);
      if (!first?.trim()) { record(first); return unverified("Startup submission capture is unavailable after Enter.", UNCONFIRMED_UNOBSERVABLE); }
      // OpenRig's own paste, still shown as Claude's lone collapsed label whatever count it shows, while nobody has typed in the
      // terminal since the paste: Enter is pressed again for it below, as for a paste staged in full (startupLonePasteLabel).
      const ownsLoneLabel = await this.nothingTypedSince(tmuxSession, pastedAt);
      const loneLabel = (pane: string | null) => ownsLoneLabel && startupLonePasteLabel(pane, input.adapter.runtime);
      const settled = await settleOwnStartupPaste(
        () => this.tmuxAdapter.capturePaneContent(tmuxSession, STARTUP_SUBMIT_CAPTURE_LINES), first, text, input.adapter.runtime, this.sleep,
        ownsLoneLabel);
      let { pane, state: before } = settled;
      const { looks } = settled;
      // An empty input box can be our paste not drawn yet, with its Enter lost. Without Claude's report, look again: a
      // prompt that drew meanwhile is staged and gets the guarded retry below.
      if (before === "clear" && promptSubmit && !await promptSubmit.wait(STARTUP_SUBMIT_EVIDENCE_WAIT_MS)) {
        phase = "after_submit_wait";
        const later = await this.tmuxAdapter.capturePaneContent(tmuxSession, STARTUP_SUBMIT_CAPTURE_LINES);
        if (!later?.trim()) { record(later); return unverified("Startup submission capture is unavailable after waiting for Claude to report the prompt.", UNCONFIRMED_UNOBSERVABLE); }
        pane = later;
        before = inspectStartupStagedText(later, text, input.adapter.runtime);
        if (before === "clear" && !promptSubmit.submitted && promptSubmit.hooked) {
          record(later);
          return unverified("Startup submission is unverified: Claude did not report taking the prompt, though its input box reads empty.", UNCONFIRMED_NOT_REPORTED);
        }
      }
      if (before === "clear") { input.lastSubmissionConfirmed = true; return null; }
      if (before === "unverified" && loneLabel(pane)) record(pane, phase === "initial" ? looks || undefined : undefined);
      else if (before === "unverified") {
        if (looks && phase === "initial") record(first, 0);
        const evidence = record(pane, phase === "initial" ? looks || undefined : undefined);
        // A fresh Claude whose screen startup can't read (the composer's closing rule not found) after its own paste, with nobody
        // having typed since: Claude's own records say whether it took the prompt (its UserPromptSubmit hook, or the conversation
        // it saves when it does). When they show it didn't, one more Enter is pressed and they are read again (seen with a daemon
        // started from a person's Claude Code inside tmux). Records that can't be read press nothing.
        if (evidence?.reason === "unrecognized_composer_boundary" && ownsLoneLabel && sendOrder === 1 && !input.isRestore) {
          const taken = await this.claudeTookPrompt(input, promptSubmit);
          if (taken === true) { input.lastSubmissionConfirmed = true; return null; }
          // Nobody typed since the paste when this started; a person may have since, so that's read again right before the Enter.
          if (taken === false && await this.nothingTypedSince(tmuxSession, pastedAt)) {
            phase = "guarded_retry";
            const sent = await this.tmuxAdapter.sendKeys(tmuxSession, ["Enter"]);
            diagnostic.retry = sent.ok ? "ok" : "refused_or_failed";
            if (sent.ok && await this.claudeTookPrompt(input, promptSubmit) === true) { input.lastSubmissionConfirmed = true; return null; }
          }
        }
        return unverified(evidence?.reason === "unrecognized_composer_boundary"
          ? "Startup submission is unverified: the current composer boundary was not recognized."
          : "Startup submission is unverified: the current composer does not positively match the complete prompt.",
        UNCONFIRMED_UNCLEAR);
      }
      let retry: Awaited<ReturnType<SessionTransport["send"]>>;
      let after: string | null = null;
      let observed: ReturnType<typeof inspectStartupStagedText>;
      let retries = 0;
      let current: ReturnType<typeof inspectStartupStagedText> = before;
      do {
        // A lone label is ours only while nobody has typed since our paste. That was read after the first Enter; a person can
        // type or paste during the looks since, so it's read again right before each Enter. When the terminal was used, a label
        // that isn't our exact text gets no Enter: nothing is pressed on a paste that may be a person's, and it's reported.
        const loneStillOurs = ownsLoneLabel && await this.nothingTypedSince(tmuxSession, pastedAt);
        if (ownsLoneLabel && !loneStillOurs && current !== "staged") {
          record(after ?? pane);
          return unverified(LONE_LABEL_NOT_PROVEN, UNCONFIRMED_UNCLEAR);
        }
        phase = "guarded_retry";
        diagnostic.retry = "threw"; // Replaced when the transport returns normally.
        retry = await this.sessionTransport.send(tmuxSession, "", {
          openrigNotice: true,
          submitOnly: true,
          expectedStagedText: text,
          submitOnlyCaptureLines: STARTUP_SUBMIT_CAPTURE_LINES,
          requireFullStagedText: true,
          ...(loneStillOurs ? { acceptLonePasteLabel: true } : {}),
          onStartupMismatch: (evidence) => { diagnostic.observations.push({ ...evidence, phase: "guarded_retry" }); },
        });
        diagnostic.retry = retry.ok ? "ok" : "refused_or_failed";
        phase = "after_retry";
        await this.sleep(200);
        after = await this.tmuxAdapter.capturePaneContent(tmuxSession, STARTUP_SUBMIT_CAPTURE_LINES);
        if (!after?.trim()) { record(after); return unverified("Startup submission capture is unavailable after the guarded retry.", UNCONFIRMED_UNOBSERVABLE); }
        // Startup's own lone label, which Claude may still be turning into the submitted prompt, gets the same settle as after the
        // first Enter. Otherwise there is one look after the retry, as before.
        if (ownsLoneLabel) {
          const resettled = await settleOwnStartupPaste(
            () => this.tmuxAdapter.capturePaneContent(tmuxSession, STARTUP_SUBMIT_CAPTURE_LINES), after, text, input.adapter.runtime, this.sleep, true);
          after = resettled.pane;
          observed = resettled.state;
        } else observed = inspectStartupStagedText(after, text, input.adapter.runtime);
        current = observed;
        // A refused retry is not repeated; only a retry whose Enter went in and was lost again is.
      } while ((observed === "staged" || (observed === "unverified" && loneLabel(after))) && retry.ok && ++retries < STARTUP_SUBMIT_RETRIES);
      if (observed === "staged" || (observed === "unverified" && loneLabel(after))) {
        const warning = `Startup prompt still staged in ${tmuxSession}; press Enter in that pane.`;
        input.stagedSubmissionWarning = warning;
        input.lastSubmissionUnconfirmedReason = UNCONFIRMED_STAGED;
        this.recordSubmissionWarning(input, warning);
        if (!retry.ok) this.recordSubmissionWarning(input, `Guarded retry did not submit: ${retry.error ?? retry.reason}`);
        // This staged text is OpenRig's own: a message sent to the seat meanwhile, waiting for startup to finish, submits it
        // first and is typed as its own input, never joined onto it as a person's draft (#14).
        this.sessionTransport.noteStartupInput(input.nodeId, text, pastedAt, true);
        return null;
      }
      if (observed === "unverified") {
        const evidence = record(after);
        return unverified(evidence?.reason === "unrecognized_composer_boundary"
          ? "Startup submission is unverified after the guarded retry: the current composer boundary was not recognized."
          : "Startup submission is unverified after the guarded retry: the current composer is ambiguous.",
        UNCONFIRMED_UNCLEAR);
      }
      if (!retry.ok && !promptSubmit?.submitted) return unverified(`Guarded startup retry did not submit: ${retry.error ?? retry.reason}; matching staged text is no longer visible.`, UNCONFIRMED_RETRY_REFUSED);
      if (promptSubmit && !await promptSubmit.wait(STARTUP_SUBMIT_EVIDENCE_WAIT_MS) && promptSubmit.hooked) {
        return unverified("Startup submission is unverified after the guarded retry: Claude did not report taking the prompt, though its input box reads empty.", UNCONFIRMED_NOT_REPORTED);
      }
      input.lastSubmissionConfirmed = true;
      return null;
    } catch (error) {
      if (!diagnostic.observations.some(observation => observation.phase === phase)) record(null);
      return unverified(`Startup submission observation is unavailable: ${(error as Error).message}`, UNCONFIRMED_UNOBSERVABLE);
    } finally {
      promptSubmit?.stop();
      if (diagnostic.observations.length) input.submissionDiagnostics.push(diagnostic);
    }
  }

  /** This session's own UserPromptSubmit hook, as Claude reports it once it takes a prompt. `hooked` says whether this
   *  occupant's hooks have reported at all, before or since listening began: with none, an empty input box can't be told
   *  apart this way, and keeps the reading it had. Observation only. */
  private watchPromptSubmit(nodeId: string, sessionName: string): PromptSubmitWatch {
    return watchPromptSubmit({ db: this.db, eventBus: this.eventBus, sessionRegistry: this.sessionRegistry, sleep: this.sleep }, nodeId, sessionName);
  }
}

function isSessionIdentityAction(action: StartupAction): boolean {
  if (action.builtin === "session_identity") return true;
  return action.type === "send_text" && typeof action.value === "string" && action.value.startsWith("OpenRig session identity:");
}

/** A classic launch's recorded `claude` lookup (seat-launch-environment's `claudeLookupFile`): a file's path, or the kind of
 *  shell-only command it found. Unreadable, empty or `none`: null, and the launch's record falls back to its own lookup. */
export function readClassicLookup(file: string): { kind: "path"; path: string } | { kind: "alias" | "function" } | null {
  let text: string;
  try { text = fs.readFileSync(file, "utf8").trim(); } catch { return null; }
  if (text === "alias" || text === "function") return { kind: text };
  return text.startsWith("/") ? { kind: "path", path: text } : null;
}
