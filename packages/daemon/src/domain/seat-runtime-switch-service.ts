import { pendingSeatRenameError, SeatRenamePendingError } from "./seat-rename-paths.js";
import { ActivityGrantStore } from "./activity-grants.js";
import { openStagedAsk, withdrawStagedSuccessorAsks } from "./runner-permissions.js";
import { isHumanSeatSessionRef } from "./session-name.js";
import { getOpenRigHome } from "../openrig-compat.js";
import { piAccountStateRoot, piAccountSwitchStateRoot } from "./pi-account-state.js";
import { piSeatPaths } from "../adapters/pi-runner-protocol.js";
import { readSeatEffort } from "./seat-effort.js";
import { claudeSeatTokenRefProblem, claudeSeatTokenFileProblem, type ClaudeSeatTokenRef } from "./claude-seat-token.js";
import { isolatedClaudeAccountProblem } from "./claude-credential-precedence.js";
import os from "node:os";
import nodePath from "node:path";
import fs from "node:fs";
import { RUNTIME_HOME_VAR, seatRuntimeHome } from "./seat-runtime-home.js";
import { ulid } from "ulid";
import type Database from "better-sqlite3";
import type { RigRepository } from "./rig-repository.js";
import type { SessionRegistry } from "./session-registry.js";
import { seatRecordedCommunityHarness } from "./session-registry.js";
import { communityHarnessOf, isCommunityHarnessRuntime } from "./built-in-runtimes.js";
import { loadCommunityHarnessPreset } from "./community-harness-presets.js";
import type { RuntimeHint } from "./discovery-types.js";
import { communityHarnessAdapter } from "../adapters/community-harness-runtime-adapter.js";
import type { EventBus } from "./event-bus.js";
import type { DiscoveryRepository } from "./discovery-repository.js";
import type { QueueRepository } from "./queue-repository.js";
import type { TmuxAdapter } from "../adapters/tmux.js";
import { PsmuxAdapter } from "../adapters/psmux.js";
import { parkingName } from "../adapters/psmux-switch.js";
import { SeatIdentityStore } from "./seat-identity-store.js";
import type { RuntimeAdapter, PreparedInput } from "./runtime-adapter.js";
import type { OccupantInvalidator } from "./occupant-invalidator.js";
import type { TmuxOptionDefaultsApplier } from "./tmux-option-defaults.js";
import type { Node, PersistedEvent } from "./types.js";
import { SeatStatusService } from "./seat-status-service.js";
import { SeatLifecycleService } from "./seat-lifecycle-service.js";
import { SuccessorSessionLauncher } from "./successor-session-launcher.js";
import { buildRestorePacket, type PredecessorRecapResolver } from "./seat-handover-service.js";
import { claudeContextGuidanceFile, keptGuidanceSeatLine } from "./restore-guidance.js";
import { isNewTeamAutoDefault, NativePermissionStore, type ProvenancedPermissionSelection, type StoredNativePermissionSelection } from "./native-permission-store.js";
import { readSeatClaudeMcp, type ClaudeMcp } from "./claude-mcp.js";
import { isLaunchWrapperRuntime, readSeatLaunchWrapper } from "./launch-wrapper.js";
import { clearCodexMemberPermissions } from "./codex-member-permissions.js";
import { validateNativePermissionSelection } from "./native-permission-selection.js";
import { AppliedLaunchObservationStore } from "./applied-launch-observation-store.js";
import { validateResumeToken } from "./resume-token-validation.js";
import { launchAttemptAt, readLaunchResult, usableCommunityNativeRef } from "./community-harness-launch-result.js";
import { SnapshotCapture } from "./snapshot-capture.js";
import { SnapshotRepository } from "./snapshot-repository.js";
import { CheckpointStore } from "./checkpoint-store.js";
import { DeliveryGuardError } from "./seat-delivery-guard.js";
import { heldMessagesNotice } from "./outbox-handler.js";
import { claudeSideloadEnabled, claudeSideloadOffNotes, seatCodexCorePluginDir, seatCorePluginDir, seatCorePluginSelection, seatPluginEnv } from "./claude-core-plugin-env.js";
import { retireSeatCoreSkillCopies } from "./seat-skill-storage.js";
import { savedProjectionEntry } from "./projection-planner.js";
import { planRuntimeSwitchMaterials, type RuntimeSwitchMaterials, type RuntimeSwitchMaterialsInput, type SwitchRuntime } from "./runtime-switch-materials.js";
import { listNativeProcessCensus, retiringRuntimeChain, verifyClaudePaneRuntime, verifyCodexPaneProcess, type NativeProcessRow } from "./native-process-lineage.js";
import { readProcessChildrenNow } from "./process-table.js";
import { descendants, isCodexNodeScript, isStagedLaunchScript } from "./seat-restart-in-place.js";
import { terminatePaneInPlace } from "./pane-cutover.js";
import { verifyAgentExitedToShell, type NativeProcessLister } from "./native-process-lineage.js";
import { inspectStartupStagedText, settleOwnStartupPaste, startupLonePasteLabel, startupOwnCollapsedPaste, STARTUP_SUBMIT_CAPTURE_LINES, STARTUP_SUBMIT_EVIDENCE_WAIT_MS, STARTUP_SUBMIT_RETRIES, waitForClaudeInputBox } from "./startup-submission-evidence.js";
import { findNativeRecord } from "./native-session-history.js";
import { SEAT_FOLDER_ENV_NAMES, recordSeatFolderEnvInSession, seatFolderEnvWarning, seatFolderEnvWarningIn } from "./seat-launch-environment.js";
import { classifyPaneActivity, screenWithoutPromptSuggestion } from "./session-transport.js";

/** A Claude successor's own switch steps, as allow rules for its launch: its identity read, this switch's confirmation as
 *  the handover words it, and the queue reads it makes when it takes over. They're OpenRig's steps, not the person's work,
 *  so a seat in Manual (or any mode that asks) doesn't stop at them; the seat's own permission choice covers everything
 *  else. Each is read-only apart from the confirmation, which names this switch and is refused once it has finished.
 *  The confirmation's rule is left out for a seat reference a rule can't spell literally; that step then asks. */
export function runtimeSwitchOwnStepRules(seatRef: string, switchId: string): string[] {
  return ["Bash(rig whoami:*)", ...(/^[A-Za-z0-9_.:@-]+$/.test(seatRef) && /^[A-Za-z0-9]+$/.test(switchId)
    ? [`Bash(rig seat set-runtime ${seatRef} --confirm ${switchId}:*)`] : []),
  "Bash(rig queue whoami:*)", "Bash(rig queue list:*)", "Bash(rig queue show:*)"];
}

/**
 * Slice 16: switch one live seat between Codex and Claude Code, successor first (the
 * successor-first decision; built from #1214 by Aschenbath, whose design is the starting point).
 *
 * The seat keeps its address, edges, queue rows and claims. Its successor starts on the target runtime in a staging
 * session beside the current occupant, reads a handover, and confirms it through OpenRig with its own reserved
 * generation. That confirmation is the evidence it can carry on. Only then are the panes exchanged and the seat's
 * configuration committed (one transaction, which also moves the claims); then the predecessor is retired. Before the
 * commit the predecessor holds the seat; after it the successor does; a durable record (`seat_runtime_switches`) lets
 * recovery finish either side without guessing.
 */

export const RUNTIME_SWITCH_CONFIRM_TIMEOUT_MS_DEFAULT = 180_000;
/** How long, from its start, a switch waits on its staged successor's permission question: the set-runtime route's own
 *  ceiling for a confirmation window. The seat's messages and queue wakes are held while a switch runs, so a question nobody
 *  answers mustn't hold them for its whole answer window. */
export const RUNTIME_SWITCH_PERSON_WAIT_MAX_MS = 3_600_000;

export interface SeatRuntimeSwitchDeps {
  /** The machine's hold (host-hold.ts, through NodeLauncher.hostHoldRefusal): a switch, which stages a second agent beside
   *  the running one, is refused before anything changes. Absent: nothing holds. */
  hostHoldRefusal?: (rigName: string) => { ok: false; code: "host_hold"; message: string; retryable: true } | null;
  db: Database.Database;
  rigRepo: RigRepository;
  sessionRegistry: SessionRegistry;
  discoveryRepo: DiscoveryRepository;
  eventBus: EventBus;
  tmuxAdapter: TmuxAdapter;
  readProcessCensus?: typeof listNativeProcessCensus;
  readProcessChildren?: typeof readProcessChildrenNow;
  queueRepo?: Pick<QueueRepository, "transferClaimsByGeneration" | "update">;
  runtimeAdapters?: Record<string, RuntimeAdapter>;
  sessionEnv?: Record<string, string | undefined>;
  runtimeSessionEnv?: Record<string, Record<string, string | undefined>>;
  tmuxOptionDefaults?: TmuxOptionDefaultsApplier;
  occupantInvalidator?: OccupantInvalidator;
  activityOracle?: { declareOccupantSwap(nodeId: string, generation: string): void };
  predecessorRecapResolver?: PredecessorRecapResolver;
  authoredRecapResolver?: (seatRef: string) => { address: string; chainLength: number } | { absentReason: string };
  materialResolution?: RuntimeSwitchMaterialsInput["resolution"];
  pluginsDir?: string;
  openrigHome?: string;
  readinessTimeoutMs?: number;
  confirmPollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  /** The process table the agent-exited check reads; the live one when absent. */
  listProcesses?: NativeProcessLister;
}

export interface SetRuntimeInput {
  seatRef: string;
  runtime: string;
  reason: string;
  requestedBy?: string | null;
  dryRun?: boolean;
  model?: string;
  effort?: string;
  codexConfigProfile?: string;
  /** Isolated target native account directory; never credential values. */
  accountHome?: string;
  /** Return to configured member/rig/daemon/native selection, not a historical credential. */
  clearAccountHome?: boolean;
  accountToken?: ClaudeSeatTokenRef;
  /** Target native permission selection; absent or "inherit" means member and rig policy. */
  permissionMode?: string;
  /** How long the successor has to confirm the handover. */
  confirmTimeoutMs?: number;
  /** Called once, when the staged successor's own permission ask is waiting on a person. The switch keeps waiting while that
   *  ask is open, up to an hour from the switch's start, so a caller can answer now instead of blocking that long. Not called
   *  for an ask first seen at or after that hour: the switch stops then, and the caller gets its result. */
  onWaitingForPerson?: (waiting: RuntimeSwitchWaiting) => void;
}

/** A switch waiting on a person: its staged successor asked a permission question, sent where the seat's own questions go. */
export interface RuntimeSwitchWaiting {
  switchId: string;
  seat: string;
  askId: string;
  askedOf: string;
  answerBy: string | null;
  stagingSession: string;
  warnings?: string[];
}

export interface RuntimeSwitchRefusal {
  ok: false;
  code: string;
  message: string;
  guidance?: string;
  /** The machine's hold: nothing changed, and the same switch can be retried once it lifts. */
  retryable?: true;
  switchId?: string;
  /** Launch and preparation notices still apply if the successor never becomes ready. */
  warnings?: string[];
  /** For a failed switch: whether it committed (it didn't, for every refusal this service returns). */
  committed?: boolean;
  /** The uncommitted successor/pane exchange still needs recovery; do not retry the switch. */
  recoveryPending?: boolean;
  /** #3253: the staged successor had gone on without the seat's requested process limit before the switch failed. */
  processLimits?: import("../adapters/tmux.js").SeatProcessLimitsNotice;
}

export interface RuntimeSwitchPlan {
  seat: { ref: string; nodeId: string; rigId: string; session: string };
  from: string;
  to: string;
  accountHome?: string | null;
  accountToken?: ClaudeSeatTokenRef;
  settings: RuntimeSwitchMaterials["settings"];
  /** `kept`: an account move within one runtime keeps the seat's own permission choice. */
  permission: { mode: string; source: "explicit" | "kept" | "member_or_rig_policy"; automaticDefault?: boolean };
  dropped: RuntimeSwitchMaterials["dropped"];
  costs: string[];
  notRun: string[];
  warnings: string[];
}

type RuntimeSwitchPermissionCheck =
  | { mode: string; status: "offered" }
  | { mode: string; status: "unverified" | "not_offered"; fallback: string }
  | { mode: string; status: "not_offered"; blocker: { code: "claude_permission_mode_not_offered"; message: string } }
  | { mode?: string; status: "unverified"; blocker: { code: "claude_permission_mode_unverified"; message: string } };

export type SetRuntimeResult =
  | RuntimeSwitchRefusal
  | ({ ok: true; dryRun: true; changed: true; permissionCheck?: RuntimeSwitchPermissionCheck;
      /** Null when the old occupant or its process table could not be verified. */
      retiringChildProcesses: Array<{ pid: number; name: string }> | null } & RuntimeSwitchPlan)
  /** The seat already runs that runtime and no settings were given: nothing to do. */
  | ({ ok: true; dryRun: boolean; changed: false } & Pick<RuntimeSwitchPlan, "seat" | "from" | "to">)
  | ({ ok: true; dryRun: false; changed: true; switchId: string; generation: string; previousGeneration: string;
      claimsMoved: number; openRows: number; confirmation: { note: string; at: string }; recoveryPending: boolean;
      /** #3253: the switch went ahead without the seat's requested process limit (the request stays stored). */
      processLimits?: import("../adapters/tmux.js").SeatProcessLimitsNotice } & RuntimeSwitchPlan);

interface SwitchRow {
  id: string; node_id: string; canonical_session: string; staging_session: string;
  predecessor_pane: string; successor_pane: string | null; predecessor_generation: string; successor_generation: string;
  from_runtime: string; to_runtime: string; phase: string; reason: string; requested_by: string | null; plan_json: string;
  confirmation_note: string | null; confirmed_at: string | null; successor_resume_type: string | null; successor_resume_token: string | null;
  committed_at: string | null; outcome: string | null; attention: string | null; deadline_at: string; created_at: string;
}

/** #3870: a committed switch's interim outcome once the seat's session holds the successor's seat-folder values. */
const SEAT_FOLDER_ENV_COPIED = "committed: the seat's tmux session holds the successor's seat-folder values";

/** What to do about a seat with no pane to switch. */
const NO_PANE = "it has no bound tmux pane";

/** The community harness a seat was launched for: the newest session selection that records one (#4047: a newer row
 *  without it doesn't hide it). Null when it has none, or when the schema predates that column.
 *
 *  Ordered by creation, not `updated_at`: a session row has no `updated_at` column (migration 002 creates it with
 *  `created_at` only), so ordering by it threw and the catch below turned every community seat into "no selection". */
function seatCommunityHarnessSelect(db: Database.Database, nodeId: string): string | null {
  try { return seatRecordedCommunityHarness(db, nodeId); } catch { return null; }
}
const NO_PANE_GUIDANCE = "If the seat is stopped, start it first, then switch it. If it has never started, there's nothing to switch: "
  + "declare the other runtime for this member in its rig spec and bring the team up again from that spec. That makes a new "
  + "generation of the seat, and it doesn't carry this seat's edges, settings or queued work the way a switch does.";

const COSTS = [
  "A new conversation: native history isn't converted; only the handover carries over.",
  "Same address, different terminal: the seat's session and address stay, its pane and scrollback change.",
  "The team file isn't rewritten: the database and rig export show the new runtime, the imported YAML keeps the old one, so a later converge reports a deferred change_runtime.",
  "When the runtime changes, source settings are cleared, not mapped: model, effort, Codex profile and an explicit native permission choice; a model or effort the seat's agent spec declares for the source runtime doesn't apply either. An account move within one runtime keeps the seat's model, effort, advisor, Codex profile and permission choice unless one is given.",
  "A second process runs on the target's account until cutover.",
  "OpenRig adds allow rules for a Claude successor's own switch steps (its identity read, the confirmation, its queue reads when it takes over), so in any permission mode they don't normally prompt. Two exceptions: the seat's own Claude deny and ask rules still come first (a matching deny rule blocks a step; a matching ask rule prompts, or under Claude's dontAsk mode denies it), and the confirmation gets no rule when the seat's name can't be written literally in one, so it follows the seat's permission mode: it can ask, or under dontAsk be denied. The read-only ones stay allowed in that Claude conversation until a fresh launch; its mode covers everything else.",
  "Messages sent to the seat while it switches are held, not typed; rig send says the seat is switching and until when, and they need sending again afterwards.",
  "A failed switch can leave the target runtime's prepared files (its seat storage and projections).",
  "Single-pane seats support Codex, Claude Code, Pi, OMP RPC (omp) and the native OMP UI (omp-tui).",
];

const PI_ACCOUNT_COSTS = [
  "A new conversation: only the handover carries over; the previous conversation stays with the predecessor.",
  "Same address, different terminal: the seat's session and address stay, its pane and scrollback change.",
  "The runtime stays Pi. The seat keeps its model and saved effort choice unless explicitly changed; its launch wrapper is retained.",
  "A second process runs on the selected account until cutover.",
  "Messages sent to the seat while it switches are held, not typed; they need sending again afterwards.",
  "A failed switch can leave the successor's prepared state directory under account-switches.",
  "Pi account-home changes; single-pane seats only.",
];

/** How often the confirmation wait looks at the successor's input box for a handover drawn late: every this many polls. */
const HANDOVER_RECHECK_POLLS = 5;

export class SeatRuntimeSwitchService {
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: SeatRuntimeSwitchDeps) {
    for (const owner of [deps.rigRepo, deps.sessionRegistry, deps.discoveryRepo, deps.eventBus]) {
      if (owner.db !== deps.db) throw new Error("Runtime switch dependencies must share one database.");
    }
    this.now = deps.now ?? (() => new Date());
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** The open (or attention-holding) switch for a seat, as `rig seat status` shows it. */
  openSwitch(nodeId: string): SwitchRow | null {
    try {
      return (this.deps.db.prepare(`SELECT * FROM seat_runtime_switches WHERE node_id = ?
        AND (phase IN ('preparing', 'confirmed', 'committed') OR attention IS NOT NULL) ORDER BY created_at DESC LIMIT 1`)
        .get(nodeId) as SwitchRow | undefined) ?? null;
    } catch { return null; }
  }

  /** Validate and plan a successor-first runtime/account move, executing it under the seat's lifecycle guard unless dry-run. */
  async setRuntime(input: SetRuntimeInput): Promise<SetRuntimeResult> {
    const refuse = (code: string, message: string, guidance?: string): RuntimeSwitchRefusal => ({ ok: false, code, message, ...(guidance ? { guidance } : {}) });
    // A built-in runtime, or a community harness whose installed preset defines it. Anything else is a typo, not a target.
    if (input.runtime !== "codex" && input.runtime !== "claude-code" && input.runtime !== "pi" && input.runtime !== "omp" && input.runtime !== "omp-tui" && !isCommunityHarnessRuntime(input.runtime)) {
      return refuse("invalid_runtime_settings", "Choose --runtime codex, --runtime claude-code, --runtime pi, --runtime omp, --runtime omp-tui, or the name of an installed community harness (rig community-harness list).");
    }
    const target: SwitchRuntime = input.runtime;
    if ((target === "omp" || target === "omp-tui") && (input.accountHome !== undefined || input.accountToken !== undefined || input.clearAccountHome)) {
      return refuse("invalid_runtime_settings", "OMP uses its isolated seat home and provider credentials; account-home switching is not supported.");
    }
    if (input.clearAccountHome !== undefined && typeof input.clearAccountHome !== "boolean") return refuse("invalid_runtime_settings", "clearAccountHome must be true or false.");
    if (input.clearAccountHome && (input.accountHome !== undefined || input.accountToken !== undefined)) return refuse("invalid_runtime_settings", "Choose either an account home/token or clearAccountHome, not both.");
    if (input.accountHome !== undefined) {
      if (typeof input.accountHome !== "string" || !nodePath.isAbsolute(input.accountHome) || /[\0\r\n]/.test(input.accountHome)) {
        return refuse("invalid_runtime_settings", "accountHome must be an absolute directory path on one line.");
      }
      try {
        if (!fs.statSync(input.accountHome).isDirectory()) throw new Error();
        fs.accessSync(input.accountHome, fs.constants.R_OK | fs.constants.X_OK);
      } catch { return refuse("invalid_runtime_settings", "The target account home must be an existing readable directory; nothing changed."); }
    }
    if (input.accountToken !== undefined) {
      if (!input.accountHome || target !== "claude-code" || !input.accountToken ||
          typeof input.accountToken.label !== "string" || typeof input.accountToken.tokenFile !== "string" ||
          claudeSeatTokenRefProblem(input.accountToken) || claudeSeatTokenFileProblem(input.accountToken)) {
        return refuse("invalid_runtime_settings", "A selected token needs a Claude account home, a label and a readable non-empty token file; nothing changed.");
      }
    }
    const reason = input.reason?.trim();
    if (!reason) return refuse("invalid_runtime_settings", "Give a --reason for the switch; it is recorded with it.");
    const explicit: { model?: string; effort?: string; codexConfigProfile?: string; permissionMode?: string } = {};
    for (const key of ["model", "effort", "codexConfigProfile", "permissionMode"] as const) {
      const value = input[key];
      if (value === undefined) continue;
      if (!value.trim() || /[\r\n\0]/.test(value)) return refuse("invalid_runtime_settings", `${key} must be a non-empty single-line value.`);
      explicit[key] = value.trim();
    }
    if (target !== "codex" && explicit.codexConfigProfile) {
      return refuse("invalid_runtime_settings", "--codex-config-profile applies only when switching to Codex.");
    }

    const { db, rigRepo, sessionRegistry, tmuxAdapter: tmux } = this.deps;
    const status = new SeatStatusService({ rigRepo }).getStatus(input.seatRef);
    if (!status.ok) return status;
    const node = rigRepo.getRig(status.status.rig_id)?.nodes.find((candidate) => candidate.logicalId === status.status.logical_id);
    if (!node) return refuse("seat_not_found", `No seat ${input.seatRef}.`);
    const guard = tmux.deliveryGuard;
    if (!input.dryRun && guard && !guard.ownsLifecycle(node.id)) {
      try { return await guard.lifecycle([node.id], () => this.setRuntime(input)); }
      catch (error) {
        if (error instanceof DeliveryGuardError) return refuse(error.code, `${error.message} The seat wasn't changed.`);
        throw error;
      }
    }
    // The seat's address (pod-member@rig): every direction below names it, and seat status resolves it to this node. No other
    // seat can hold it as a tmux name (registration refuses that), unlike the dotted logical-id spelling.
    const seatRef = `${node.logicalId.replace(/\./g, "-")}@${status.status.rig_name}`;
    const pending = pendingSeatRenameError(db, node.id);
    if (pending) return refuse(pending.code, pending.message);
    const open = this.openSwitch(node.id);
    if (open) {
      return { ...refuse("runtime_switch_pending",
        `${seatRef} already has a runtime switch ${open.committed_at ? "that committed and still needs finishing"
          : open.phase === "abandoned" ? "whose staged successor hasn't been retired" : "in progress"} (${open.from_runtime} → ${open.to_runtime}, switch ${open.id}).`,
        `Inspect it with rig seat status ${seatRef}; finish an interrupted one with rig seat set-runtime ${seatRef} --recover.`), switchId: open.id };
    }
    // A seat on a community harness can move too: its adapter is resolved from the preset it was launched for.
    const sourceRuntime: string = node.runtime ?? "";
    const sourceIsCommunity = !!sourceRuntime && isCommunityHarnessRuntime(sourceRuntime)
      && communityHarnessOf(seatCommunityHarnessSelect(db, node.id), sourceRuntime) !== null;
    if (!sourceIsCommunity && sourceRuntime !== "codex" && sourceRuntime !== "claude-code" && sourceRuntime !== "pi" && sourceRuntime !== "omp" && sourceRuntime !== "omp-tui") {
      return refuse("runtime_switch_unsupported", `${seatRef} runs ${node.runtime ?? "an unknown runtime"}; only Codex, Claude Code, Pi, OMP and community-harness seats can change runtime.`);
    }
    if (node.runtime === "pi" && target === "claude-code") {
      try {
        if (readSeatLaunchWrapper(db, node.id)?.length) {
          return refuse("runtime_switch_failed", `${seatRef} has a launch_wrapper configured; switching a wrapped Pi seat to Claude Code is unsupported. Clear the wrapper and re-apply the rig spec first.`);
        }
      } catch (error) {
        return refuse("runtime_switch_failed", (error as Error).message);
      }
    }
    if (target === "pi" && input.accountHome !== undefined) {
      try {
        const auth = nodePath.join(input.accountHome, "auth.json");
        if (!fs.statSync(auth).isFile()) throw new Error();
        fs.accessSync(auth, fs.constants.R_OK);
      } catch { return refuse("invalid_runtime_settings", `Pi account file ${JSON.stringify(nodePath.join(input.accountHome, "auth.json"))} must be readable; sign in to that home first, then retry. Nothing changed.`); }
    }
    const binding = sessionRegistry.getBindingForNode(node.id);
    const sessionName = binding?.tmuxSession ?? null;
    const base = { seat: { ref: seatRef, nodeId: node.id, rigId: node.rigId, session: sessionName ?? "" }, from: sourceRuntime, to: target, ...(input.clearAccountHome ? { accountHome: null } : {}) };
    if (node.runtime === target && input.accountHome === undefined && !(input.clearAccountHome && node.accountHome)) {
      if (explicit.model || explicit.effort || explicit.codexConfigProfile || explicit.permissionMode) {
        return refuse("runtime_unchanged", `${seatRef} already runs ${target}.`,
          "Change settings within one runtime with rig seat set-model, rig seat set-effort or rig seat set-permissions.");
      }
      return { ok: true, dryRun: !!input.dryRun, changed: false, ...base };
    }
    if (input.accountHome !== undefined && target === "claude-code" && node.cwd) {
      const problem = isolatedClaudeAccountProblem(input.accountHome, node.cwd, !!input.accountToken, input.accountToken?.kind === "api-key");
      if (problem) return refuse("invalid_runtime_settings", problem);
    }
    // An account move within one runtime keeps the seat's own model and effort unless one is given (planRuntimeSwitchMaterials).
    const predecessorGeneration = sessionRegistry.currentOccupantTenure(node.id)?.generationUuid;
    const running = sessionRegistry.getSessionsForRig(node.rigId).filter((session) => session.nodeId === node.id && session.status === "running");
    const unsupported = !sessionName || !binding?.tmuxPane ? NO_PANE
      : binding.attachmentType && binding.attachmentType !== "tmux" ? `it's attached through ${binding.attachmentType}, not tmux`
      : !predecessorGeneration ? "its current occupant generation isn't recorded"
      : running.length !== 1 || running[0]!.sessionName !== sessionName ? "it doesn't have exactly one running session at its address"
      : !node.cwd || !nodePath.isAbsolute(node.cwd) ? "its working directory isn't an absolute path"
      : null;
    if (unsupported) return refuse("runtime_switch_unsupported", `${seatRef} can't switch runtime: ${unsupported}.`,
      unsupported === NO_PANE ? NO_PANE_GUIDANCE : undefined);
    try {
      const [panes, windows] = await Promise.all([tmux.listPanes(sessionName!), tmux.listWindows(sessionName!)]);
      if (windows.length !== 1 || panes.length !== 1 || panes[0]!.id !== binding!.tmuxPane) {
        return refuse("runtime_switch_unsupported", `${seatRef} can't switch runtime: only a single-window, single-pane seat can, and its session has ${windows.length} window(s) and ${panes.length} pane(s).`);
      }
    } catch (error) {
      return refuse("runtime_switch_unsupported", `${seatRef} can't switch runtime: its session couldn't be read (${(error as Error).message}).`);
    }
    // A built-in target has its adapter in the map. A community target's comes from its installed preset, resolved the same
    // way a relaunch resolves a seat's own harness, so a staged successor can actually start on it.
    if (!this.deps.runtimeAdapters?.[target] && !communityHarnessAdapter(this.deps.runtimeAdapters, target)) {
      // A harness name is the common typo (`--runtime cluade`), and naming the list is what tells them it's a harness.
      const harness = isCommunityHarnessRuntime(target);
      return refuse("runtime_target_unavailable", harness
        ? `no installed community harness is named ${target}, so no successor can start here. List the ones this daemon has with "rig community-harness list".`
        : `${target} isn't available on this daemon, so no successor can start here.`);
    }

    // Settings: the target's explicit permission choice (an explicit "inherit" names member and rig policy), else, when no mode is
    // given on an account move within one runtime (another account home, or back to the configured one), the seat's own choice,
    // kept, else member and rig policy. A change of runtime never carries the source's selection: its mode means nothing on
    // another runtime.
    const permissions = new NativePermissionStore(db);
    let selection: ProvenancedPermissionSelection | null = null;
    let sourceSelection: StoredNativePermissionSelection | null = null;
    let kept = false;
    try {
      sourceSelection = permissions.read(node.id);
      const mode = explicit.permissionMode;
      if (mode === undefined && node.runtime === target && sourceSelection?.runtime === target) {
        selection = sourceSelection;
        kept = true;
      } else if (mode !== undefined && mode !== "inherit") {
        selection = target === "claude-code" && mode !== "floor" && mode !== "full_bypass"
          ? (/^[A-Za-z][A-Za-z0-9_]*$/.test(mode) ? { runtime: "claude-code", mode } : (() => { throw new Error(`"${mode}" isn't a permission mode.`); })())
          : validateNativePermissionSelection(target, mode);
      }
    } catch (error) { return refuse("invalid_runtime_settings", (error as Error).message); }

    let materials: RuntimeSwitchMaterials;
    try {
      const saved = new SeatLifecycleService({ db, rigRepo, sessionRegistry, eventBus: this.deps.eventBus, tmuxAdapter: tmux }).readStartupContext(node.id, node.cwd!);
      if (!saved.ok && node.agentRef) return refuse("runtime_target_unavailable", saved.refusal.message);
      materials = planRuntimeSwitchMaterials({ db, node, rigName: status.status.rig_name, canonicalSession: sessionName!, runtime: target,
        claudeSideload: claudeSideloadEnabled(), explicit, saved: saved.ok ? saved.context : null, claudeManagedBlockFile: rigRepo.getRigClaudeManagedBlockFile(node.rigId) ?? undefined,
        rigRoot: rigRepo.getRigInstallRoot(node.rigId) ?? rigRepo.getRigStartupLayers(node.rigId)?.root, resolution: this.deps.materialResolution, openrigHome: this.deps.openrigHome });
    } catch (error) { return refuse("runtime_target_unavailable", (error as Error).message); }

    // An explicit Codex target mode replaces the seat's envelope, which the commit clears. Inherit, or a kept mode, leaves it.
    const envelope = target === "codex" && selection && !kept
      ?(db.prepare("SELECT codex_permissions_json FROM nodes WHERE id = ?").get(node.id) as { codex_permissions_json: string | null } | undefined)?.codex_permissions_json
      : null;
    const dropped = [...materials.dropped, ...(sourceSelection && !kept ? [{ setting: "native permission choice", value: `${sourceSelection.runtime}:${sourceSelection.mode}` }] : []),
      ...(envelope ? [{ setting: "codex permission envelope", value: envelope }] : [])];
    const plan: RuntimeSwitchPlan = {
      ...base,
      ...(input.accountHome !== undefined ? { accountHome: input.accountHome } : {}),
      ...(input.accountToken ? { accountToken: input.accountToken } : {}),
      settings: materials.settings,
      permission: selection ? { mode: selection.mode, source: kept ? "kept" : "explicit", ...(isNewTeamAutoDefault(selection) ? { automaticDefault: true } : {}) } : { mode: "inherit", source: "member_or_rig_policy" },
      dropped,
      costs: target === "pi" && node.runtime === "pi" ? PI_ACCOUNT_COSTS : COSTS,
      notRun: materials.notRun.map((command) => `startup slash command not run by a switch: ${command}`),
      warnings: materials.warnings,
    };
    const changesPiRuntime = target !== node.runtime && (target === "pi" || node.runtime === "pi" || target === "omp" || node.runtime === "omp" || target === "omp-tui" || node.runtime === "omp-tui");
    const accountBinding = {
      // Explicit nulls make adapters resolve target defaults without reading a legacy source token.
      ...(changesPiRuntime ? { accountHome: null, accountToken: null } : {}),
      ...(input.accountHome !== undefined ? { accountHome: input.accountHome, accountToken: input.accountToken ?? null }
        : input.clearAccountHome || node.accountHome ? { accountHome: null, ...(node.accountHome ? { accountToken: null } : {}) } : {}),
    };
    if (input.dryRun) {
      const permissionCheck = target === "claude-code"
        ? await this.previewClaudePermission(node, sourceRuntime, selection, materials.settings.codexConfigProfile.value, accountBinding.accountHome)
        : undefined;
      const retiringChildProcesses = await this.previewRetiringChildren(node.id, sourceRuntime, sessionName!, binding!.tmuxPane!, predecessorGeneration!);
      return { ok: true, dryRun: true, changed: true, ...plan, retiringChildProcesses, ...(permissionCheck ? { permissionCheck } : {}) };
    }
    const held = this.deps.hostHoldRefusal?.(status.status.rig_name) ?? null;
    if (held) return { ...held, message: `Nothing was changed: ${held.message}`, guidance: `${seatRef} stays on ${node.runtime}. Retry once the hold lifts.` };
    return this.execute({ input: { ...input, reason }, node, seatRef, sessionName: sessionName!, predecessorPane: binding!.tmuxPane!,
      predecessorGeneration: predecessorGeneration!, target, materials, selection, plan, accountBinding, changesPiRuntime });
  }

  private async previewRetiringChildren(nodeId: string, runtime: string, session: string, pane: string, generation: string) {
    if (runtime !== "codex" && runtime !== "claude-code") return null;
    const { tmuxAdapter: tmux, sessionRegistry } = this.deps;
    let rows: NativeProcessRow[] = [];
    const read = { target: pane, tmux, listProcesses: async () => {
      const sample = await (this.deps.readProcessCensus ?? listNativeProcessCensus)();
      if (sample.permissionHiddenPids.length) throw new Error("Some processes are hidden from the daemon.");
      rows = sample.rows;
      return rows;
    } };
    const occupant = runtime === "codex"
      ? await verifyCodexPaneProcess({ ...read, requireArgv: true })
      : await verifyClaudePaneRuntime(read);
    const chain = occupant && retiringRuntimeChain(rows, occupant, runtime, parent => {
      if (isStagedLaunchScript(parent)) return true;
      const node = parent.executableName === "node"
        || (parent.executableName === "MainThread" && nodePath.basename(parent.executablePath ?? "") === "node");
      return runtime === "codex" && node && isCodexNodeScript(parent.argv ?? []);
    });
    if (!chain) return null;
    const root = chain.at(-1)!;
    const children = descendants(rows, root.pid, chain).filter(child => child.state !== "Z");
    if (children.some(child => child.identityReadable === false)) return null;
    if (root.platform === "win32") {
      // Windows retains the original parent PID after exit. A recycled PID can join an
      // unrelated process to any branch, so require creation order on every reported link.
      const starts = new Map([...chain, ...children].map(row => [row.pid, Date.parse(row.startedAt ?? "")]));
      if (!children.every(child => starts.get(child.ppid)! <= starts.get(child.pid)!)) return null;
    }
    const readChildren = this.deps.readProcessChildren ?? (process.platform === "linux" ? readProcessChildrenNow : undefined);
    if (readChildren) {
      const observed = new Map(rows.map(row => [row.pid, row.ppid]));
      for (const parent of [...chain, ...children]) {
        const pids = await readChildren(parent.pid).catch(() => null);
        if (!pids || pids.some(pid => observed.get(pid) !== parent.pid)) return null;
      }
    }
    const panes = await tmux.listPanes(session).catch(() => []);
    const binding = sessionRegistry.getBindingForNode(nodeId);
    if (panes.length !== 1 || panes[0]?.id !== pane || binding?.tmuxPane !== pane || binding.tmuxSession !== session
      || sessionRegistry.currentOccupantTenure(nodeId)?.generationUuid !== generation) return null;
    return children.map(child => ({ pid: child.pid, name: child.executableName || "unknown process" }));
  }

  private launchPermission(node: Pick<Node, "id" | "rigId">, target: SwitchRuntime, override: ReturnType<NativePermissionStore["launchOverride"]>) {
    const { rigRepo } = this.deps;
    const policyPosture = rigRepo.getNodePolicyProvenance(node.id)?.launchPosture ?? rigRepo.getRigPolicyProvenance(node.rigId)?.launchPosture ?? "floor";
    const posture = override.launchPosture ?? policyPosture;
    // Codex has no auto mode; it launches at the floor, as its permission resolution says.
    const launchPosture = posture === "auto" && target === "codex" ? "floor" : posture;
    const permissionMode = override.permissionMode ?? (posture === "auto" && target === "claude-code" ? "auto" : undefined);
    return { launchPosture, permissionMode };
  }

  private async previewClaudePermission(node: Pick<Node, "id" | "rigId">, sourceRuntime: string,
    selection: ProvenancedPermissionSelection | null, codexProfile: string | null, accountHome?: string | null): Promise<RuntimeSwitchPermissionCheck | undefined> {
    let mode: string | undefined;
    let modes: string[] | null | undefined;
    let automatic = false;
    const fallback = "Native Auto default unavailable for the successor; its launch will keep the prior team defaults if support is still unavailable.";
    try {
      const override = new NativePermissionStore(this.deps.db).launchOverride(node.id, "claude-code", { selection, codexProfile });
      automatic = override.automaticPermissionFallback !== undefined;
      mode = this.launchPermission(node, "claude-code", override).permissionMode;
      if (mode === undefined) return undefined;
      const launch = this.deps.runtimeAdapters?.["claude-code"]?.claudeManagedLaunch;
      modes = await launch?.runtimeSwitchPermissionModes(node.id, sourceRuntime, accountHome);
    } catch { /* A preview remains available when capability discovery fails. */ }

    if (mode === undefined || !modes) {
      if (automatic && mode !== undefined) return { mode, status: "unverified", fallback };
      return { ...(mode === undefined ? {} : { mode }), status: "unverified", blocker: {
        code: "claude_permission_mode_unverified",
        message: mode === undefined ? "Could not verify the Claude permission mode for the successor."
          : `Could not verify whether the successor's installed Claude offers permission mode '${mode}'.`,
      } };
    }
    try {
      validateNativePermissionSelection("claude-code", mode, modes);
      return { mode, status: "offered" };
    } catch (error) {
      if (automatic) return { mode, status: "not_offered", fallback };
      return { mode, status: "not_offered", blocker: { code: "claude_permission_mode_not_offered", message: (error as Error).message } };
    }
  }

  /** The staged successor's confirmation: only that switch's reserved generation, at the seat it names. */
  confirm(input: { seatRef: string; switchId: string; note: string; actorSession: string | null; generation: string | null }): { ok: true; switchId: string; message: string } | RuntimeSwitchRefusal {
    const refused = (message: string): RuntimeSwitchRefusal => ({ ok: false, code: "runtime_switch_confirmation_refused", message, switchId: input.switchId });
    const note = input.note?.trim();
    if (!note || note.length > 2000 || /\0/.test(note)) return refused("Confirm with a --note of up to 2000 characters saying what you'll do first.");
    const row = this.deps.db.prepare("SELECT * FROM seat_runtime_switches WHERE id = ?").get(input.switchId) as SwitchRow | undefined;
    if (!row) return refused(`No runtime switch ${input.switchId}.`);
    if (row.committed_at || row.phase !== "preparing") return refused(`Switch ${row.id} isn't waiting for a confirmation (it is ${row.phase}).`);
    if (!input.actorSession || input.actorSession !== row.canonical_session || input.generation !== row.successor_generation) {
      return refused(`Only the staged successor of ${row.canonical_session} for switch ${row.id} can confirm it. Nothing was changed.`);
    }
    const changed = this.deps.db.prepare(`UPDATE seat_runtime_switches SET phase = 'confirmed', confirmation_note = ?, confirmed_at = ?,
      updated_at = ? WHERE id = ? AND phase = 'preparing' AND committed_at IS NULL`).run(note, this.now().toISOString(), this.now().toISOString(), row.id);
    if (changed.changes !== 1) return refused(`Switch ${row.id} changed while confirming; nothing was recorded.`);
    return { ok: true, switchId: row.id, message: `Confirmed. OpenRig is moving ${row.canonical_session} to you now. Wait for the activation message before acting as the seat.` };
  }

  /** Stage and confirm the successor before commit; failed preparation retains the predecessor and records cleanup needs. */
  private async execute(ctx: {
    input: SetRuntimeInput & { reason: string }; node: NonNullable<ReturnType<RigRepository["getRig"]>>["nodes"][number]; seatRef: string; sessionName: string;
    predecessorPane: string; predecessorGeneration: string; target: SwitchRuntime; materials: RuntimeSwitchMaterials;
    selection: ProvenancedPermissionSelection | null; plan: RuntimeSwitchPlan;
    accountBinding: { accountHome?: string | null; accountToken?: ClaudeSeatTokenRef | null }; changesPiRuntime: boolean;
  }): Promise<SetRuntimeResult> {
    const { db, rigRepo, sessionRegistry, tmuxAdapter: tmux } = this.deps;
    const { node, sessionName, target, materials, changesPiRuntime } = ctx;
    const failed = (message: string, guidance?: string): RuntimeSwitchRefusal => ({ ok: false, code: "runtime_switch_failed", committed: false, message,
      guidance: guidance ?? `${ctx.seatRef} is unchanged on ${node.runtime}. Correct the cause and try again.` });
    // Refuse unreadable target settings before an active switch can hold sends to the current occupant.
    let override: ReturnType<NativePermissionStore["launchOverride"]>;
    let claudeMcp: ClaudeMcp | undefined;
    let launchWrapper: string[] | undefined;
    try {
      claudeMcp = target === "claude-code" ? readSeatClaudeMcp(db, node.id) : undefined;
      launchWrapper = readSeatLaunchWrapper(db, node.id);
      override = new NativePermissionStore(db).launchOverride(node.id, target, {
        selection: ctx.selection, codexProfile: materials.settings.codexConfigProfile.value,
      });
    } catch (error) { return failed((error as Error).message); }
    if (launchWrapper?.length && !isLaunchWrapperRuntime(target)) {
      return failed(`${ctx.seatRef} has a launch_wrapper configured, which is only supported on Pi, Codex and Claude Code; switching to ${target} would unwrap the seat.`);
    }
    const successorGeneration = sessionRegistry.reserveOccupantGeneration();
    if (!successorGeneration) return failed("No occupant generation could be reserved for the successor (the tenure ledger is unavailable).");

    // Facts the handover carries, read while the predecessor still holds the seat.
    // Without Claude's faint prompt suggestion, so the successor isn't told the person typed it.
    const plainScreen = await tmux.capturePaneScreen(ctx.predecessorPane).catch(() => null);
    const screen = plainScreen === null ? null : screenWithoutPromptSuggestion(plainScreen,
      await tmux.capturePaneScreen(ctx.predecessorPane, { escapeSequences: true }).catch(() => null));
    const recap = await this.deps.predecessorRecapResolver?.({ nodeId: node.id, runtime: node.runtime, sessionName });
    // Recap directories follow the bound canonical session member, which may differ from the logical ID.
    const authored = this.deps.authoredRecapResolver?.(sessionName);
    const id = ulid();
    const row: Pick<SwitchRow, "id" | "staging_session"> = { id, staging_session: `openrig-switch-${id.toLowerCase()}` };
    const stamp = () => this.now().toISOString();
    const confirmTimeoutMs = ctx.input.confirmTimeoutMs ?? RUNTIME_SWITCH_CONFIRM_TIMEOUT_MS_DEFAULT;
    const switchStartedMs = this.now().getTime();
    // An upper estimate a waiting send can quote: the successor's start and readiness, then its confirmation window.
    const deadlineAt = new Date(this.now().getTime() + (this.deps.readinessTimeoutMs ?? 60_000) + confirmTimeoutMs + 30_000).toISOString();
    db.prepare(`INSERT INTO seat_runtime_switches (id, node_id, canonical_session, staging_session, predecessor_pane, predecessor_generation,
      successor_generation, from_runtime, to_runtime, reason, requested_by, plan_json, deadline_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, node.id, sessionName, row.staging_session, ctx.predecessorPane, ctx.predecessorGeneration, successorGeneration, node.runtime, target,
        ctx.input.reason, ctx.input.requestedBy ?? null, JSON.stringify(ctx.plan), deadlineAt, stamp(), stamp());
    let successorPane: string | null = null;
    // Where the successor's projection merged its managed guidance, read off its binding once it's prepared: the file the
    // commit records, as a start records its own (an omp-tui agent folder, or the rig's Claude file the projection used).
    let successorGuidance: { claudeManagedBlockFile?: string; guidanceFile?: string | null } | undefined;
    let activityGrantId: string | undefined;
    let stagedLimits: import("../adapters/tmux.js").SeatProcessLimitsNotice | undefined;
    const warnings = [...ctx.plan.warnings];
    const abandon = async (why: string): Promise<RuntimeSwitchRefusal> => {
      if (activityGrantId) new ActivityGrantStore(db).revoke({ grantId: activityGrantId }, "cutover_abandoned");
      const retired = await this.retireStaging(row.staging_session, node.id, "Uncommitted successor", target);
      db.prepare(`UPDATE seat_runtime_switches SET phase = 'abandoned', outcome = ?, attention = ?, updated_at = ? WHERE id = ? AND committed_at IS NULL`)
        .run(why, retired.ok ? null : `The staged successor couldn't be retired: ${retired.message}`, stamp(), id);
      // After the switch reads abandoned, as recovery does: an ask the successor made while it was being retired is withdrawn too.
      if (this.deps.queueRepo) withdrawStagedSuccessorAsks(db, this.deps.queueRepo, node.id, successorGeneration, `Moving ${ctx.seatRef} to ${target} (switch ${id}) stopped: ${why}`);
      tmux.finishLaunchBinding(row.staging_session);
      return { ...failed(`${why}${retired.ok ? "" : ` The staged successor couldn't be retired (${retired.message}); recover with rig seat set-runtime ${ctx.seatRef} --recover.`}`, retired.ok ? undefined : `Recovery is pending for ${ctx.seatRef}. Run rig seat set-runtime ${ctx.seatRef} --recover.`), switchId: id, ...(!retired.ok ? { recoveryPending: true } : {}),
        ...(stagedLimits ? { processLimits: stagedLimits } : {}), ...(warnings.length ? { warnings } : {}) };
    };

    // 1. The successor, on the target runtime, beside the predecessor.
    const { launchPosture, permissionMode } = this.launchPermission(node, target, override);
    const targetNode = { id: node.id, runtime: target };
    const corePluginDir = seatCorePluginDir(targetNode, db, materials.claudeSideload, materials.pluginPaths, this.deps.pluginsDir);
    const codexCorePluginDir = seatCodexCorePluginDir(targetNode, db, materials.pluginPaths, this.deps.pluginsDir);
    // The handover, as the successor's first turn; the confirmation it asks for is the evidence it can carry on.
    const queue = db.prepare(`SELECT qitem_id, state, priority, source_session FROM queue_items WHERE destination_session = ?
      AND state IN ('pending', 'in-progress', 'blocked') ORDER BY ts_created, qitem_id`).all(sessionName) as Array<{ qitem_id: string; state: string; priority: string; source_session: string }>;
    const handover = (notes: string[]) => [
      `You are ${ctx.seatRef}'s successor on ${target}, staged for runtime switch ${id}. The ${node.runtime} occupant still holds the seat: until OpenRig tells you the switch committed, don't act as the seat (queue changes and sends are refused).`,
      materials.firstTurn,
      // #2456: a guidance block the preparation kept is named here, as a start tells its seat.
      keptGuidanceSeatLine(notes),
      buildRestorePacket({ seatRef: ctx.seatRef, reason: ctx.input.reason, departingSession: sessionName, handoverAt: stamp(), capturedContext: screen ?? "",
        ...(recap && "recap" in recap ? recap : { recapUnavailableReason: recap?.unavailableReason ?? "no provider recap available" }),
        ...(authored ? ("address" in authored ? { authoredRecap: authored } : { authoredRecapAbsentReason: authored.absentReason }) : {}) }),
      `The seat's open queue work (${queue.length} rows; its claims become yours at commit):`,
      ...queue.slice(0, 100).map((item) => `- ${item.qitem_id}: ${item.state}, ${item.priority}, from ${item.source_session}`),
      [
        "When you've read this handover and can carry on the seat's work, confirm it, saying what you'll do first:",
        `  rig seat set-runtime ${ctx.seatRef} --confirm ${id} --note "<what you'll do first>"`,
        "Then wait for OpenRig's activation message. If you can't carry on (an unusable model, a login or permission problem), don't confirm; the switch then stops and the current occupant keeps the seat.",
      ].join("\n"),
    ].filter(Boolean).join("\n\n");
    // The Claude home the successor runs with, as its launch sets it below: the chosen account's, else the seat's own, else the daemon's.
    // A relative one is resolved against the seat's folder, as the launch resolves it (claude-managed-launch.ts configPaths).
    const successorClaudeHomeSetting = target === "claude-code" ? (ctx.input.accountHome
      ?? rigRepo.getEffectiveSeatEnv(node.id, changesPiRuntime || ctx.input.accountHome === undefined)[RUNTIME_HOME_VAR["claude-code"]]
      ?? (process.env[RUNTIME_HOME_VAR["claude-code"]] || nodePath.join(os.homedir(), ".claude"))) : undefined;
    const successorClaudeHome = successorClaudeHomeSetting === undefined ? undefined
      : nodePath.resolve(node.cwd ?? process.cwd(), successorClaudeHomeSetting);
    const launcher = new SuccessorSessionLauncher(tmux, this.deps.discoveryRepo, {
      sessionEnv: this.deps.sessionEnv, runtimeSessionEnv: this.deps.runtimeSessionEnv, runtimeAdapters: this.deps.runtimeAdapters,
      tmuxOptionDefaults: this.deps.tmuxOptionDefaults, readinessTimeoutMs: this.deps.readinessTimeoutMs, sleep: this.deps.sleep,
    });
    const launch = await launcher.stageSuccessor({
      stagingSession: row.staging_session, canonicalSession: sessionName, occupantGeneration: successorGeneration,
      node: { id: node.id, runtime: target, cwd: node.cwd, claudeSideload: materials.claudeSideload, model: materials.settings.model.value, effort: materials.settings.effort.value,
        advisor: materials.settings.advisor.value, codexConfigProfile: materials.settings.codexConfigProfile.value,
        permissionPolicy: node.permissionPolicy ?? undefined,
        logicalId: node.logicalId,
        claudeMcp,
        ...(launchWrapper?.length ? { launchWrapper } : {}),
        claudePermissions: override.claudePermissions, claudeAutoMode: override.claudeAutoMode, claudeDeniedMcpServers: override.claudeDeniedMcpServers, kernelAuthority: override.kernelAuthority, teamPermissionDefault: override.teamPermissionDefault,
        ...(override.claudeNativeDefault && target === "claude-code" ? { claudeNativeDefault: true } : {}),
        automaticPermissionFallback: override.automaticPermissionFallback,
        ...(override.codexPermissions ? { codexPermissions: override.codexPermissions } : {}),
        nonInterruptive: rigRepo.getRigNonInterruptive(node.rigId), launchPosture, ...(permissionMode ? { permissionMode } : {}),
        seatEnv: seatPluginEnv({ ...rigRepo.getEffectiveSeatEnv(node.id, changesPiRuntime || ctx.input.accountHome === undefined),
          ...(ctx.input.accountHome !== undefined && target in RUNTIME_HOME_VAR ? { [RUNTIME_HOME_VAR[target as keyof typeof RUNTIME_HOME_VAR]]: ctx.input.accountHome } : {}) }, [corePluginDir, target === "claude-code" ? materials.seatSkills.pluginDir : undefined], target, materials.claudeSideload),
        ...((corePluginDir || codexCorePluginDir) && node.cwd ? { seatProjectDir: node.cwd } : {}) },
      onPaneCreated: (pane) => {
        successorPane = pane;
        db.prepare("UPDATE seat_runtime_switches SET successor_pane = ?, updated_at = ? WHERE id = ?").run(pane, stamp(), id);
      },
      staged: { prepare: (binding, adapter) => {
        if (target === "pi") {
          const base = nodePath.join(this.deps.openrigHome ?? getOpenRigHome(), "state", "pi");
          const source = piSeatPaths(piAccountStateRoot(db, base, sessionName), sessionName).agentDir;
          const destination = piSeatPaths(piAccountSwitchStateRoot(base, successorGeneration), sessionName).agentDir;
          if (node.runtime === "pi" && fs.existsSync(source)) fs.cpSync(source, destination, { recursive: true, verbatimSymlinks: true,
            filter: file => file !== nodePath.join(source, "auth.json") && file !== nodePath.join(source, ".openrig-account") });
          // Clearing without a configured home returns to the original seat-local login, if it had one.
          const baseline = piSeatPaths(base, sessionName).agentDir;
          if (ctx.input.clearAccountHome && !seatRuntimeHome(db, node.id, "pi", true).home && !fs.existsSync(nodePath.join(baseline, ".openrig-account")) && fs.existsSync(nodePath.join(baseline, "auth.json"))) {
            fs.mkdirSync(destination, { recursive: true });
            fs.copyFileSync(nodePath.join(baseline, "auth.json"), nodePath.join(destination, "auth.json"));
          }
        }
        // #2426: a Claude successor that loads the vendored openrig-core itself starts without OpenRig's earlier copies of
        // its skills, as a launch does, when the runtime changes: the predecessor then runs the other runtime, from that
        // runtime's own storage. A same-runtime account move shares this storage with the live predecessor, so its copies
        // wait for the next ordinary launch. The kept copies go unnamed here: the switch's own reconciliation below decides
        // what becomes of them, as it did before, and names a plugin copy it keeps.
        const coreCopyNotes = corePluginDir && node.runtime !== target
          ? retireSeatCoreSkillCopies(materials.seatSkills, corePluginDir, { namesKept: false }) : [];
        // #3245: what the Claude target asked for that it doesn't get with launch.claude_sideload off.
        const sideloadNotes = claudeSideloadOffNotes({ runtime: target, sideload: materials.claudeSideload,
          coreSelected: seatCorePluginSelection(targetNode, db, materials.pluginPaths, this.deps.pluginsDir) !== undefined,
          seatEnv: rigRepo.getEffectiveSeatEnv(node.id, changesPiRuntime || ctx.input.accountHome === undefined),
          activityHooksSelected: materials.plan.entries.some((e) => e.category === "runtime_resource" && e.resourceType === "claude_activity_hooks") });
        return materials.prepare(binding, adapter).then((notes) => {
          successorGuidance = { claudeManagedBlockFile: binding.claudeManagedBlockFile, guidanceFile: binding.guidanceFile };
          return [...coreCopyNotes, ...sideloadNotes, ...notes];
        });
      },
        binding: { ...materials.bindingAdditions(), ...ctx.accountBinding,
          runtimeSwitchFrom: { runtime: node.runtime!, session: sessionName, pane: ctx.predecessorPane, generation: ctx.predecessorGeneration },
          ...(target === "claude-code" ? { runtimeSwitchAllow: runtimeSwitchOwnStepRules(ctx.seatRef, id) } : {}) },
        firstInputText: handover },
    });
    stagedLimits = launch.processLimits;
    warnings.push(...(launch.notes ?? []));
    if (!launch.ok) {
      const attention = launch.code === "successor_attention_required" ? " It is waiting at a login, trust or approval prompt." : "";
      return abandon(`The ${target} successor didn't start: ${launch.message}.${attention}`);
    }
    activityGrantId = launch.activityGrantId;
    const processLimits = launch.processLimits;

    // 2. The handover. A first_input harness was given it at launch (#4719); any other successor has it typed in.
    const packet = handover(launch.notes ?? []);
    // The handover is a fresh Claude's first input, so it gets startup's protections: wait for Claude's input box before
    // the paste, and after the Enter, a guarded Enter while the composer still holds exactly the handover.
    const claudeSuccessor = target === "claude-code";
    // Whether Claude took the handover, by its own record: the conversation it saves under the successor's id once it takes a
    // prompt, in the home the successor was launched with. (Its UserPromptSubmit hook can't say: until the switch commits, the
    // successor's generation isn't registered, so its activity posts are refused as pending.)
    const handoverCheck = claudeSuccessor && !launch.firstInput
      ? { taken: this.handoverTaken(successorClaudeHome, launch.resumeType === "claude_id" ? launch.resumeToken : undefined), retriesLeft: STARTUP_SUBMIT_RETRIES,
          pastedAt: undefined as number | undefined,
          // The successor's own permission question, read fresh at each key decision: an Enter never goes onto it.
          questionOpen: () => openStagedAsk(db, node.id, successorGeneration, this.now().getTime()) !== null }
      : null;
    if (!launch.firstInput) {
      const drawnPane = successorPane;
      if (claudeSuccessor && drawnPane) await waitForClaudeInputBox(() => tmux.capturePaneScreen(drawnPane), this.sleep);
      if (handoverCheck) handoverCheck.pastedAt = Date.now();
      const entered = await this.sendRuntimeInput(row.staging_session, packet, target);
      if (!entered.ok) return abandon(`The handover couldn't be submitted to the successor: ${entered.message}.`);
      if (handoverCheck) await this.submitStagedHandover(row.staging_session, packet, handoverCheck);
    }

    // 3. Wait for the confirmation (P2's evidence), bounded.
    const timeoutMs = confirmTimeoutMs;
    const pollMs = this.deps.confirmPollMs ?? 1000;
    // One deadline rule. With no question from the successor, it has the confirmation window. While its own permission
    // question is open, the switch waits for the person until an hour from the switch's start, whatever window was asked
    // for. When the question is established as closed inside that hour (its queue row has left the open states), the
    // successor gets its usual window to confirm, counted from then. A question whose answer window ran out while it was
    // still open, or whose state can't be read, keeps the hour: nothing shows it was closed.
    const personWaitEnds = switchStartedMs + RUNTIME_SWITCH_PERSON_WAIT_MAX_MS;
    const askStateOf = (askId: string): string | null => {
      try { return (db.prepare("SELECT state FROM queue_items WHERE qitem_id = ?").get(askId) as { state: string } | undefined)?.state ?? null; }
      catch { return null; }
    };
    const OPEN_ASK_STATES = new Set(["pending", "in-progress", "blocked"]);
    let deadline = this.now().getTime() + timeoutMs;
    const setDeadline = (next: number) => {
      if (next === deadline) return;
      deadline = next;
      db.prepare("UPDATE seat_runtime_switches SET deadline_at = ?, updated_at = ? WHERE id = ?").run(new Date(deadline + 30_000).toISOString(), stamp(), id);
    };
    let confirmation: { note: string; at: string } | null = null;
    let askSeen: { askId: string; askedOf: string } | null = null;
    let askOpen = false;
    let polls = 1;
    while (!confirmation) {
      const current = db.prepare("SELECT phase, confirmation_note, confirmed_at FROM seat_runtime_switches WHERE id = ?").get(id) as Pick<SwitchRow, "phase" | "confirmation_note" | "confirmed_at">;
      if (current.phase === "confirmed" && current.confirmation_note && current.confirmed_at) { confirmation = { note: current.confirmation_note, at: current.confirmed_at }; break; }
      // The caller hears once which ask the switch waits on.
      const ask = target === "claude-code" ? openStagedAsk(db, node.id, successorGeneration, this.now().getTime()) : null;
      if (ask) {
        setDeadline(personWaitEnds);
        // A question first seen at or after the hour isn't announced: the switch stops at this poll, and the caller gets that.
        if (!askSeen && this.now().getTime() < personWaitEnds) {
          try { ctx.input.onWaitingForPerson?.({ switchId: id, seat: ctx.seatRef, askId: ask.askId, askedOf: ask.askedOf, answerBy: ask.answerBy, stagingSession: row.staging_session,
            ...(warnings.length ? { warnings: [...warnings] } : {}) }); }
          catch { /* the caller's own reply; the switch goes on */ }
        }
        askSeen = { askId: ask.askId, askedOf: ask.askedOf };
        askOpen = true;
      } else if (askOpen && askSeen) {
        // No question in its answer window now. Only an established close earns the fresh window; otherwise look again next poll.
        const state = askStateOf(askSeen.askId);
        if (state !== null && !OPEN_ASK_STATES.has(state)) {
          askOpen = false;
          setDeadline(this.now().getTime() + timeoutMs);
        }
      }
      // A handover drawn after the submit's look (Claude still starting when it was typed, its Enter lost) is exactly in the input
      // box, unsent: the same guarded Enter, from the same few, while no question is open and Claude's record doesn't show it
      // taken. Read each poll for startup's window, then every few polls; never pasted again.
      if (handoverCheck && handoverCheck.retriesLeft > 0 && !askOpen && handoverCheck.taken() !== true
        && (polls++ <= Math.ceil(STARTUP_SUBMIT_EVIDENCE_WAIT_MS / pollMs) || polls % HANDOVER_RECHECK_POLLS === 0)) {
        await this.enterStagedHandover(row.staging_session, packet, handoverCheck);
      }
      if (this.now().getTime() >= deadline) {
        const screen = successorPane ? await tmux.capturePaneScreen(successorPane).catch(() => null) : null;
        const tail = screen?.trim().split("\n").slice(-6).join("\n");
        // Claude's record showing the handover taken outranks a box that still looks like it: then it wasn't unsent.
        const staged = !!handoverCheck && handoverCheck.taken() !== true && await this.handoverStaged(row.staging_session, packet, handoverCheck)
          && handoverCheck.taken() !== true;
        // A successor stopped at a prompt (a permission dialog, or a question with choices) is named as that, with where it
        // waited, not only as a missing confirmation.
        const read = screen && (target === "claude-code" || target === "codex") ? classifyPaneActivity(screen, { runtime: target }) : null;
        // That session belongs to this attempt: the switch retires it as it stops (and says so if it can't), so a retry's prompt
        // is answered in the retry's own session.
        const atPrompt = read?.reason === "permission_prompt" || read?.reason === "selection_prompt" ? ` Its screen showed a prompt when the switch stopped, in tmux session `
          + `${row.staging_session}${read.evidence ? ` (${read.evidence})` : ""}, which belongs to this attempt. On another try, a prompt can be answered `
          + "while the switch waits, in that try's own openrig-switch-… session." : "";
        // The question's recorded state says which it was: still open when the switch stopped, or closed, after which the
        // successor still didn't confirm. Neither says whether anyone answered it elsewhere, such as in the staging terminal.
        // A state that can't be read is said as that, with no claim either way.
        const askState = askSeen ? askStateOf(askSeen.askId) : null;
        const asked = !askSeen ? ""
          : askState === null ? ` Its permission question (${askSeen.askId}), ${askedPlace(askSeen.askedOf)}: its state couldn't be read when the switch stopped, so whether it was closed isn't known.`
          : OPEN_ASK_STATES.has(askState) ? ` Its permission question (${askSeen.askId}), ${askedPlace(askSeen.askedOf)}, was still open when the switch stopped, so it's withdrawn.`
          : ` Its permission question (${askSeen.askId}), ${askedPlace(askSeen.askedOf)}, was closed, and the successor didn't confirm within ${Math.round(timeoutMs / 1000)} s after that.`;
        const within = askSeen ? "in time" : `within ${Math.round(timeoutMs / 1000)} s`;
        // What Claude's own record showed of the handover: taken (submitted, then not confirmed), not taken, or not readable.
        // The final reading of Claude's record decides both clauses: a handover it shows taken is never also called unsent.
        const took = handoverCheck ? handoverCheck.taken() : null;
        const record = !handoverCheck ? "" : took === true ? " Claude's record shows it took the handover; it didn't confirm."
          : took === false ? " Claude's record shows it hadn't taken the handover." : " Whether Claude took the handover couldn't be read from its record.";
        return abandon(`The ${target} successor didn't confirm the handover ${within}, so it isn't shown able to carry on.${asked}${atPrompt}${staged && took !== true ? " The handover was still in its input, unsent." : ""}${record}${tail ? ` Its screen ended with:\n${tail}` : ""}`);
      }
      const probe = await tmux.probeSession(row.staging_session).catch(() => ({ state: "unknown" as const }));
      if (probe.state === "absent") return abandon(`The ${target} successor's session ended before it confirmed the handover.`);
      await this.sleep(pollMs);
    }

    // 4. The exchange, then the commit. A pane exchange the commit doesn't follow is undone (by the same exchange).
    const native = tmux instanceof PsmuxAdapter && tmux.isNativeWindows ? tmux : null;
    const pair = { node: node.id, canonical: sessionName, staging: row.staging_session, oldGeneration: ctx.predecessorGeneration,
      nextGeneration: successorGeneration, oldPane: ctx.predecessorPane, nextPane: successorPane! };
    const swapped = native ? await native.arrangeSwitch(pair, "commit")
      : await tmux.swapRuntimeSwitchPanes({ nodeId: node.id, stagingSession: row.staging_session, canonicalSession: sessionName,
      canonicalPane: ctx.predecessorPane, stagedPane: successorPane! });
    if (!swapped.ok) {
      // Refused before any rename (an attached seat, say), the sessions are as they were: the switch just stops.
      if (native && "renamed" in swapped && swapped.renamed) {
        // A rename can succeed before its reply is lost. Never retire an
        // occupant by the staging name until the original order is proved.
        const restored = await native.arrangeSwitch(pair, "rollback");
        if (!restored.ok) {
          const message = `Exchange failed (${swapped.message}); recovery needed: ${restored.message}`;
          db.prepare("UPDATE seat_runtime_switches SET attention = ?, updated_at = ? WHERE id = ?").run(message, stamp(), id);
          return { ...failed(message, `Run rig seat set-runtime ${ctx.seatRef} --recover.`), switchId: id, recoveryPending: true };
        }
      }
      return abandon(`The panes couldn't be exchanged: ${swapped.message}.`);
    }
    const boundPane = "pane" in swapped && typeof swapped.pane === "string" ? swapped.pane : successorPane!;
    let committed: { event: PersistedEvent; notifications: PersistedEvent[]; claimsMoved: number; afterCommit: Array<() => void> };
    try {
      committed = this.commit({ ...ctx, id, successorGeneration, successorPane: boundPane, activityGrantId, stagedPane: successorPane!, successorGuidance, appliedLaunch: launch.appliedLaunch,
        launchResume: launch.resumeToken ? { type: launch.resumeType, token: launch.resumeToken } : null,
        ...(launch.launchResultFile ? { launchResultFile: launch.launchResultFile } : {}), packetHasRecap: !!recap && "recap" in recap });
    } catch (error) {
      if (activityGrantId) new ActivityGrantStore(db).revoke({ grantId: activityGrantId }, "cutover_failed");
      const back = native ? await native.arrangeSwitch(pair, "rollback")
        : await tmux.swapRuntimeSwitchPanes({ nodeId: node.id, stagingSession: row.staging_session, canonicalSession: sessionName,
        canonicalPane: successorPane!, stagedPane: ctx.predecessorPane });
      if (!back.ok) {
        db.prepare("UPDATE seat_runtime_switches SET attention = ?, updated_at = ? WHERE id = ?")
          .run(`The commit failed (${(error as Error).message}) and the panes couldn't be exchanged back: ${back.message}`, stamp(), id);
        return { ...failed(`The commit failed (${(error as Error).message}), and the panes couldn't be put back (${back.message}).`,
          `The ${node.runtime} occupant still holds ${ctx.seatRef} by record. Recover with rig seat set-runtime ${ctx.seatRef} --recover.`), switchId: id, recoveryPending: true,
          ...(warnings.length ? { warnings } : {}), ...(stagedLimits ? { processLimits: stagedLimits } : {}) };
      }
      const abandoned = await abandon(`The commit failed: ${(error as Error).message}.`);
      return error instanceof SeatRenamePendingError ? { ...abandoned, code: error.code, message: error.message } : abandoned;
    }
    tmux.deliveryGuard?.rebindLifecycle(node.id);
    // psmux addresses a pane by its session's name: the renamed successor keeps the fresh standing its launch noted,
    // as a swapped tmux pane keeps its id.
    if (native) tmux.deliveryGuard?.moveFreshLifecyclePane(node.id, successorPane!, boundPane);
    for (const step of committed.afterCommit) { try { step(); } catch { /* the committed record is authoritative */ } }
    try { this.deps.activityOracle?.declareOccupantSwap(node.id, successorGeneration); } catch { /* the committed record is authoritative */ }
    for (const event of [...committed.notifications, committed.event]) this.deps.eventBus.notifySubscribers(event);

    // 5. Retire the predecessor and tell the successor it holds the seat. A failure here leaves the switch committed.
    const finished = await this.finishCommitted({ id, node_id: node.id, canonical_session: sessionName, staging_session: row.staging_session,
      to_runtime: target, from_runtime: node.runtime!, successor_generation: successorGeneration });
    const held = heldMessagesNotice(db, node.id, sessionName);
    if (held) warnings.push(held);
    return { ok: true, dryRun: false, changed: true, ...ctx.plan, switchId: id, generation: successorGeneration, previousGeneration: ctx.predecessorGeneration,
      claimsMoved: committed.claimsMoved, openRows: queue.length, confirmation, recoveryPending: !finished.ok,
      ...(processLimits ? { processLimits } : {}),
      warnings: finished.ok ? warnings : [...warnings, `The switch committed, but ${finished.message} Finish it with rig seat set-runtime ${ctx.seatRef} --recover.`] };
  }

  /** Atomically move runtime, account references and queue custody to the confirmed successor; pane recovery follows separately. */
  private commit(ctx: {
    input: SetRuntimeInput & { reason: string }; node: NonNullable<ReturnType<RigRepository["getRig"]>>["nodes"][number]; sessionName: string;
    predecessorPane: string; predecessorGeneration: string; target: SwitchRuntime; materials: RuntimeSwitchMaterials;
    selection: ProvenancedPermissionSelection | null; plan: RuntimeSwitchPlan;
    id: string; successorGeneration: string; successorPane: string;
    /** The successor's run grant, and the staged pane its launch bound it to. */
    activityGrantId: string | undefined; stagedPane: string;
    /** The successor binding's guidance destination, once its materials were prepared. */
    successorGuidance?: { claudeManagedBlockFile?: string; guidanceFile?: string | null };
    appliedLaunch?: Parameters<AppliedLaunchObservationStore["recordGeneration"]>[1]; launchResume: { type?: string; token: string } | null;
    /** #4551: the community launch's result file when its launcher hadn't reported within the launch wait. */
    launchResultFile?: string;
    /** The handover packet carried an earlier-session recap. */
    packetHasRecap?: boolean;
  }) {
    const { db, rigRepo, sessionRegistry, eventBus } = this.deps;
    const { node, materials, target } = ctx;
    const notifications: PersistedEvent[] = [];
    const afterCommit: Array<() => void> = [];
    let claimsMoved = 0;
    const event = db.transaction(() => {
      // The seat must be exactly as the switch found it.
      const binding = sessionRegistry.getBindingForNode(node.id);
      if (binding?.tmuxSession !== ctx.sessionName || binding.tmuxPane !== ctx.predecessorPane
        || sessionRegistry.currentOccupantTenure(node.id)?.generationUuid !== ctx.predecessorGeneration
        || (db.prepare("SELECT runtime FROM nodes WHERE id = ?").get(node.id) as { runtime: string } | undefined)?.runtime !== node.runtime) {
        throw new Error("the seat's binding, occupant or runtime changed during the switch");
      }
      const at = this.now().toISOString();
      const spec = materials.resolvedSpec;
      // The plan decides the authored effort: the seat's own when it kept it, else the plan's value. The seat's own choice is read
      // now, within one runtime with no effort given, so a `rig seat set-effort` made while the successor confirmed survives.
      const keepsEffort = materials.settings.effort.source === "kept";
      const keepsChoice = target === node.runtime && ctx.input.effort === undefined;
      db.prepare(`UPDATE nodes SET runtime = ?, model = ?, effort = ?, effort_choice = ?, advisor = ?, codex_config_profile = ?,
        ${spec ? "resolved_spec_name = ?, resolved_spec_version = ?, resolved_spec_hash = ?, restore_policy = ?," : ""}
        occupant_lifecycle = 'active', continuity_outcome = 'fresh', handover_result = 'complete', previous_occupant = ?, handover_at = ? WHERE id = ?`)
        .run(target, materials.settings.model.value, keepsEffort ? node.effort ?? null : materials.settings.effort.value,
          keepsChoice ? readSeatEffort(db, node.id)?.choice ?? null : null, materials.settings.advisor.value, materials.settings.codexConfigProfile.value,
          ...(spec ? [spec.name, spec.version, spec.hash, spec.restorePolicy] : []), ctx.sessionName, at, node.id);
      // What the agent is for follows the spec just resolved, set or cleared with its name, version and hash.
      if (spec) rigRepo.setNodeAgentSummary(node.id, spec.agentSummary);
      db.prepare("UPDATE nodes SET account_home = ?, claude_token_ref = CASE WHEN ? THEN ? ELSE claude_token_ref END WHERE id = ?")
        .run(ctx.input.accountHome ?? null, ctx.input.accountHome !== undefined || node.accountHome || (target !== node.runtime && (target === "pi" || node.runtime === "pi" || target === "omp" || node.runtime === "omp" || target === "omp-tui" || node.runtime === "omp-tui")) ? 1 : 0,
          ctx.input.accountToken ? JSON.stringify(ctx.input.accountToken) : null, node.id);
      // A kept choice stays as the seat's record has it, with who chose it and why; an explicit one, or none, is written as before.
      if (ctx.plan.permission.source !== "kept") new NativePermissionStore(db).write(node.id, ctx.selection, ctx.input.requestedBy?.trim() || ctx.sessionName, ctx.input.reason);
      // One explicit Codex choice: the switch's mode replaces the seat's envelope here, and the event says so. A kept mode isn't a
      // new choice, so it leaves any envelope alone, including one recorded while the successor waited to confirm.
      const replaced = target === "codex" && ctx.selection && ctx.plan.permission.source !== "kept" ? clearCodexMemberPermissions(db, node.id) : undefined;
      db.prepare(`INSERT OR REPLACE INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)`)
        .run(node.id, JSON.stringify(materials.plan.entries.map(savedProjectionEntry)),
          JSON.stringify(materials.files), JSON.stringify(materials.actions), target);
      // The successor's own guidance destination rides with its context, as a start records it, so a restore looks for its
      // blocks where it put them: never the predecessor's pin, which named where the old occupant's blocks went. A Claude
      // destination the rig's setting still names is recorded as null (follow the setting).
      const guidanceFile = !ctx.successorGuidance ? null : target === "claude-code"
        ? claudeContextGuidanceFile(node.cwd ?? ".", ctx.successorGuidance?.claudeManagedBlockFile, rigRepo.getRigClaudeManagedBlockFile(node.rigId))
        : ctx.successorGuidance?.guidanceFile ?? null;
      if (guidanceFile) db.prepare("UPDATE node_startup_context SET guidance_file = ? WHERE node_id = ?").run(guidanceFile, node.id);
      db.prepare("UPDATE sessions SET status = 'superseded' WHERE node_id = ? AND status NOT IN ('superseded', 'detached', 'exited')").run(node.id);
      db.prepare("UPDATE bindings SET tmux_pane = ?, tmux_window = NULL, updated_at = datetime('now') WHERE node_id = ?").run(ctx.successorPane, node.id);
      // Before the registration below activates it: a psmux rename gave the successor's pane a new address.
      if (ctx.activityGrantId) new ActivityGrantStore(db).movePendingPane(ctx.activityGrantId, ctx.stagedPane, ctx.successorPane);
      // That address was the predecessor's, and the seat's identity record of it is of the predecessor's process.
      new SeatIdentityStore(db).forgetPane(node.id, ctx.successorPane);
      const successor = sessionRegistry.registerClaimedSession(node.id, ctx.sessionName, "handover", ctx.successorGeneration);
      if (sessionRegistry.currentOccupantTenure(node.id)?.generationUuid !== ctx.successorGeneration) throw new Error("the successor's generation couldn't be recorded");
      db.prepare("UPDATE sessions SET origin = 'launched' WHERE id = ?").run(successor.id);
      // A new runtime is a fresh native session (migration 210). A commit comes only after the successor confirmed the
      // handover packet it was asked to read, so a recap in that packet was consumed.
      sessionRegistry.setContinuity(successor.id, "fresh");
      sessionRegistry.setRecap(successor.id, ctx.packetHasRecap ? "consumed" : "none");
      // A successor on a community harness keeps that fact on its session, as a fresh launch and a restore both record it:
      // without it a relaunch or restore can't resolve the harness, and switching back is refused.
      if (isCommunityHarnessRuntime(target)) {
        const found = loadCommunityHarnessPreset(target);
        sessionRegistry.recordCommunityHarnessSelection(successor.id, target,
          found.ok ? (found.preset.protocol === "pi-rpc" ? "pi-rpc" : found.preset.runner) : undefined, found.ok ? found.preset.activityHooks : undefined);
        if (ctx.launchResultFile) sessionRegistry.recordLaunchResultFile(successor.id, ctx.launchResultFile);
      }
      // The successor was launched in the seat's saved folder (stageSuccessor's node.cwd).
      sessionRegistry.recordLaunchedCwd(successor.id, node.cwd);
      const hooked = db.prepare("SELECT successor_resume_type, successor_resume_token FROM seat_runtime_switches WHERE id = ?").get(ctx.id) as { successor_resume_type: string | null; successor_resume_token: string | null };
      // A Pi RPC hook reports the preset's plain runtime and native id, not its launcher-proven session-file pair.
      // Only a hook already naming this community target can replace that launcher's resume.
      const hookedToken = isCommunityHarnessRuntime(target) && hooked.successor_resume_type !== `community:${target}`
        ? null : hooked.successor_resume_token;
      const nativeId = hookedToken ?? ctx.launchResume?.token;
      const nativeType = hookedToken ? hooked.successor_resume_type : ctx.launchResume?.type;
      if (nativeId) {
        // A community harness's launcher reports `community:<name>`; that type is the preset's own, not a built-in's, so it is
        // accepted here when it names this target. The built-in validator still decides every built-in token.
        const communityToken = isCommunityHarnessRuntime(target) && nativeType === `community:${target}` && usableCommunityNativeRef(nativeId)
          ? { ok: true as const, resumeType: `community:${target}`, token: nativeId } : null;
        const token = communityToken ?? (isCommunityHarnessRuntime(target) ? null : validateResumeToken(target, nativeId));
        if (token?.ok) sessionRegistry.updateResumeToken(successor.id, token.resumeType, token.token, hookedToken ? "hook" : "scrape");
      }
      // #4551: a launcher that names its conversation at its first prompt (the handover) may have written its record after
      // the launch wait but before the confirmation. Read that attempt now, so the snapshot below carries it.
      if (ctx.launchResultFile) {
        const late = readLaunchResult(launchAttemptAt(ctx.launchResultFile), target);
        if (late.ok) sessionRegistry.fillLauncherReportedToken(successor.id, `community:${target}`, late.nativeRef);
      }
      const observations = new AppliedLaunchObservationStore(db);
      observations.invalidateGeneration(ctx.predecessorGeneration);
      if (ctx.appliedLaunch) observations.recordGeneration(ctx.successorGeneration, ctx.appliedLaunch);
      // The claims stay with the seat: moved to the successor before ordinary invalidation could release them.
      claimsMoved = this.deps.queueRepo?.transferClaimsByGeneration(ctx.predecessorGeneration, ctx.successorGeneration,
        `moved: the seat's runtime switch ${ctx.id} (${node.runtime} → ${target}) committed; the claim is the successor's`, ctx.sessionName) ?? 0;
      this.deps.occupantInvalidator?.invalidateRetiringOccupant({ retiringSessionName: ctx.sessionName, successorSessionName: ctx.sessionName,
        retiringGeneration: ctx.predecessorGeneration });
      db.prepare("UPDATE discovered_sessions SET status = 'vanished', claimed_node_id = NULL WHERE claimed_node_id = ?").run(node.id);
      const discovered = this.deps.discoveryRepo.upsertDiscoveredSession({ tmuxSession: ctx.sessionName, tmuxPane: ctx.successorPane, cwd: node.cwd!,
        // The hint column records the runtime name as text, as a handover records a seat's; a community harness's name goes in as is.
        runtimeHint: target as RuntimeHint, confidence: "high" });
      this.deps.discoveryRepo.markClaimed(discovered.id, node.id);
      db.prepare(`UPDATE seat_runtime_switches SET phase = 'committed', committed_at = ?, updated_at = ? WHERE id = ? AND phase = 'confirmed'`).run(at, at, ctx.id);
      if ((db.prepare("SELECT committed_at FROM seat_runtime_switches WHERE id = ?").get(ctx.id) as { committed_at: string | null }).committed_at !== at) {
        throw new Error("the switch record changed during the commit");
      }
      // The newest default restore describes the committed target, even if the daemon stops right after this.
      new SnapshotCapture({ db, rigRepo, sessionRegistry, eventBus, snapshotRepo: new SnapshotRepository(db), checkpointStore: new CheckpointStore(db) })
        .captureSnapshot(node.rigId, "runtime-switch", { deferNotify: (persisted) => notifications.push(persisted) });
      return eventBus.persistWithinTransaction({ type: "seat.runtime_changed", rigId: node.rigId, nodeId: node.id, switchId: ctx.id, from: node.runtime!, to: target,
        reason: ctx.input.reason, requestedBy: ctx.input.requestedBy ?? null, generation: ctx.successorGeneration, previousGeneration: ctx.predecessorGeneration,
        settings: { ...materials.settings }, dropped: ctx.plan.dropped, permissionSelection: ctx.selection ? ctx.selection.mode : "inherit", claimsMoved,
        ...(replaced !== undefined ? { replaced: { codexPermissions: replaced } } : {}) });
    })();
    return { event, notifications, claimsMoved, afterCommit };
  }

  /** The successor's composer, as startup reads it; null when it can't be read. */
  private async readComposer(session: string): Promise<string | null> {
    try { return await this.deps.tmuxAdapter.capturePaneContent(session, STARTUP_SUBMIT_CAPTURE_LINES); } catch { return null; }
  }

  /** Whether Claude took the handover, read from the conversation it saves under `id` once it takes a prompt: true when it's
   *  there; false when its projects folder reads and the conversation isn't in it; null when neither can be said (no id, or
   *  a record that can't be read). */
  private handoverTaken(home: string | undefined, id: string | undefined): () => boolean | null {
    const conversation = id?.trim();
    return () => {
      if (!home || !conversation) return null;
      const found = findNativeRecord(home, "claude-code", conversation);
      if (found === "unknown") return null;
      if (found !== "absent") return true;
      try { return fs.statSync(nodePath.join(home, "projects")).isDirectory() ? false : null; } catch { return null; }
    };
  }

  /** Startup's check after its Enter: tmux accepting Enter doesn't prove Claude submitted the paste. A box still holding
   *  the handover (handoverStaged) gets the guarded Enter. An empty box can be a paste not drawn yet whose Enter was lost, so the
   *  confirmation wait looks at it again (each poll for startup's STARTUP_SUBMIT_EVIDENCE_WAIT_MS, then every few) while it
   *  also watches for the successor's question and confirmation. Nothing is pasted again, and a screen that doesn't hold
   *  the handover gets no key. Observation only: the successor's confirmation stays the evidence. */
  private async submitStagedHandover(session: string, text: string,
    handover: { taken: () => boolean | null; retriesLeft: number; pastedAt?: number; questionOpen?: () => boolean }): Promise<void> {
    await this.sleep(200);
    const first = await this.readComposer(session);
    if (!first?.trim()) return;
    await settleOwnStartupPaste(() => this.readComposer(session), first, text, "claude-code", this.sleep);
    await this.enterStagedHandover(session, text, handover);
  }

  /** Whether the successor's input box still holds the handover, unsent: exactly its text, or Claude's collapsed label for
   *  this paste (its newline count) with nothing typed in the terminal since the paste, as the transport owns its own paste
   *  (session-transport's own-leftover rule). Claude Code shows a large paste as that label, so the exact text alone would
   *  never be seen. Without a reading of the terminal's last activity, a label isn't owned. */
  private async handoverStaged(session: string, text: string, handover: { pastedAt?: number }): Promise<boolean> {
    const pane = await this.readComposer(session);
    if (inspectStartupStagedText(pane, text, "claude-code") === "staged") return true;
    // The label with this paste's newline count, or, as startup owns its own paste, Claude's lone collapsed label whatever
    // count it shows (Claude Code 2.1.330 showed a count that didn't match the newlines sent): either only with nothing typed
    // since the paste.
    if (!(startupOwnCollapsedPaste(pane, text, "claude-code") || startupLonePasteLabel(pane, "claude-code")) || handover.pastedAt === undefined
      || typeof this.deps.tmuxAdapter.lastClientActivity !== "function") return false;
    try {
      const last = await this.deps.tmuxAdapter.lastClientActivity(session);
      // tmux reports whole seconds, so activity in the paste's own second counts as after it.
      return last === null || last + 1000 < handover.pastedAt;
    } catch { return false; }
  }

  /** The guarded Enter: while the composer still holds the handover, unsent (handoverStaged), and Claude's record doesn't show
   *  it taken, read again just before each key, and a bare Enter goes in, from the switch's few (STARTUP_SUBMIT_RETRIES in all). */
  private async enterStagedHandover(session: string, text: string,
    handover: { taken: () => boolean | null; retriesLeft: number; pastedAt?: number; questionOpen?: () => boolean }): Promise<void> {
    // Both guards are read again after the awaited screen reads, right before each key: a question or a taken record that
    // arrived during them stops the Enter. An unreadable record (null) doesn't.
    const stop = () => handover.taken() === true || handover.questionOpen?.() === true;
    while (handover.retriesLeft > 0) {
      if (stop()) return;
      if (!await this.handoverStaged(session, text, handover)) return;
      if (stop()) return;
      handover.retriesLeft--;
      if (!(await this.deps.tmuxAdapter.sendKeys(session, ["Enter"])).ok) return;
      await this.sleep(200);
    }
  }

  /** A tmux paste is not proof the OMP composer has received it. */
  private async sendRuntimeInput(session: string, text: string, runtime: string): Promise<{ ok: boolean; message?: string }> {
    let received: PreparedInput | undefined;
    let submitting = false;
    // A recovery can send the activation long after the switch, and an agent that has exited to its shell since would get it
    // as shell commands. When that's seen, nothing is typed and the switch keeps its attention.
    if (runtime !== "terminal" && await verifyAgentExitedToShell({ target: session, tmux: this.deps.tmuxAdapter,
      ...(this.deps.listProcesses ? { listProcesses: this.deps.listProcesses } : {}) })) {
      return { ok: false, message: `the ${runtime} agent in ${session} has exited to its shell, so nothing was typed (the shell would run it as commands)` };
    }
    try {
      if (runtime === "omp-tui") {
        const adapter = this.deps.runtimeAdapters?.["omp-tui"];
        if (!adapter?.prepareInput) throw new Error("OMP input acknowledgement unavailable; no text was sent.");
        received = adapter.prepareInput(session, text);
      }
      const pasted = await this.deps.tmuxAdapter.sendText(session, text);
      if (!pasted.ok) return pasted;
      if (received) await received();
      else await this.sleep(200);
      submitting = true;
      return await this.deps.tmuxAdapter.sendKeys(session, ["Enter"]);
    } catch (error) {
      return { ok: false, message: `${(error as Error).message} ${submitting ? "Submission was not confirmed" : "Enter was withheld"}; inspect staged input before retrying.` };
    } finally { received?.cancel?.(); }
  }

  /** After the commit: retire the predecessor (in the staging session), carry the successor's runtime on the seat's
   *  session, and tell the successor it holds the seat. Idempotent enough for recovery to call again. */
  private async finishCommitted(row: Pick<SwitchRow, "id" | "node_id" | "canonical_session" | "staging_session" | "to_runtime" | "from_runtime" | "successor_generation">): Promise<{ ok: true } | { ok: false; message: string }> {
    const { db, tmuxAdapter: tmux } = this.deps;
    const problems: string[] = [];
    // The psmux successor took its launch environment with it. Copying
    // the former seat's folder from staging would undo that.
    const folderWarning = tmux instanceof PsmuxAdapter && tmux.isNativeWindows ? undefined : await this.successorFolderEnvNote(row);
    const retired = await this.retireStaging(row.staging_session, row.node_id, "Predecessor", row.from_runtime);
    if (!retired.ok) problems.push(`the ${row.from_runtime} predecessor couldn't be retired (${retired.message})`);
    const env = await tmux.setRuntimeSwitchEnvironment(row.canonical_session, row.to_runtime, row.successor_generation);
    if (!env.ok) problems.push(`the seat's session environment couldn't be updated (${env.message})`);
    tmux.finishLaunchBinding(row.staging_session);
    if (retired.ok) {
      // Held messages are never replayed, so the activation tells the successor of them, as a started seat is told (#2431).
      const held = heldMessagesNotice(db, row.node_id, row.canonical_session);
      const text = `OpenRig: runtime switch ${row.id} committed. You now hold ${row.canonical_session} on ${row.to_runtime}; the ${row.from_runtime} occupant has retired. Carry on from the handover: the seat's queue rows and claims are yours.${held ? ` ${held}` : ""}`;
      const entered = await this.sendRuntimeInput(row.canonical_session, text, row.to_runtime);
      if (!entered.ok) problems.push(`the activation message couldn't be delivered (${entered.message})`);
    }
    const at = this.now().toISOString();
    if (problems.length === 0) {
      db.prepare("UPDATE seat_runtime_switches SET phase = 'finished', outcome = ?, attention = NULL, updated_at = ? WHERE id = ? AND committed_at IS NOT NULL")
        .run(`committed: the seat runs ${row.to_runtime}; the ${row.from_runtime} predecessor retired${folderWarning ? `. ${folderWarning}` : ""}`, at, row.id);
      return { ok: true };
    }
    // The folder note rides along without being a problem: a recovery may skip that step once the staging session is gone.
    const message = `${problems.join("; ")}.${folderWarning ? ` ${folderWarning}` : ""}`;
    db.prepare("UPDATE seat_runtime_switches SET attention = ?, updated_at = ? WHERE id = ?").run(message, at, row.id);
    return { ok: false, message };
  }

  /** #3870: copy the successor's seat-folder values to the seat's session, and return the note the finish reports, if any.
   *  Runs before the staging session is retired, so its values can still be read. A copy that worked is recorded in the
   *  row's outcome until the finish replaces it, so a later finish that finds the staging session gone (a recovery) knows
   *  it was done. When it's gone, the note is the failure an earlier attempt noted in the attention, nothing after a
   *  recorded copy, and otherwise that the copy couldn't be confirmed: the predecessor may have exited, taking the staging
   *  session with it, before any finish ran (the daemon was down). Never a refusal or a hold. */
  private async successorFolderEnvNote(row: Pick<SwitchRow, "id" | "canonical_session" | "staging_session">): Promise<string | undefined> {
    const db = this.deps.db;
    const folder = await this.recordSuccessorFolderEnv(row);
    if (folder.ran) {
      db.prepare("UPDATE seat_runtime_switches SET outcome = ?, updated_at = ? WHERE id = ?")
        .run(folder.warning ? null : SEAT_FOLDER_ENV_COPIED, this.now().toISOString(), row.id);
      return folder.warning;
    }
    const earlier = db.prepare("SELECT attention, outcome FROM seat_runtime_switches WHERE id = ?").get(row.id) as
      { attention: string | null; outcome: string | null } | undefined;
    const noted = seatFolderEnvWarningIn(earlier?.attention);
    if (noted) return noted;
    if (earlier?.outcome === SEAT_FOLDER_ENV_COPIED) return undefined;
    return `Could not confirm that tmux session "${row.canonical_session}" holds the successor's seat-folder values: the staging `
      + "session was already gone. A later restart in place or a new pane in that session may start with an earlier launch's folder.";
  }

  /** The seat's session takes the successor's seat-folder values, so a later bare respawn (a Codex restart in place) or a
   *  new pane there doesn't start from the predecessor's folder. The values are the ones the staging launch used, read
   *  from the staging session, whose environment its launch set (it holds the predecessor's pane only after the
   *  exchange). A name the successor didn't get is unset. `ran` is false when the staging session is gone. */
  private async recordSuccessorFolderEnv(row: Pick<SwitchRow, "canonical_session" | "staging_session">): Promise<{ ran: boolean; warning?: string }> {
    const tmux = this.deps.tmuxAdapter;
    const probe = await tmux.probeSession(row.staging_session).catch(() => ({ state: "unknown" as const }));
    if (probe.state === "absent") return { ran: false };
    const values: Record<string, string | undefined> = {};
    try {
      for (const name of SEAT_FOLDER_ENV_NAMES) values[name] = await tmux.getSessionEnv(row.staging_session, name);
    } catch {
      return { ran: true, warning: seatFolderEnvWarning(row.canonical_session, SEAT_FOLDER_ENV_NAMES) };
    }
    return { ran: true, warning: seatFolderEnvWarning(row.canonical_session, await recordSeatFolderEnvInSession(tmux, row.canonical_session, values)) };
  }

  /** Terminate and remove a staging session this switch created (holding either the uncommitted successor or, after the
   *  exchange, the predecessor). Requires the seat's lifecycle lease and the staging session's custody. `runtime` is its
   *  occupant's, so a Claude Code or Codex occupant exits through its own shutdown first (#3901). */
  private async retireStaging(stagingSession: string, _nodeId: string, label: string, runtime: string): Promise<{ ok: true } | { ok: false; message: string }> {
    const tmux = this.deps.tmuxAdapter;
    const probe = await tmux.probeSession(stagingSession).catch(() => ({ state: "unknown" as const }));
    if (probe.state === "absent") return { ok: true };
    if (probe.state !== "present") return { ok: false, message: "the staging session's presence couldn't be established" };
    const terminated = await terminatePaneInPlace(tmux, stagingSession, { pollMs: 100, timeoutMs: 3000, sleep: this.sleep }, label, stagingSession, { runtime });
    if (!terminated.ok) return { ok: false, message: terminated.message };
    const removed = await tmux.killSession(stagingSession);
    if (!removed.ok && removed.code !== "session_not_found") return { ok: false, message: removed.message };
    return { ok: true };
  }

  /**
   * Finish an interrupted switch from its durable record, under the seat's lifecycle lease. Before its commit the
   * predecessor holds the seat: an exchanged pane is put back and the staged successor retired. After it the successor
   * holds the seat: the predecessor is retired and the successor told; custody never goes back. Where the panes don't
   * match the record, nothing is touched and the record says why (status shows it).
   */
  async recover(nodeId: string): Promise<{ ok: true; outcome: string; switchId: string | null } | { ok: false; code: string; message: string; switchId?: string }> {
    const guard = this.deps.tmuxAdapter.deliveryGuard;
    if (guard && !guard.ownsLifecycle(nodeId)) {
      try { return await guard.lifecycle([nodeId], () => this.recover(nodeId)); }
      catch (error) { return { ok: false, code: (error as { code?: string }).code ?? "runtime_switch_pending", message: (error as Error).message }; }
    }
    const row = this.openSwitch(nodeId);
    if (!row) return { ok: true, outcome: "No runtime switch needs recovery.", switchId: null };
    const { db, tmuxAdapter: tmux } = this.deps;
    if (!row.committed_at) {
      const grants = new ActivityGrantStore(db);
      // The durable operation owns this unique reservation. Capture/revoke its exact pending IDs before awaits;
      // active predecessor authority and other reservations are outside this recovery.
      const pending = grants.pendingForGeneration(nodeId, row.successor_generation);
      for (const grant of pending) grants.revoke({ grantId: grant.grantId }, "interrupted_cutover_abandoned");
    }
    const at = () => this.now().toISOString();
    const stuck = (problem: string) => {
      // #3870: a folder note an earlier finish left stays, since a later finish may no longer be able to redo that update.
      const folderNote = seatFolderEnvWarningIn(row.attention);
      const message = folderNote && !problem.includes(folderNote) ? `${problem} ${folderNote}` : problem;
      db.prepare("UPDATE seat_runtime_switches SET attention = ?, updated_at = ? WHERE id = ?").run(message, at(), row.id);
      return { ok: false as const, code: "runtime_switch_pending", message, switchId: row.id };
    };
    /** Settles an uncommitted switch: `occupant` says who holds the seat. */
    const abandon = async (occupant: string, successorGone: boolean) => {
      const retired = await this.retireStaging(row.staging_session, nodeId, "Uncommitted successor", row.to_runtime);
      if (!retired.ok) return stuck(`The staged successor couldn't be retired: ${retired.message}`);
      tmux.finishLaunchBinding(row.staging_session);
      // An abandoned switch keeps why it stopped; recovery only settles the successor it couldn't retire then.
      const outcome = row.phase === "abandoned" ? `${row.outcome ?? "abandoned before commit"} The staged ${row.to_runtime} successor was retired at recovery.`
        : `interrupted before commit: ${occupant}; the staged ${row.to_runtime} successor ${successorGone ? "was already gone" : "was retired"}`;
      db.prepare("UPDATE seat_runtime_switches SET phase = 'abandoned', outcome = ?, attention = NULL, updated_at = ? WHERE id = ?").run(outcome, at(), row.id);
      if (this.deps.queueRepo) withdrawStagedSuccessorAsks(db, this.deps.queueRepo, nodeId, row.successor_generation, `Moving ${row.canonical_session} to ${row.to_runtime} (switch ${row.id}) was ${outcome}`);
      return { ok: true as const, outcome, switchId: row.id };
    };
    const native = tmux instanceof PsmuxAdapter && tmux.isNativeWindows ? tmux : null;
    let committedPane = row.successor_pane;
    if (native && row.successor_pane && (row.phase === "confirmed" || row.committed_at)) {
      const settled = await native.arrangeSwitch({ node: nodeId, canonical: row.canonical_session, staging: row.staging_session,
        oldGeneration: row.predecessor_generation, nextGeneration: row.successor_generation,
        oldPane: row.predecessor_pane, nextPane: row.successor_pane }, row.committed_at ? "finish" : "rollback");
      if (!settled.ok) {
        if (row.committed_at) return stuck(settled.message);
        // Before commit, with neither temporary session left (a restart took them, say), there is no rename to undo.
        // psmux numbers each server's panes from %1, so pane checks can't tell sessions apart here: the seat's occupant
        // generation decides. With no session there, or another occupant's, the switch settles and its holds go; with
        // the successor's, or one that can't be read, it stays for recovery. A rename psmux answered before making it
        // may still land: the sessions are read after its wait, while the holds remain.
        await native.awaitSwitchRenames(row.staging_session);
        const state = (name: string) => tmux.probeSession(name).then((probe) => probe.state, () => "unknown");
        const [seat, ...left] = await Promise.all([row.canonical_session, row.staging_session, parkingName(row.staging_session)].map(state));
        const generation = seat === "present"
          ? await tmux.getSessionEnv(row.canonical_session, "OPENRIG_OCCUPANT_GENERATION").catch(() => undefined) : undefined;
        if (left.some((s) => s !== "absent") || (seat !== "absent" && (!generation || generation === row.successor_generation)))
          return stuck(settled.message);
        const released = await native.releaseSwitchHolds(row.staging_session);
        if (!released.ok) return stuck(`The switch's holds on its psmux servers couldn't be released: ${released.message}`);
        return abandon(seat === "absent" ? "no session was found at the seat"
          : generation === row.predecessor_generation ? `the ${row.from_runtime} occupant holds the seat`
          : `the seat's session isn't the ${row.from_runtime} occupant's`, true);
      } else if (row.committed_at) committedPane = settled.pane;
    }
    let canonicalPane: string | null = null;
    let currentPanes: string[] | null = null;
    try {
      const panes = await tmux.listPanes(row.canonical_session);
      currentPanes = panes.map((pane) => pane.id);
      canonicalPane = panes.length === 1 ? panes[0]!.id : null;
    } catch { /* absent or unreadable: decided below */ }
    const staging = await tmux.probeSession(row.staging_session).catch(() => ({ state: "unknown" as const }));
    if (staging.state === "unknown") return stuck("The staging session's presence couldn't be established; nothing was touched.");
    let stagingPane: string | null = null;
    if (staging.state === "present") {
      const panes = await tmux.listPanes(row.staging_session).catch(() => []);
      stagingPane = panes.length === 1 ? panes[0]!.id : null;
      const adopted = stagingPane ? await tmux.adoptRuntimeSwitchStaging({ nodeId, stagingSession: row.staging_session, pane: stagingPane,
        generations: [native && row.committed_at ? row.predecessor_generation : row.successor_generation] })
        : { ok: false as const, message: "it doesn't have exactly one pane" };
      if (!adopted.ok) return stuck(`The staging session ${row.staging_session} can't be taken back: ${adopted.message}`);
    }
    if (!row.committed_at) {
      // Before commit: the predecessor holds the seat.
      const exchanged = canonicalPane !== null && canonicalPane === row.successor_pane && stagingPane === row.predecessor_pane;
      // Past its deadline with no staging session, the staged successor is gone unless a pane in any of the seat's
      // windows is it. If every window can't be read, each of the current window's panes still counts.
      const pastDeadline = staging.state === "absent" && this.now().getTime() >= Date.parse(row.deadline_at);
      let seatPanes: string[] | null = null;
      if (pastDeadline) {
        try { seatPanes = (await tmux.listPanes(row.canonical_session, true)).map((pane) => pane.id); }
        catch { /* unreadable: no evidence of the successor */ }
      }
      const successorPresent = pastDeadline && await this.successorAtSeat(row, seatPanes ?? currentPanes);
      const successorGone = pastDeadline && !successorPresent;
      if (exchanged) {
        const back = await tmux.swapRuntimeSwitchPanes({ nodeId, stagingSession: row.staging_session, canonicalSession: row.canonical_session,
          canonicalPane: row.successor_pane!, stagedPane: row.predecessor_pane });
        if (!back.ok) return stuck(`The panes couldn't be exchanged back: ${back.message}`);
      } else if (canonicalPane !== row.predecessor_pane && !successorGone) {
        if (canonicalPane !== null && canonicalPane === row.successor_pane) {
          return stuck(`The seat's pane (${canonicalPane}) is the staged successor's, but the switch wasn't committed; nothing was touched.`);
        }
        return stuck(`The seat's pane (${canonicalPane ?? "none"}) is neither the predecessor's nor the successor's; nothing was touched.`);
      } else if (successorPresent) {
        // The predecessor's pane is current, but the successor is still in another of the seat's windows: it keeps its hold.
        return stuck(`The staged successor's pane (${row.successor_pane}) is still in another window of the seat's session; nothing was touched.`);
      }
      // An unreadable listing settles too (a hold needs positive evidence), and the outcome doesn't claim who holds the seat.
      // An empty listing can also come from an unreachable tmux server, so it says only that no pane was found.
      // Only a pane identified as the predecessor's is named as its occupant.
      const occupant = exchanged || canonicalPane === row.predecessor_pane ? `the ${row.from_runtime} occupant holds the seat`
        : seatPanes === null ? "the seat's current occupant is unknown (its panes couldn't be read)"
        : seatPanes.length === 0 ? "no pane was found at the seat"
        : seatPanes.length === 1 ? `one pane is at the seat, not identified as the ${row.from_runtime} occupant`
        : "the seat's current occupant is unknown (it has several panes)";
      return abandon(occupant, successorGone);
    }
    // After commit: the successor holds the seat; finish forward.
    if (canonicalPane !== committedPane) {
      return stuck(`The switch committed, but the seat's pane (${canonicalPane ?? "none"}) isn't the successor's; nothing was touched.`);
    }
    const finished = await this.finishCommitted(row);
    if (!finished.ok) return { ok: false, code: "runtime_switch_pending", message: finished.message, switchId: row.id };
    return { ok: true, outcome: `committed: finished; the seat runs ${row.to_runtime}`, switchId: row.id };
  }

  /** Whether one of the seat's panes may be this switch's successor. tmux pane ids are unique for the life of a server and
   *  repeat only after it restarts, so a matching id is the successor unless the server started after the switch was
   *  recorded. A session's own age proves nothing: a surviving pane can be linked or moved into a newer session. When the
   *  start time can't be read, or a restart falls in the switch's own second, a matching id still counts as the successor.
   *  No recorded successor pane matches nothing; an unreadable listing is no evidence of the successor either. */
  private async successorAtSeat(row: SwitchRow, panes: string[] | null): Promise<boolean> {
    if (!row.successor_pane || !panes?.includes(row.successor_pane)) return false;
    let started: number | null = null;
    try { started = await this.deps.tmuxAdapter.serverStartTime(row.canonical_session); }
    catch { /* unread: the recorded id stands */ }
    // tmux dates its start to the second; a start in the switch's own second isn't shown to be later.
    return !(started !== null && started * 1000 >= Math.floor(Date.parse(row.created_at) / 1000) * 1000 + 1000);
  }

  /** Daemon start: finish every interrupted switch, including an abandoned one whose successor wasn't retired. Returns
   *  warnings for the ones that still need attention. */
  async recoverAll(): Promise<string[]> {
    let rows: Array<{ node_id: string; canonical_session: string }> = [];
    try {
      rows = this.deps.db.prepare(`SELECT DISTINCT node_id, canonical_session FROM seat_runtime_switches
        WHERE phase IN ('preparing', 'confirmed', 'committed') OR attention IS NOT NULL`).all() as typeof rows;
    } catch { return []; }
    const warnings: string[] = [];
    const tmux = this.deps.tmuxAdapter;
    if (tmux instanceof PsmuxAdapter && tmux.isNativeWindows)
      await tmux.dropLeakedSwitchHolds().catch(error => { warnings.push(`psmux holds: ${(error as Error).message}`); });
    for (const row of rows) {
      try {
        const result = await this.recover(row.node_id);
        if (!result.ok) warnings.push(`${row.canonical_session}: ${result.message}`);
      } catch (error) { warnings.push(`${row.canonical_session}: ${(error as Error).message}`); }
    }
    return warnings;
  }
}

/** A switch of this seat that committed at or after `since` (a send that waited behind it says the seat moved). */
export function runtimeSwitchCommittedSince(db: Database.Database, session: string, since: string): { id: string; from: string; to: string; committedAt: string } | null {
  try {
    const row = db.prepare(`SELECT id, from_runtime, to_runtime, committed_at FROM seat_runtime_switches
      WHERE canonical_session = ? AND committed_at >= ? ORDER BY committed_at DESC LIMIT 1`).get(session, since) as
      { id: string; from_runtime: string; to_runtime: string; committed_at: string } | undefined;
    return row ? { id: row.id, from: row.from_runtime, to: row.to_runtime, committedAt: row.committed_at } : null;
  } catch { return null; }
}

/** Where a staged successor's question went, as the seat's own questions go: a person's Needs you for a person's address,
 *  otherwise a task for the seat's return route. */
export function askedPlace(askedOf: string): string {
  return isHumanSeatSessionRef(askedOf) ? `in ${askedOf}'s Needs you` : `a task for ${askedOf}`;
}

/** What `rig seat status` shows about a seat's newest runtime switch, whatever its phase, with how it ended; a send to the
 *  seat is held only while it's preparing or confirmed. */
export interface RuntimeSwitchSummary {
  id: string; phase: string; from: string; to: string; committed: boolean; startedAt: string; deadlineAt: string;
  attention: string | null; outcome: string | null;
}

export function runtimeSwitchSummary(db: Database.Database, where: { nodeId: string } | { session: string }): RuntimeSwitchSummary | null {
  try {
    const row = db.prepare(`SELECT id, phase, from_runtime, to_runtime, committed_at, created_at, deadline_at, attention, outcome FROM seat_runtime_switches
      WHERE ${"nodeId" in where ? "node_id" : "canonical_session"} = ?
      ORDER BY created_at DESC LIMIT 1`).get("nodeId" in where ? where.nodeId : where.session) as
      { id: string; phase: string; from_runtime: string; to_runtime: string; committed_at: string | null; created_at: string; deadline_at: string; attention: string | null; outcome: string | null } | undefined;
    return row ? { id: row.id, phase: row.phase, from: row.from_runtime, to: row.to_runtime, committed: !!row.committed_at, startedAt: row.created_at,
      deadlineAt: row.deadline_at, attention: row.attention, outcome: row.outcome } : null;
  } catch { return null; }
}
