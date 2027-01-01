import { readSeatWake } from "./standby-send.js";
import { isRosterReadyNotice } from "./roster-ready-notice.js";
import { heldUsageLimitOf, activityUnderUsageLimit, type HeldUsageLimit } from "./held-usage-limit.js";
import { OPENRIG_SENDER } from "../lib/pane-envelope.js";
import { recordedActivityHooks, recordedRunner, sessionActivityHooksSelect, sessionCommunityRunnerSelect } from "./session-registry.js";
import { configuredAccount } from "./configured-account.js";
import { restoreOutcomesByIntendedNode } from "./restore-topology.js";
import { physicalSessionName } from "./session-registry.js";
import fs from "node:fs";
import type { CaptureObserver, ObservedBinding } from "./capture-observer.js";
import type Database from "better-sqlite3";
import { decodeTime } from "ulid";
import { resolveActiveOccupantRow, resolveActiveSnapshotSession } from "./active-occupant.js";
import { followCurrentSeatSession, type CurrentSeatSessionFollow } from "./rehydrate-eligibility.js";
import { carriesDownSeatResumeSources, SnapshotRepository } from "./snapshot-repository.js";
import type { NodeInventoryEntry, NodeDetailEntry, NodeDetailPeer, NodeDetailEdge, NodeDetailCompactSpec, NodeRestoreOutcome, NodeOriented, NodeLifecycleState, Binding, RestoreResult, NodeRecoveryGuidance, Snapshot, Session, WorkspaceSpec, SeatIdentityVerdict, SeatIdentityVerdictKind, AgentActivity, SeatActivity } from "./types.js";
import { identityVerdictConfirmsSessionMissing, identityVerdictConfirmsExecutorStopped, identityVerdictDownranksRunning,
  identityVerdictNotAnswering } from "./types.js";
import { isShellForeground } from "./shell-classifier.js";
import { resolveSeatEffort } from "./seat-effort.js";
import { SeatIdentityStore } from "./seat-identity-store.js";
import { buildOrientedMap } from "./startup-proof.js";
import { getLatestStartupFailedEvent, readPendingStartupContext } from "./startup-orchestrator.js";
import type { RuntimeAdapter } from "./runtime-adapter.js";
import type { ContextUsageStore } from "./context-usage-store.js";
import type { TranscriptStore } from "./transcript-store.js";
import { isRunnerExit, type AgentActivityStore } from "./agent-activity-store.js";
import { claudeProviderFailureReason, isClaudeRateLimitHook } from "./provider/claude-interruption.js";
import type { SeatActivityService } from "./seat-activity-service.js";
import { deriveDisplayActivity, type ArbitratedSeatState, type EvidenceRungId } from "./activity-taxonomy.js";
import type { TmuxAdapter } from "../adapters/tmux.js";
import { probeSessionActivity, mapPaneState } from "./session-transport.js";
import { isCodexCommandApprovalEvidence } from "./codex-command-approval.js";
import { DEFAULT_STRUCTURAL_STALE_MS, type StructuralObservation } from "./seat-structural-activity-service.js";
import { RigRepository, findLatestUsableSnapshot, findLatestUsableSnapshotsForAllRigs } from "./rig-repository.js";
import { hasCompleteGuidanceBlock, seatGuidanceFile } from "./restore-guidance.js";
import { resolveNodeWorkspace } from "./workspace/workspace-resolver.js";
import { standingWithheldPaste } from "./outbox-handler.js";
import { resolveGuardTarget } from "./seat-delivery-guard.js";
import { deriveCanonicalSessionName } from "./session-name.js";
import {
  buildCodexResumeDisplay,
  buildNativeResumeCommand,
  buildNativeResumeDisplay,
  codexResumeDisplayNotes,
  type CodexResumeDisplayInput,
} from "./native-resume-probe.js";
import { AppliedLaunchObservationStore, type StoredAppliedLaunchObservation } from "./applied-launch-observation-store.js";
import { resolveLaunchOverrideFromFacts, type LaunchOverrideSelectionFact } from "./native-permission-store.js";
import {
  readRegularCustomPolicyFile,
  resolveDisplayedRestorePosture,
  resolvePersistedRestorePosture,
} from "./permission-policy/persisted-restore-posture.js";
import { readFreshOccupantRelations, readReadyFreshLaunchFences } from "./fresh-occupant-relation.js";
import { daemonTmuxAttachCommand, daemonTmuxServerArgs, daemonTmuxServerInfo, tmuxAttachCommand } from "../adapters/tmux-server.js";
import { communityHarnessLabel } from "./community-harness-presets.js";
import { communityHarnessOf, isCommunityHarnessRuntime } from "./built-in-runtimes.js";
import { sessionCommunityHarnessSelect } from "./session-registry.js";
import { claudeMcpArgs, readSeatClaudeMcp, type ClaudeMcp } from "./claude-mcp.js";
import { isLaunchWrapperRuntime, parseStoredLaunchWrapper } from "./launch-wrapper.js";
import { operatorShellWord, shellQuote } from "../adapters/shell-quote.js";
import { readSeatOnDemand, readStandbyStop } from "./seat-standby.js";
import { stopBeforeStart } from "./seat-stop-before-start.js";
import { resolveSeatKind, seatProcessOwner } from "./seat-kinds.js";
import { powershellQuote } from "../adapters/windows-launch.js";
import { providerRecoveryCommand } from "./provider-recovery-command.js";
import { parseClaudeLaunchRecord } from "./claude-launch-record.js";
import { daemonRigCli, SEAT_RIG_NOT_RECORDED, seatRigCliState, type DaemonRigCli, type OpenrigCliPackage, type SeatRigCliState } from "./seat-rig-cli.js";

// -- Row types for SQL results --

interface InventoryRow {
  node_id: string;
  rig_id: string;
  rig_name: string;
  logical_id: string;
  pod_id: string | null;
  pod_namespace: string | null;
  role: string | null;
  runtime: string | null;
  claude_token_ref: string | null;
  has_claude_token_ref: number;
  account_home: string | null;
  model: string | null;
  effort: string | null;
  effort_choice: string | null;
  codex_config_profile: string | null;
  codex_permissions_json: string | null;
  node_permission_policy: string | null;
  node_policy_origin: string | null;
  node_policy_resolved_target: string | null;
  node_policy_declaring_dir: string | null;
  node_policy_launch_posture: string | null;
  rig_permission_policy: string | null;
  rig_policy_origin: string | null;
  rig_policy_resolved_target: string | null;
  rig_policy_declaring_dir: string | null;
  rig_policy_launch_posture: string | null;
  rig_non_interruptive: number | null;
  claude_mcp: ClaudeMcp | null;
  launch_wrapper: string | null;
  keep_alive: number | null;
  keep_alive_attempts: number | null;
  keep_alive_exhausted_at: string | null;
  keep_alive_last_error: string | null;
  keep_alive_last_attempt_at: string | null;
  agent_ref: string | null;
  profile: string | null;
  cwd: string | null;
  restore_policy: string | null;
  resolved_spec_name: string | null;
  resolved_spec_version: string | null;
  resolved_spec_hash: string | null;
  agent_summary: string | null;
  label: string | null;
  occupant_lifecycle: string | null;
  continuity_outcome: string | null;
  handover_result: string | null;
  previous_occupant: string | null;
  handover_at: string | null;
  // Newest session fields (may be null if no session)
  session_id: string | null;
  session_name: string | null;
  session_created_at: string | null;
  session_status: string | null;
  session_community_harness?: string | null;
  session_community_runner?: number | null;
  session_community_hooks?: string | null;
  /** The newest session's Claude launch record (JSON), read for the rig command its launch gave it. */
  session_claude_launch?: string | null;
  intentionally_stopped: number | null;
  stop_attempt: string | null;
  startup_status: string | null;
  /** The session's origin: launched by OpenRig, or adopted (claimed). */
  session_origin?: string | null;
  resume_type: string | null;
  resume_token: string | null;
  resume_provenance?: string | null;
  resume_last_verified?: string | null;
  resume_last_probe_status?: string | null;
  startup_completed_at: string | null;
  binding_attachment_type: string | null;
  binding_id: string | null;
  binding_tmux_pane: string | null;
  binding_tmux_session: string | null;
}

interface EventRow {
  seq: number;
  rig_id: string;
  node_id: string;
  type: string;
  payload: string;
  created_at: string;
}

interface StartupContextRow {
  node_id: string;
  projection_entries_json: string;
  resolved_files_json: string;
  startup_actions_json: string;
  runtime: string;
}

interface BindingRow {
  id: string;
  node_id: string;
  attachment_type: string | null;
  tmux_session: string | null;
  tmux_window: string | null;
  tmux_pane: string | null;
  external_session_name: string | null;
  cmux_workspace: string | null;
  cmux_surface: string | null;
  updated_at: string;
}

// -- Helpers --

function readCustomPolicyCached(
  target: string,
  cache: Map<string, string | null>,
): string {
  if (cache.has(target)) {
    const cached = cache.get(target)!;
    if (cached === null) throw new Error(`Cached unreadable custom policy target: ${target}`);
    return cached;
  }
  try {
    const content = readRegularCustomPolicyFile(target);
    cache.set(target, content);
    return content;
  } catch (error) {
    cache.set(target, null);
    throw error;
  }
}

function resolveBasePolicyPosture(
  row: InventoryRow,
  customPolicyCache: Map<string, string | null>,
): { posture: "floor" | "full_bypass" | "auto"; emptySavedPosture: boolean } {
  const snapshot = {
    nodeOrigin: row.node_policy_origin,
    nodeLaunchPosture: row.node_policy_launch_posture,
    nodeResolvedTarget: row.node_policy_resolved_target,
    nodeDeclaringDir: row.node_policy_declaring_dir,
    nodeRef: row.node_permission_policy,
    rigOrigin: row.rig_policy_origin,
    rigLaunchPosture: row.rig_policy_launch_posture,
    rigResolvedTarget: row.rig_policy_resolved_target,
    rigDeclaringDir: row.rig_policy_declaring_dir,
    rigRef: row.rig_permission_policy,
  };
  const readFile = (target: string) => readCustomPolicyCached(target, customPolicyCache);
  const posture = resolveDisplayedRestorePosture(snapshot, { readFile });
  const raw = row.node_policy_launch_posture === "" || row.rig_policy_launch_posture === ""
    ? resolvePersistedRestorePosture({
        getNodeProvenance: () =>
          snapshot.nodeOrigin != null && snapshot.nodeLaunchPosture != null
            ? {
                origin: snapshot.nodeOrigin,
                launchPosture: snapshot.nodeLaunchPosture,
                resolvedTarget: snapshot.nodeResolvedTarget,
                declaringDir: snapshot.nodeDeclaringDir,
                nodeRef: snapshot.nodeRef,
              }
            : null,
        getFallbackRigRef: () => snapshot.rigRef,
        getRigProvenance: () =>
          snapshot.rigOrigin != null && snapshot.rigLaunchPosture != null
            ? {
                origin: snapshot.rigOrigin,
                launchPosture: snapshot.rigLaunchPosture,
                resolvedTarget: snapshot.rigResolvedTarget,
                declaringDir: snapshot.rigDeclaringDir,
                rigRef: snapshot.rigRef,
              }
            : null,
        readFile,
      })
    : posture;
  return { posture, emptySavedPosture: raw === "" };
}

type PermissionSelectionsLookup =
  | { state: "available"; byNodeId: Map<string, { runtime: string; mode: string; actor?: string; reason?: string }> }
  | { state: "unavailable"; error: unknown };

type CodexResumeResolution =
  | { ok: true; input: CodexResumeDisplayInput }
  | { ok: false; diagnostic: string };

function resolveCodexResumeResolution(
  row: InventoryRow,
  recordedLaunch: StoredAppliedLaunchObservation | undefined,
  permissionSelections: PermissionSelectionsLookup,
  customPolicyCache: Map<string, string | null>,
  launchWrapper?: readonly string[] | null,
): CodexResumeResolution {
  const selection: LaunchOverrideSelectionFact = permissionSelections.state === "unavailable"
    ? permissionSelections
    : { state: "available", value: permissionSelections.byNodeId.get(row.node_id) ?? null };
  let override: ReturnType<typeof resolveLaunchOverrideFromFacts>;
  try {
    override = resolveLaunchOverrideFromFacts({
      nodeId: row.node_id,
      logicalId: row.logical_id,
      runtime: "codex",
      selection,
      codexPermissionsJson: row.codex_permissions_json,
      launchDefaultMetadata: {
        rigName: row.rig_name,
        memberPolicy: row.node_permission_policy,
        rigPolicy: row.rig_permission_policy,
        codexProfile: row.codex_config_profile,
      },
    });
  } catch (error) {
    return { ok: false, diagnostic: `Permission selection: ${(error as Error).message}` };
  }
  const basePosture = override.codexPermissions || override.launchPosture
    ? undefined
    : resolveBasePolicyPosture(row, customPolicyCache);
  return {
    ok: true,
    input: {
      codexConfigProfile: row.codex_config_profile,
      codexDaemonOptOut: recordedLaunch?.daemonOptOut,
      codexPermissions: override.codexPermissions,
      resolvedPosture: override.codexPermissions
        ? "floor"
        : (override.launchPosture ?? basePosture!.posture),
      ...(basePosture?.emptySavedPosture ? { emptySavedPosture: true } : {}),
      nonInterruptive: row.rig_non_interruptive === 1,
      kernelAuthority: override.kernelAuthority === true,
      teamPermissionDefault: override.teamPermissionDefault === true,
      recordedLaunch: recordedLaunch ?? null,
      ...(launchWrapper && launchWrapper.length > 0 ? { launchWrapper } : {}),
    },
  };
}

function readPermissionSelectionsMap(db: Database.Database): PermissionSelectionsLookup {
  try {
    const rows = db.prepare("SELECT node_id, runtime, mode, actor, reason FROM node_permission_selections").all() as Array<{
      node_id: string;
      runtime: string;
      mode: string;
      actor: string;
      reason: string;
    }>;
    return {
      state: "available",
      byNodeId: new Map(rows.map((row) => [row.node_id, { runtime: row.runtime, mode: row.mode, actor: row.actor, reason: row.reason }])),
    };
  } catch (error) {
    return { state: "unavailable", error };
  }
}

const CODEX_DAEMON_CHOICE_NOT_RECORDED = "Not recorded whether this seat's last managed launch used --no-daemon. If `codex --help` lists --no-daemon, "
  + "add it right after `codex`, as the managed launch does.";

function recoveryDirectoryCommand(cwd: string): string {
  return process.platform === "win32" ? `Set-Location -LiteralPath ${powershellQuote(cwd)}` : `cd ${operatorShellWord(cwd)}`;
}

function computeRecoveryGuidance(input: {
  runtime: string | null;
  resumeToken: string | null;
  cwd: string | null;
  sessionName: string | null;
  codexConfigProfile?: string | null;
  /** Codex: the current generation's recorded daemon choice; undefined when none was recorded. */
  codexDaemonOptOut?: boolean;
  codexResolution?: CodexResumeResolution;
  claudeMcp?: ClaudeMcp;
}): NodeRecoveryGuidance | null {
  const { runtime, resumeToken, cwd, sessionName, codexConfigProfile, codexDaemonOptOut, codexResolution, claudeMcp } = input;

  if (runtime === "claude-code") {
    const commands: string[] = [];
    const notes: string[] = [];

    if (resumeToken) {
      const cmd = buildNativeResumeCommand(runtime, resumeToken, sessionName, undefined, undefined, claudeMcp);
      if (cmd) commands.push(cmd);
    }
    if (cwd) {
      commands.push(recoveryDirectoryCommand(cwd));
    }
    commands.push(["claude --resume", ...claudeMcpArgs(claudeMcp).map(shellQuote)].join(" "));

    if (sessionName) {
      notes.push(`Look for session name: ${sessionName}`);
    }
    notes.push("Choose the full conversation option, not summary.");

    return {
      summary: resumeToken
        ? "Try native Claude resume first, then fall back to the workspace-local picker if needed."
        : "No stored Claude resume token. Use the workspace-local Claude picker fallback.",
      commands: commands.map(command => providerRecoveryCommand(command)!),
      notes,
    };
  }

  if (runtime === "codex") {
    if (codexResolution && !codexResolution.ok) {
      return {
        summary: `Cannot derive Codex resume command — ${codexResolution.diagnostic}`,
        commands: [],
        notes: [codexResolution.diagnostic],
      };
    }
    const commands: string[] = [];
    const notes: string[] = [];
    const codexDisplay = codexResolution?.input;
    const displayInput: CodexResumeDisplayInput = {
      ...codexDisplay,
      codexConfigProfile: codexDisplay?.codexConfigProfile !== undefined ? codexDisplay.codexConfigProfile : codexConfigProfile,
      codexDaemonOptOut: codexDisplay?.codexDaemonOptOut !== undefined ? codexDisplay.codexDaemonOptOut : codexDaemonOptOut,
    };
    const effectiveDaemonChoice = displayInput.codexDaemonOptOut ?? displayInput.recordedLaunch?.daemonOptOut;
    const primaryDisplay = resumeToken
      ? buildCodexResumeDisplay(resumeToken, displayInput)
      : buildCodexResumeDisplay("", displayInput, { useLast: true });

    if (resumeToken) {
      commands.push(primaryDisplay.command);
    }
    if (cwd) {
      commands.push(recoveryDirectoryCommand(cwd));
    }
    if (!resumeToken) {
      commands.push(primaryDisplay.command);
    }

    if (primaryDisplay.label) {
      notes.push(primaryDisplay.label);
    }
    notes.push("Use workspace and recent prompt text to identify the right conversation.");
    if (displayInput.codexConfigProfile) {
      notes.push(`Preserve Codex config profile: ${displayInput.codexConfigProfile}`);
    }
    if (sessionName) {
      notes.push(`If the identity anchor was captured, the picker may include: ${sessionName}`);
    }
    if (effectiveDaemonChoice === undefined) {
      notes.push(CODEX_DAEMON_CHOICE_NOT_RECORDED);
    }
    notes.push(...codexResumeDisplayNotes(displayInput));

    return {
      summary: resumeToken
        ? `Try native Codex resume first (${primaryDisplay.command}).`
        : `No stored Codex resume token. Try ${primaryDisplay.command} from the seat workspace.`,
      commands: commands.map(command => providerRecoveryCommand(command)!),
      notes,
    };
  }

  return null;
}

function deriveNodeKind(runtime: string | null): "agent" | "infrastructure" {
  return runtime === "terminal" ? "infrastructure" : "agent";
}

/** NodeInventoryEntry.agentLiveness, from the applicable stored verdict: a running agent seat whose current identity check saw
 *  a shell in the foreground and didn't verify its agent. Undefined otherwise, and while its startup is still pending: a launch
 *  marks the session running on its default shell before the agent starts there. */
function deriveAgentLiveness(
  runtime: string | null, sessionStatus: string | null, startupStatus: NodeInventoryEntry["startupStatus"],
  verdict: SeatIdentityVerdict | null, adopted = false,
): NodeInventoryEntry["agentLiveness"] {
  const command = verdict?.evidence.observedCommand?.trim().toLowerCase();
  if (!runtime || sessionStatus !== "running" || startupStatus === "pending" || deriveNodeKind(runtime) !== "agent"
    || !verdict || verdict.verdict === "verified" || !command || !isShellForeground(command)) return undefined;
  // The identity poll's two-sample idle-shell proof: the agent exited into its shell.
  if (verdict.reason === "agent_exited_to_shell") {
    // An adopted seat says so: rig seat stop refuses it, so its steps are rig unclaim's.
    return { state: "exited", reason: "agent_exited_to_shell", command: command.replace(/^-/, ""), observedAt: verdict.observedAt,
      ...(adopted ? { adopted: true as const } : {}) };
  }
  return { state: "not_verified", reason: "shell_foreground", command: command.replace(/^-/, ""), observedAt: verdict.observedAt };
}

/**
 * Derives per-node lifecycle state from session/restore truth plus the rig's latest
 * usable snapshot.
 *
 * Priorities (post-L2):
 *   attention_required  — restoreOutcome=failed AND tmux session is alive
 *                         (v0 proxy for the Claude resume-prompt case; revisited in L3).
 *   running             — sessionStatus=running.
 *   recoverable         — non-running session AND the latest usable snapshot has a
 *                         non-null resume token for THIS node.
 *   detached            — anything else (no session, exited, detached without resume token).
 *
 * Permission/IO failures upstream (L1 fail-closed) leave sessionStatus unchanged, so
 * the projection stays honest without misclassifying ambiguous probe failures.
 */
export function deriveNodeLifecycleState(input: {
  sessionStatus: string | null;
  /** Startup attention is live seat state, independent of restore history. */
  startupStatus?: string | null;
  restoreOutcome: NodeRestoreOutcome;
  nodeId: string;
  usableSnapshot: Snapshot | null;
  /** OPR.0.4.3.19 — the persisted liveness identity verdict for this node.
   *  A `mismatch`/`pane_missing` verdict down-ranks a `running` session to
   *  `attention_required` (no false-green). `verified`, `tmux_unavailable`,
   *  and an absent verdict leave the projection unchanged. */
  identityVerdict?: SeatIdentityVerdictKind | null;
  /** The verdict's reason: TMUX_NOT_ANSWERING_REASON makes a `running` session read `not_answering`. */
  identityReason?: string | null;
  /** What an explicit relaunch resumes when the snapshot's choice predates the seat's current session
   *  (followCurrentSeatSession), so recoverable says what `rig launch <rig> <seat>` will do. */
  currentSeatSession?: CurrentSeatSessionFollow;
  /** A person acknowledged this occupant's full-restore outcome: it no longer asks for attention (still unrecovered). */
  restoreAcknowledged?: boolean;
}): NodeLifecycleState {
  // L3: the explicit `attention_required` outcome (Claude resume-selection
  // prompt) and the L2 proxy (failed + alive tmux session) both surface as
  // lifecycleState=attention_required.
  if (
    input.startupStatus === "attention_required"
    || (!input.restoreAcknowledged && (
      input.restoreOutcome === "attention_required"
      || (input.restoreOutcome === "failed" && input.sessionStatus === "running")))
  ) {
    return "attention_required";
  }
  if (input.sessionStatus === "running") {
    // OPR.0.4.3.19 — a `running` session projects `running` ONLY when its
    // pane process identity is verified (or not-yet-observed). An explicit
    // mismatch/pane-missing verdict down-ranks to attention_required so a
    // dead/orphaned/squatted pane never surfaces as healthy green.
    if (identityVerdictDownranksRunning(input.identityVerdict)) return "attention_required";
    // Its tmux server doesn't answer: recorded running, but nothing can reach it now. Not stopped either.
    if (identityVerdictNotAnswering({ reason: input.identityReason })) return "not_answering";
    return "running";
  }
  if (input.currentSeatSession?.kind === "resume") return "recoverable";
  if (input.currentSeatSession?.kind === "decide") return "detached";
  if (input.usableSnapshot) {
    // OPR.0.5.7.1 — recoverability follows the RESOLVED occupant (the same
    // four-way ladder execution consumes), never the first matching row: a
    // token on a historical row the restore would refuse must not render
    // recoverable.
    const resolution = resolveActiveOccupantRow(
      input.usableSnapshot.data.sessions ?? [],
      input.usableSnapshot.data.activeSessionIdByNode,
      input.nodeId,
    );
    if (
      resolution.kind === "resolved"
      && typeof resolution.session.resumeToken === "string"
      && resolution.session.resumeToken.length > 0
    ) {
      return "recoverable";
    }
  }
  return "detached";
}

/**
 * Project occupant lifecycle using a verdict already gated to the current binding.
 * Confirmed session absence suppresses stored active state without rewriting it.
 */
function deriveOccupantLifecycle(
  row: InventoryRow,
  identityVerdict: SeatIdentityVerdict | null,
): NodeInventoryEntry["occupantLifecycle"] {
  if (row.occupant_lifecycle === "active" && identityVerdictConfirmsExecutorStopped(identityVerdict)) {
    return "unknown";
  }
  if (row.occupant_lifecycle) {
    return row.occupant_lifecycle as NodeInventoryEntry["occupantLifecycle"];
  }
  // OPR.0.4.3.19 — the derived `active` occupant requires a verified (or
  // not-yet-observed) pane identity, mirroring the lifecycleState gate.
  if (row.session_status === "running" && !identityVerdictDownranksRunning(identityVerdict?.verdict)) {
    return "active";
  }
  return "unknown";
}

/** NodeInventoryEntry.conversationUnverified (#4443). The context monitor promotes a Codex seat's startup to ready from its
 *  pane alone, which reads the runtime, not the conversation. The receipt is the session's own record that its start
 *  couldn't prove the requested conversation (unprovenResumeFailure). Only proof of that conversation ordered after it
 *  clears it: a strict reconcile of this occupant's restore recorded after it while the session still holds that token,
 *  or a later `resumable` stamp for that token from a reader of live state. A node's stored continuity label is a
 *  historical fact with no order against this failure, so it doesn't count.
 *  A start that records whether its resume was only unproven (`resumeUnproven`) decides it, for any runtime and before
 *  the monitor's promotion: true is unverified, false (a proven other conversation, or a gate) never is. A start recorded
 *  before that field keeps the Codex-only, promoted-to-ready rule. */
function deriveConversationUnverified(
  db: Database.Database,
  row: Pick<InventoryRow, "runtime" | "node_id" | "session_id" | "resume_token" | "resume_last_verified" | "resume_last_probe_status">,
  sessionStatus: string | null,
  startupStatus: string | null,
  restore: RestoreProjection | undefined,
): NodeInventoryEntry["conversationUnverified"] {
  if (sessionStatus !== "running" || !row.session_id) return undefined;
  const failed = unprovenResumeFailure(db, row.node_id, row.session_id);
  if (!failed || failed.marked === false) return undefined;
  if (failed.marked === undefined && (row.runtime !== "codex" || startupStatus !== "ready")) return undefined;
  const requested = failed.requestedResumeToken;
  if (restore && !restore.retiredOccupant && restore.resumedRuntime === row.runtime && (restore.reconciledSeq ?? 0) > failed.seq
    && row.resume_token?.trim() === requested) return undefined;
  if (restore && !restore.retiredOccupant && (restore.laterProofSeq ?? 0) > failed.seq && row.resume_token?.trim() === requested) return undefined;
  // A marked unproven resume clears only by a proof bound to the launch's own process (the reconciliations above), so this label
  // and the restore outcome agree. The bare later stamp clears only a start recorded before that mark.
  if (failed.marked === undefined && laterResumableStamp(db, row, row.session_id, requested, failed.createdAt)) return undefined;
  return { since: sqliteUtcToIso(failed.createdAt), detail: failed.error ?? "" };
}

/** The current session's own record that its start couldn't prove the conversation it was asked to resume: its newest
 *  `node.startup_failed` at the harness launch (where the resume itself is checked) that requested a token. A Codex
 *  resume launch succeeds only with that proof, so a failure at a later step doesn't count. The harness launches once per
 *  session, so a later `node.startup_ready` for it (a completed continue, or a readiness promotion) proves nothing and
 *  doesn't end the receipt. */
function unprovenResumeFailure(db: Database.Database, nodeId: string, sessionId: string):
  { requestedResumeToken: string; error?: string; createdAt: string; seq: number; marked?: boolean } | undefined {
  const row = db.prepare(
    "SELECT payload, created_at, seq FROM events WHERE node_id = ? AND type = 'node.startup_failed' AND json_extract(payload, '$.sessionId') = ? AND json_extract(payload, '$.stage') = 'harness_launch' ORDER BY seq DESC LIMIT 1",
  ).get(nodeId, sessionId) as { payload: string; created_at: string; seq: number } | undefined;
  if (!row) return undefined;
  try {
    const event = JSON.parse(row.payload) as { requestedResumeToken?: unknown; error?: unknown; resumeUnproven?: unknown };
    const requested = typeof event.requestedResumeToken === "string" ? event.requestedResumeToken.trim() : "";
    if (!requested) return undefined;
    return { requestedResumeToken: requested, ...(typeof event.error === "string" ? { error: event.error } : {}), createdAt: row.created_at, seq: row.seq,
      ...(typeof event.resumeUnproven === "boolean" ? { marked: event.resumeUnproven } : {}) };
  } catch {
    return undefined;
  }
}

/** Whether the session's `resumable` stamp is later proof of the requested conversation: written after the failure, for the
 *  same token, and not by an operator's token write. `rig seat set-resume-token` stamps the same fields without observing
 *  the process or Codex's records, and records `session.resume_token_set`, so a stamp no later than the session's newest
 *  such event doesn't count. A stamp inside the failure's own second can't be ordered against it either; the next
 *  stamp is later. */
function laterResumableStamp(
  db: Database.Database,
  row: Pick<InventoryRow, "node_id" | "resume_token" | "resume_last_verified" | "resume_last_probe_status">,
  sessionId: string,
  requested: string,
  failedAt: string,
): boolean {
  const stampedAt = row.resume_last_verified;
  if (row.resume_last_probe_status !== "resumable" || !stampedAt || stampedAt <= failedAt || row.resume_token?.trim() !== requested) return false;
  const operatorSet = db.prepare(
    "SELECT created_at FROM events WHERE node_id = ? AND type = 'session.resume_token_set' AND json_extract(payload, '$.sessionId') = ? ORDER BY seq DESC LIMIT 1",
  ).get(row.node_id, sessionId) as { created_at: string } | undefined;
  return !operatorSet || stampedAt > operatorSet.created_at;
}

/** SQLite's datetime('now') text ("YYYY-MM-DD HH:MM:SS", UTC) as ISO; any other text unchanged. */
function sqliteUtcToIso(text: string): string {
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text) ? `${text.replace(" ", "T")}Z` : text;
}

function deriveContinuityOutcome(
  row: InventoryRow,
  restore: RestoreProjection | undefined,
): NodeInventoryEntry["continuityOutcome"] {
  if (row.continuity_outcome) {
    return row.continuity_outcome as NodeInventoryEntry["continuityOutcome"];
  }
  // That restore brought back an earlier occupant's conversation, not this one's.
  if (restore?.retiredOccupant) return null;
  const restoreOutcome = restore?.outcome ?? "n-a";
  if (restoreOutcome === "n-a") return null;
  // Acknowledgment and responsiveness clear attention, not conversation lineage.
  // Only the winning reconciliation's bound strict proof can infer a resume.
  // Explicit stored outcomes above remain historical facts, not fresh probes.
  if (restoreOutcome === "attention_required") return null;
  if (restoreOutcome === "operator_recovered") {
    return restore?.resumedRuntime === row.runtime ? "resumed" : null;
  }
  // OPR.0.3.4.2: a deliberate fresh-prime IS fresh continuity; awaiting-decision
  // means zero session, so no continuity outcome exists — null (the
  // restoreOutcome field carries the distinct term).
  if (restoreOutcome === "fresh-primed") return "fresh";
  if (restoreOutcome === "awaiting-decision") return null;
  return restoreOutcome;
}

interface RestoreProjection {
  outcome: NodeRestoreOutcome;
  /** The seq of a later-proof reconciliation (#4443) of the projected attempt, when that's what settled it. */
  laterProofSeq?: number;
  resumedRuntime?: "claude-code" | "codex" | "pi" | "omp";
  /** With `resumedRuntime`: the sequence of the strict reconcile receipt that set it, so a reader can order it. */
  reconciledSeq?: number;
  /** The attempt started before the node's latest completed handover, so it restored an earlier occupant. */
  retiredOccupant?: true;
  /** A person's acknowledgement of this full-restore attempt's outcome, for the occupant session it names. */
  acknowledgment?: { sessionId: string; attemptId: number; reason: string; unproven: { code: string; detail: string } };
}

function restoreKey(rigId: string, nodeId: string): string {
  return JSON.stringify([rigId, nodeId]);
}

function eventObject(value: unknown): Record<string, any> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, any> : undefined;
}

// One batch for either the selected rig or the fleet. Keep the outcome arm's
// existing partial indexes; exclude the rig-only index for starts (NULL node_id)
// so the node/type index can select them, with a scan fallback if it is absent.
// UNION ALL adds attempt boundaries without a per-node receipt query.
// Ascending seq with overwrites preserves the former newest-node, first-wins
// fold. Evidence is never borrowed
// from an older reconciliation when a newer acknowledgment wins.
function buildRestoreOutcomeMap(db: Database.Database, rigId?: string): Map<string, RestoreProjection> {
  const filter = rigId ? " AND rig_id = ?" : "";
  const startsFilter = rigId ? " AND +rig_id = ?" : "";
  const rows = db.prepare(`
    SELECT type, payload, seq, rig_id, node_id FROM events
      WHERE type IN ('restore.completed', 'restore.subset_completed', 'restore.outcome_reconciled')${filter}
    UNION ALL
    SELECT type, payload, seq, rig_id, node_id FROM events
      WHERE node_id IS NULL AND type = 'restore.started'${startsFilter}
    ORDER BY seq ASC
  `).all(...(rigId ? [rigId, rigId] : [])) as {
    type: string; payload: string; seq: number; rig_id: string; node_id: string | null;
  }[];
  const map = new Map<string, RestoreProjection>();
  // Each entry's attempt, by its start seq; a subset restore records no start.
  // `full` marks a full restore's outcome.
  const attemptOf = new Map<string, { nodeId: string; seq: number; full?: true }>();
  const attempts = new Map<string, {
    seq: number;
    start?: Record<string, any>;
    completed: boolean;
    outcomes: Map<string, string>;
  }>();
  for (const row of rows) {
    let event: Record<string, any> | undefined;
    try { event = eventObject(JSON.parse(row.payload)); } catch { /* Unknown evidence. */ }
    if (row.type === "restore.started") {
      // Even an unreadable new attempt prevents reuse of an earlier receipt.
      attempts.set(row.rig_id, { seq: row.seq, start: event, completed: false, outcomes: new Map() });
      continue;
    }
    const attempt = attempts.get(row.rig_id);
    if (row.type === "restore.completed" && attempt && !attempt.completed) {
      // Match the first completion within this attempt, as the receipt reader
      // does. Missing/corrupt receipts cannot become continuity proof.
      attempt.completed = true;
      const start = attempt.start;
      const result = eventObject(event?.result);
      const roster = start?.intendedRoster ?? result?.intendedRoster ?? result?.nodes;
      if (start?.rigId === row.rig_id && event?.rigId === row.rig_id
        && typeof start?.snapshotId === "string"
        && event?.snapshotId === start.snapshotId && result?.snapshotId === start.snapshotId
        && Array.isArray(result?.nodes) && Array.isArray(roster)) {
        for (const node of restoreOutcomesByIntendedNode(roster, result.nodes).values()) {
          attempt.outcomes.set(node.nodeId, node.status);
        }
      }
    }
    if (!event) continue;
    if (row.type === "restore.outcome_reconciled") {
      if (typeof event.nodeId !== "string") continue;
      const evidence = eventObject(event.evidence);
      const strict = event.rigId === row.rig_id && event.nodeId === row.node_id
        && event.to === "operator_recovered" && (event.from === "failed" || event.from === "attention_required")
        && !!attempt && attempt.seq === event.attemptId && attempt.outcomes.get(event.nodeId) === event.from
        && evidence?.tmux === true && evidence.resumeTokenUsed === true && evidence.paneState === "usable"
        && (evidence.fgProcess === "claude" || evidence.fgProcess === "codex"
          || ((evidence.fgProcess === "pi" || evidence.fgProcess === "omp")
            && evidence.runner?.rpcConfirmed === true && evidence.runner?.identityConfirmed === true));
      // #4443: a later proof of an unproven resume (settleUnprovenResume) is proof of the requested conversation too, for
      // that attempt: it clears "conversation unverified" as a strict reconcile does, whatever second it was recorded in.
      // The proof must name the node's current attempt: the one its outcome is indexed under (a full restore's start, or the
      // subset completion of a single-seat or keep-alive launch). The rig's last full restore stands in only when the node has
      // no attempt of its own yet, so an older full restore never stands in for a newer launch of this node.
      const key = restoreKey(row.rig_id, event.nodeId);
      const nodeAttempt = attemptOf.get(key)?.seq;
      const currentAttempt = nodeAttempt !== undefined && nodeAttempt > 0 ? nodeAttempt : attempt?.seq;
      const laterProof = event.rigId === row.rig_id && event.nodeId === row.node_id && event.to === "resumed"
        && event.from === "attention_required" && evidence?.source === "later_proof" && typeof event.attemptId === "number"
        && currentAttempt === event.attemptId;
      // A later proof that names another attempt than the node's current one is about an older launch: it doesn't replace
      // the current reading, nor the attempt later proofs are matched against.
      if (evidence?.source === "later_proof" && !laterProof) continue;
      map.set(key, {
        outcome: mapStatus(event.to),
        ...(strict ? { resumedRuntime: evidence!.fgProcess === "claude" ? "claude-code" as const : evidence!.fgProcess as "codex" | "pi" | "omp",
          reconciledSeq: row.seq } : {}),
        ...(laterProof ? { laterProofSeq: row.seq } : {}),
      });
      // A zero attemptId names no attempt (every subset clear writes it): it acknowledges the outcome it
      // replaces, so it is as current as that outcome. With nothing replaced, it describes no attempt.
      const scoped = typeof event.attemptId === "number" && event.attemptId > 0;
      attemptOf.set(key, { nodeId: event.nodeId, seq: scoped ? event.attemptId : attemptOf.get(key)?.seq ?? 0 });
      continue;
    }
    if (!Array.isArray(event.result?.nodes)) continue;
    const attemptSeq = row.type === "restore.completed" && attempt ? attempt.seq : row.seq;
    for (const node of [...event.result.nodes].reverse()) {
      if (typeof node?.nodeId === "string") {
        const key = restoreKey(row.rig_id, node.nodeId);
        map.set(key, { outcome: mapStatus(node.status) });
        attemptOf.set(key, { nodeId: node.nodeId, seq: attemptSeq, ...(row.type === "restore.completed" ? { full: true as const } : {}) });
      }
    }
  }
  // A person's acknowledgement of a full restore's attention (clear-attention --reason, when the strict reconciler
  // couldn't settle it) applies to that attempt's outcome only. Only those outcomes look one up: the node's latest,
  // through the node/type index.
  const latestAck = db.prepare(
    "SELECT payload FROM events WHERE node_id = ? AND type = 'restore.outcome_acknowledged' ORDER BY seq DESC LIMIT 1",
  );
  for (const [key, entry] of attemptOf) {
    const projection = map.get(key);
    if (!projection || !entry.full || (projection.outcome !== "failed" && projection.outcome !== "attention_required")) continue;
    const row = latestAck.get(entry.nodeId) as { payload: string } | undefined;
    let ack: Record<string, any> | undefined;
    try { ack = row ? eventObject(JSON.parse(row.payload)) : undefined; } catch { /* Unknown evidence: no acknowledgement. */ }
    if (ack && JSON.stringify([ack.rigId, ack.nodeId]) === key && ack.attemptId === entry.seq && ack.from === projection.outcome
      && typeof ack.sessionId === "string" && typeof ack.reason === "string"
      && typeof ack.unproven?.code === "string" && typeof ack.unproven?.detail === "string") {
      projection.acknowledgment = { sessionId: ack.sessionId, attemptId: entry.seq, reason: ack.reason,
        unproven: { code: ack.unproven.code, detail: ack.unproven.detail } };
    }
  }
  // An attempt that started before the node's ready fresh launch describes the
  // retired occupant: no restore outcome applies to the current one. History
  // is unchanged; a subset completion after the launch stays current.
  const fences = readReadyFreshLaunchFences(db, rigId);
  for (const [key, entry] of attemptOf) {
    const fence = fences.get(entry.nodeId);
    if (fence !== undefined && entry.seq < fence) map.delete(key);
  }
  // A completed handover (a discovered successor included) put a new occupant in the seat. An attempt that started before
  // it keeps its restore outcome, but its conversation isn't the current occupant's. History is unchanged.
  const handovers = readHandoverFences(db, rigId);
  for (const [key, entry] of attemptOf) {
    const fence = handovers.get(entry.nodeId);
    const projection = map.get(key);
    if (projection && fence !== undefined && entry.seq < fence) projection.retiredOccupant = true;
  }
  return map;
}

/** Each node's latest completed handover, by event seq. */
function readHandoverFences(db: Database.Database, rigId?: string): Map<string, number> {
  // Through each node into its own handover events (idx_events_node_type_seq), as the fresh-launch fence reads.
  const rows = db.prepare(`
    SELECT n.id AS nodeId, MAX(e.seq) AS seq FROM nodes n
    CROSS JOIN events e ON e.node_id = n.id AND e.type = 'seat.handover_completed'
    ${rigId ? "WHERE n.rig_id = ?" : ""}
    GROUP BY n.id
  `).all(...(rigId ? [rigId] : [])) as Array<{ nodeId: string; seq: number }>;
  return new Map(rows.map((row) => [row.nodeId, row.seq]));
}

function mapStatus(status: string): NodeRestoreOutcome {
  if (status === "resumed") return "resumed";
  if (status === "failed") return "failed";
  if (status === "rebuilt") return "rebuilt";
  if (status === "fresh") return "fresh";
  if (status === "fresh-primed") return "fresh-primed";
  if (status === "awaiting-decision") return "awaiting-decision";
  if (status === "attention_required") return "attention_required";
  if (status === "operator_recovered") return "operator_recovered";
  if (status === "checkpoint_written") return "rebuilt";
  if (status === "fresh_no_checkpoint") return "fresh";
  return "n-a";
}

function deriveHeldReason(db: Database.Database, rigId: string, nodeId: string, sessionStatus: string | null): string | null {
  // A seat attached from an outside program (rig attach) isn't held back from a launch, as it wasn't while its record read running.
  if (sessionStatus === "running" || sessionStatus === "attached") return null;

  const heldRow = db.prepare(
    "SELECT seq, payload FROM events WHERE node_id = ? AND type = 'node.held' ORDER BY seq DESC LIMIT 1"
  ).get(nodeId) as { seq: number; payload: string } | undefined;
  if (!heldRow) return null;

  // Superseded by a later rig-scoped restore event containing this node.
  // restore.completed/restore.subset_completed are rig-scoped (no top-level nodeId),
  // so query by rig_id and parse payloads for node containment. The first type list
  // is idx_events_restore_rig_seq's own condition, which lets the read use that index
  // instead of every later event of the rig; the second keeps the two types read.
  const laterRestoreRows = db.prepare(
    "SELECT payload FROM events WHERE rig_id = ? AND type IN ('restore.completed', 'restore.subset_completed', 'restore.outcome_reconciled') AND type IN ('restore.completed', 'restore.subset_completed') AND seq > ? ORDER BY seq DESC"
  ).all(rigId, heldRow.seq) as { payload: string }[];
  for (const row of laterRestoreRows) {
    try {
      const event = JSON.parse(row.payload) as { result: { nodes: Array<{ nodeId: string }> } };
      if (event.result?.nodes?.some((n) => n.nodeId === nodeId)) return null;
    } catch { continue; }
  }

  try {
    const parsed = JSON.parse(heldRow.payload) as { reason?: string };
    return parsed.reason ?? null;
  } catch {
    return null;
  }
}

/** SQLite's `YYYY-MM-DD HH:MM:SS` (UTC) as ISO; anything else as given. */
function isoUtc(value: string): string {
  const ms = Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value) ? `${value.replace(" ", "T")}Z` : value);
  return Number.isNaN(ms) ? value : new Date(ms).toISOString();
}

/** A session that has ended (the vocabulary seat-lifecycle-service's clean verb and the watchdog share). */
const ENDED_SESSION_STATUSES = new Set(["superseded", "detached", "exited"]);

/** Whether this session's owed startup can be continued: the continue route's first check (a binding with a tmux session, and Core
 *  holding its startup context for `rig seat continue`), and a session that hasn't ended, which the route's live pane check would
 *  refuse. The route then checks the seat is ready, signed in included. A stop or clean removes the binding and leaves the startup
 *  record as it was, so that record alone isn't enough. Null when no startup is owed; false with the reason Core recorded, or a
 *  plain one. */
function startupContinue(db: Database.Database, row: { node_id: string; session_id: string | null; startup_status: string | null;
  session_status: string | null; binding_tmux_session: string | null }): { startupContinuable: boolean | null; startupContinuableReason?: string } {
  if (!row.session_id || (row.startup_status !== "attention_required" && row.startup_status !== "failed")) return { startupContinuable: null };
  if (!row.binding_tmux_session || ENDED_SESSION_STATUSES.has(row.session_status ?? "")) {
    return { startupContinuable: false, startupContinuableReason: "the seat's session has ended, so its startup can't be continued; launch the seat to start it again" };
  }
  if (readPendingStartupContext(db, row.node_id, row.session_id)) return { startupContinuable: true };
  const event = getLatestStartupFailedEvent(db, row.node_id, row.session_id);
  return { startupContinuable: false, startupContinuableReason: event?.notContinuable
    ?? (event ? "this start didn't keep its startup context for continuing" : "this session has no startup failure of its own on record") };
}

function getLatestError(db: Database.Database, rigId: string, nodeId: string): string | null {
  const row = db.prepare(
    "SELECT payload FROM events WHERE rig_id = ? AND node_id = ? AND type = 'node.startup_failed' ORDER BY seq DESC LIMIT 1"
  ).get(rigId, nodeId) as { payload: string } | undefined;

  if (!row) return null;

  try {
    const event = JSON.parse(row.payload) as { error?: string };
    return event.error ?? null;
  } catch {
    return null;
  }
}

/**
 * Map persisted projection entries to the installedResources shape.
 * The startup-orchestrator persists: { category, effectiveId, sourceSpec, sourcePath, resourcePath, absolutePath, mergeStrategy, target }
 * We normalize to: { id, category, targetPath }
 */
function mapProjectionEntries(
  entries: unknown[],
  guidance?: { file: string | null; content: string | null },
): NodeDetailEntry["installedResources"] {
  return entries.map((e: unknown) => {
    const entry = e as Record<string, string>;
    if (entry.category === "guidance") {
      // The runtime decides the file a guidance block goes into; a spec's `target` is only declared. An installed path
      // is shown only while that file holds the block, never inferred from the declaration.
      const id = entry.effectiveId ?? entry.id ?? "";
      const installed = entry.mergeStrategy === "managed_block" && guidance?.file && guidance.content !== null
        && hasCompleteGuidanceBlock(guidance.content, id);
      return {
        id,
        category: "guidance",
        targetPath: installed ? guidance!.file! : "",
        ...(entry.target ? { declaredTarget: entry.target } : {}),
        ...(guidance?.file ? { effectiveTarget: guidance.file } : {}),
      };
    }
    return {
      id: entry.effectiveId ?? entry.id ?? "",
      category: entry.category ?? "",
      targetPath: entry.target ?? entry.targetPath ?? "",
    };
  });
}

/**
 * OPR.0.4.3.19 rev1-r2 B1 — gate a durable identity verdict to the CURRENT
 * binding. The verdict table is keyed only by node_id, so on rebind/relaunch
 * (same node_id, new session + new pane) the stored verdict describes a pane
 * that is no longer bound. Serving it for the new pane opens a false-green
 * window (a stale `verified` suppresses the down-rank a fresh squat/orphan
 * should trigger; a stale `mismatch` would down-rank a healthy new pane).
 *
 * Same-name/same-pane handovers also replace the occupant. The observation
 * must belong to the latest registration and follow the recorded handover.
 * observedAt is captured before the reconciler's async probes, so a sweep
 * that finishes after cutover still carries its predecessor observation time.
 * Otherwise return null — the projection treats it as ABSENT (fail-open: a
 * running seat is left unchanged, never down-ranked). This keeps the rev1-r1
 * fail-open discipline: turning a stale verdict into ABSENT never down-ranks;
 * only a matching mismatch/pane_missing does.
 */
function applicableVerdict(
  verdict: SeatIdentityVerdict | null,
  row: Pick<InventoryRow, "session_id" | "session_name" | "session_created_at" | "binding_tmux_pane" | "handover_at">,
): SeatIdentityVerdict | null {
  if (!verdict) return null;
  if (verdict.sessionName !== row.session_name) return null;
  if (verdict.evidence.registeredPane !== row.binding_tmux_pane) return null;
  const observedAt = Date.parse(verdict.observedAt);
  if (!Number.isFinite(observedAt)) return null;
  // SQLite's datetime('now') is UTC but omits the timezone suffix.
  const utcTime = (value: string) => Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value)
    ? `${value.replace(" ", "T")}Z` : value);
  if (row.session_created_at && !(observedAt >= utcTime(row.session_created_at))) return null;
  // Registry session IDs are ULIDs; retain their millisecond precision when
  // two registrations share SQLite's one-second created_at timestamp.
  if (row.session_id && /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i.test(row.session_id)
    && observedAt <= decodeTime(row.session_id)) return null;
  // Equal-millisecond observations cannot establish which occupant was read.
  if (row.handover_at && !(observedAt > utcTime(row.handover_at))) return null;
  return verdict;
}

/** Read only identity evidence applicable to this session, binding and occupant. Unknown stays null. */
function currentIdentityVerdict(db: Database.Database, nodeId: string): SeatIdentityVerdict | null {
  try {
    const row = db.prepare(`
      SELECT n.handover_at, s.id AS session_id, s.session_name, s.created_at AS session_created_at, b.tmux_pane AS binding_tmux_pane
        FROM nodes n
        LEFT JOIN sessions s ON s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1)
        LEFT JOIN bindings b ON b.node_id = n.id
       WHERE n.id = ?
    `).get(nodeId) as Pick<InventoryRow, "session_id" | "session_name" | "session_created_at" | "binding_tmux_pane" | "handover_at"> | undefined;
    return row ? applicableVerdict(new SeatIdentityStore(db).getForNode(nodeId), row) : null;
  } catch {
    return null;
  }
}

export function nodeSessionConfirmedMissing(db: Database.Database, nodeId: string): boolean {
  return identityVerdictConfirmsSessionMissing(currentIdentityVerdict(db, nodeId));
}

/** Current positive stopped-executor evidence, without conflating a retained pane with a missing session. */
export function nodeExecutorStoppedReason(db: Database.Database, nodeId: string): "session_missing" | "pane_exited" | null {
  const verdict = currentIdentityVerdict(db, nodeId);
  return identityVerdictConfirmsSessionMissing(verdict) ? "session_missing" : verdict?.reason === "pane_exited" ? "pane_exited" : null;
}

export function nodeExecutorConfirmedStopped(db: Database.Database, nodeId: string): boolean {
  return nodeExecutorStoppedReason(db, nodeId) !== null;
}

// -- Public API --

function projectRigInventoryItems(db: Database.Database, rigId: string, nodeId?: string): ProjectedNodeInventoryItem[] {
  // Resolve the rig's latest usable snapshot once for the whole projection so per-node
  // recoverability checks share the same source of truth without N extra queries.
  const usableSnapshot = findLatestUsableSnapshot(db, rigId);
  // PL-007: rig's typed workspace block (if declared) loaded once per
  // projection so per-node kind resolution shares one parse.
  const workspaceSpec = readRigWorkspaceJson(db, rigId);
  // OPR.0.4.3.19: the persisted per-node liveness identity verdicts, read once
  // per projection (cheap indexed read, defensive to a missing table). Gates
  // the running/active green derivations below.
  const identityVerdicts = new SeatIdentityStore(db).getForRig(rigId);
  // FS-1 W1.3 S1/S2 — the per-node restore-outcome + oriented reads built ONCE
  // for the rig (was a query per node inside the rows.map). rig-scoped restore
  // map = the prior WHERE rig_id=? filter; oriented history follows the rig's nodes.
  const restoreOutcomes = buildRestoreOutcomeMap(db, rigId);
  const orienteds = buildOrientedMap(db, rigId);
  const currentLaunchObservations = new AppliedLaunchObservationStore(db).readCurrentObservations();
  const permissionSelections = readPermissionSelectionsMap(db);
  const customPolicyCache = new Map<string, string | null>();
  const launchSnapshotByRig = new Map<string, Snapshot | null>();
  const freshOccupantRelationsByRig = new Map<string, Record<string, string | null>>();
  const seatRig: SeatRigBuildContext = { packages: new Map() };

  const rows = nodeId === undefined
    ? queryInventoryRows(db, rigId)
    : runInventoryRowQuery(db, "WHERE n.rig_id = ? AND n.id = ?", "n.created_at", [rigId, nodeId]);

  return rows.map((row) =>
    buildInventoryItem(db, row, {
      usableSnapshot,
      workspaceSpec,
      identityVerdicts,
      restoreOutcomes,
      orienteds,
      currentLaunchObservations,
      permissionSelections,
      customPolicyCache,
      launchSnapshotByRig,
      freshOccupantRelationsByRig,
      seatRig,
    }),
  );
}

/**
 * Get the canonical node inventory for a rig.
 * Single source of truth consumed by CLI, UI, and MCP.
 */
export function getNodeInventory(db: Database.Database, rigId: string): NodeInventoryEntry[] {
  return projectRigInventoryItems(db, rigId).map((item) => item.entry);
}

/** Project a seat whose node identity is already known, using the same rig context as the inventory. */
export function getNodeInventoryEntry(db: Database.Database, rigId: string, nodeId: string): NodeInventoryEntry | undefined {
  return projectRigInventoryItems(db, rigId, nodeId)[0]?.entry;
}

/**
 * FS-1 W1.2 — the shared inventory-row query. Extracted verbatim from the prior
 * inline `getNodeInventory` SELECT so the single-rig and all-rigs paths run the
 * IDENTICAL query.
 *   - `rigId` given → one rig (`WHERE n.rig_id = ?`, `ORDER BY n.created_at`) —
 *     byte-identical to the prior per-rig read.
 *   - `rigId` omitted → ALL rigs in one pass (no WHERE; `ORDER BY n.rig_id,
 *     n.created_at` so JS grouping preserves each rig's `created_at` order,
 *     matching the per-rig ordering exactly).
 * The latest-session subquery (`s2.node_id = n.id ORDER BY id DESC LIMIT 1`)
 * rides the W1.1 index (051, idx_sessions_node_created_id).
 */
interface InventorySchemaCacheEntry {
  schemaVersion: number;
  nodeColumns: Set<string>;
  rigColumns: Set<string>;
  keepAliveBudget: boolean;
  hasSessionStopAttempt: boolean;
  hasSessionClaudeLaunch: boolean;
}

const inventorySchemaCache = new WeakMap<Database.Database, InventorySchemaCacheEntry>();

function getInventorySchemaFlags(db: Database.Database): InventorySchemaCacheEntry {
  const schemaVersion = Number(db.pragma("schema_version", { simple: true }) ?? 0);
  const cached = inventorySchemaCache.get(db);
  if (cached && cached.schemaVersion === schemaVersion) return cached;
  const nodeColumns = new Set(db.prepare("PRAGMA table_info(nodes)").all()
    .map((row) => (row as { name?: string }).name)
    .filter((name): name is string => typeof name === "string"));
  const rigColumns = new Set(db.prepare("PRAGMA table_info(rigs)").all()
    .map((row) => (row as { name?: string }).name)
    .filter((name): name is string => typeof name === "string"));
  const keepAliveBudget = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'node_keep_alive_budget'").get();
  const sessionColumns = db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name?: string }>;
  const hasSessionStopAttempt = sessionColumns.some((column) => column.name === "stop_attempt");
  const hasSessionClaudeLaunch = sessionColumns.some((column) => column.name === "claude_launch");
  const entry = { schemaVersion, nodeColumns, rigColumns, keepAliveBudget, hasSessionStopAttempt, hasSessionClaudeLaunch };
  inventorySchemaCache.set(db, entry);
  return entry;
}

function runInventoryRowQuery(db: Database.Database, whereClause: string, orderClause: string, params: readonly string[]): InventoryRow[] {
  // Join nodes with newest session (max ULID = max session.id string comparison)
  // and the rig name
  // Older databases predate some node columns. Select NULL for a missing one so
  // the projection keeps its pre-column behaviour instead of failing the read.
  const { nodeColumns, rigColumns, keepAliveBudget, hasSessionStopAttempt, hasSessionClaudeLaunch } = getInventorySchemaFlags(db);
  const nodeColumnOrNull = (name: string) => nodeColumns.has(name) ? `n.${name}` : "NULL";
  const rigColumnOrNull = (name: string) => rigColumns.has(name) ? `r.${name}` : "NULL";
  const codexConfigProfileSelect = nodeColumnOrNull("codex_config_profile");
  const keepAliveColumn = (name: string) => keepAliveBudget ? `kb.${name}` : "NULL";
  const sessionStopAttemptSelect = hasSessionStopAttempt ? "s.stop_attempt" : "NULL";
  const stmt = db.prepare(`
    SELECT
      n.id as node_id,
      n.rig_id,
      r.name as rig_name,
      n.logical_id,
      n.pod_id,
      p.namespace as pod_namespace,
      n.role,
      n.runtime,
      ${nodeColumnOrNull("claude_token_ref")} as claude_token_ref,
      ${nodeColumns.has("claude_token_ref") ? 1 : 0} as has_claude_token_ref,
      ${nodeColumnOrNull("account_home")} as account_home,
      n.model,
      ${nodeColumnOrNull("effort")} as effort,
      ${nodeColumnOrNull("effort_choice")} as effort_choice,
      ${codexConfigProfileSelect} as codex_config_profile,
      ${nodeColumnOrNull("codex_permissions_json")} as codex_permissions_json,
      ${nodeColumnOrNull("permission_policy")} as node_permission_policy,
      ${nodeColumnOrNull("policy_origin")} as node_policy_origin,
      ${nodeColumnOrNull("policy_resolved_target")} as node_policy_resolved_target,
      ${nodeColumnOrNull("policy_declaring_dir")} as node_policy_declaring_dir,
      ${nodeColumnOrNull("policy_launch_posture")} as node_policy_launch_posture,
      ${rigColumnOrNull("permission_policy")} as rig_permission_policy,
      ${rigColumnOrNull("rig_policy_origin")} as rig_policy_origin,
      ${rigColumnOrNull("rig_policy_resolved_target")} as rig_policy_resolved_target,
      ${rigColumnOrNull("rig_policy_declaring_dir")} as rig_policy_declaring_dir,
      ${rigColumnOrNull("rig_policy_launch_posture")} as rig_policy_launch_posture,
      ${rigColumnOrNull("non_interruptive")} as rig_non_interruptive,
      ${nodeColumnOrNull("claude_mcp")} as claude_mcp,
      ${nodeColumnOrNull("launch_wrapper")} as launch_wrapper,
      ${nodeColumnOrNull("keep_alive")} as keep_alive,
      ${keepAliveColumn("attempts")} as keep_alive_attempts,
      ${keepAliveColumn("exhausted_at")} as keep_alive_exhausted_at,
      ${keepAliveColumn("last_error")} as keep_alive_last_error,
      ${keepAliveColumn("last_attempt_at")} as keep_alive_last_attempt_at,
      n.agent_ref,
      n.profile,
      n.cwd,
      n.restore_policy,
      n.resolved_spec_name,
      n.resolved_spec_version,
      n.resolved_spec_hash,
      ${nodeColumnOrNull("agent_summary")} as agent_summary,
      ${nodeColumnOrNull("label")} as label,
      n.occupant_lifecycle,
      n.continuity_outcome,
      n.handover_result,
      n.previous_occupant,
      n.handover_at,
      s.id as session_id,
      s.session_name,
      s.created_at as session_created_at,
      s.status as session_status,
      ${sessionCommunityHarnessSelect(db)} as session_community_harness,
      ${sessionCommunityRunnerSelect(db)} as session_community_runner,
      ${sessionActivityHooksSelect(db)} as session_community_hooks,
      ${hasSessionClaudeLaunch ? "s.claude_launch" : "NULL"} as session_claude_launch,
      s.intentionally_stopped,
      ${sessionStopAttemptSelect} as stop_attempt,
      s.startup_status,
      s.origin as session_origin,
      s.resume_type,
      s.resume_token,
      s.resume_provenance,
      s.resume_last_verified,
      s.resume_last_probe_status,
      s.startup_completed_at,
      b.attachment_type as binding_attachment_type,
      b.id as binding_id,
      b.tmux_pane as binding_tmux_pane,
      b.tmux_session as binding_tmux_session
    FROM nodes n
    JOIN rigs r ON r.id = n.rig_id
    LEFT JOIN pods p ON p.id = n.pod_id
    LEFT JOIN sessions s ON s.node_id = n.id
      AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1)
    LEFT JOIN bindings b ON b.node_id = n.id
    ${keepAliveBudget ? "LEFT JOIN node_keep_alive_budget kb ON kb.node_id = n.id" : ""}
    ${whereClause}
    ORDER BY ${orderClause}
  `);
  return stmt.all(...params) as InventoryRow[];
}

// Single-rig (WHERE n.rig_id=?) or ALL-rigs (no WHERE). Byte-identical SQL/order to
// the prior inline read; existing single-rig callers are unchanged.
function queryInventoryRows(db: Database.Database, rigId?: string): InventoryRow[] {
  return runInventoryRowQuery(
    db,
    rigId ? "WHERE n.rig_id = ?" : "",
    rigId ? "n.created_at" : "n.rig_id, n.created_at",
    rigId ? [rigId] : [],
  );
}

// Scoped to a rig-id SET — every IN value bound as a parameter; per-rig created_at
// order preserved (same ORDER BY as the all-rigs path). Callers guarantee a
// non-empty list (empty set → getNodeInventoryForRigs returns early, no query run).
function queryInventoryRowsForRigs(db: Database.Database, rigIds: readonly string[]): InventoryRow[] {
  const placeholders = rigIds.map(() => "?").join(", ");
  return runInventoryRowQuery(db, `WHERE n.rig_id IN (${placeholders})`, "n.rig_id, n.created_at", rigIds);
}

/** Per-rig setup context an inventory row is built against. FS-1 W1.2: the
 *  single-rig (`getNodeInventory`) and all-rigs (`getNodeInventoryForAllRigs`)
 *  paths both build entries through THIS one function, so their output is
 *  byte-identical by construction — the collapse changes only HOW the context +
 *  rows are fetched (per-rig vs batched), never how an entry is derived. */
interface InventoryBuildContext {
  usableSnapshot: Snapshot | null;
  workspaceSpec: WorkspaceSpec | null;
  identityVerdicts: Map<string, SeatIdentityVerdict>;
  // FS-1 W1.3 S1/S2 — the once-per-rig-batched per-node reads, keyed by node_id.
  // Built ONCE per projection (rig-scoped for single-rig, all-rigs for the
  // batched path) and looked up O(1) here instead of a query per node.
  restoreOutcomes: Map<string, RestoreProjection>;
  orienteds: Map<string, NodeOriented>;
  /** Each node's current recorded launch observation (one read per projection); absent = not recorded. */
  currentLaunchObservations: Map<string, StoredAppliedLaunchObservation>;
  /** Explicit per-seat native permission selections (one read per projection), or table-unavailable state. */
  permissionSelections: PermissionSelectionsLookup;
  /** Per-inventory-build custom-policy target cache so shared targets are probed/read at most once per build. */
  customPolicyCache: Map<string, string | null>;
  /** Per-inventory-build cache of each rig's launch snapshot selection (`findLatestRestoreUsable`), so a rig's stopped
   *  seats share one selection per build instead of each reading and decoding the rig's snapshots again. */
  launchSnapshotByRig: Map<string, Snapshot | null>;
  /** Per-inventory-build cache of each rig's fresh-occupant relation (`readFreshOccupantRelations`), so a rig's stopped
   *  seats share one read per build instead of each reading and parsing the rig's whole fresh-launch history. */
  freshOccupantRelationsByRig: Map<string, Record<string, string | null>>;
  /** Per-inventory-build: the daemon's own rig command, read once when the first running agent seat needs it, and each
   *  CLI's package, read once per build. */
  seatRig: SeatRigBuildContext;
}

interface SeatRigBuildContext {
  daemon?: DaemonRigCli;
  packages: Map<string, OpenrigCliPackage | null>;
}

/** A running agent seat's rig command against the daemon's (seat-rig-cli.ts), from the `rig` its newest session's Claude
 *  launch recorded: a seat link, or the first `rig` on a managed launch's PATH. Only the database and file metadata are
 *  read here, never a process: a seat with no such record (a Codex or Pi seat, or one launched before this was recorded)
 *  reads unknown, and `rig doctor` reads it live. */
function seatRigOf(row: InventoryRow, ctx: SeatRigBuildContext): SeatRigCliState {
  const record = parseClaudeLaunchRecord(row.session_claude_launch);
  const rigCli = record?.rigCli;
  // Nothing to compare: the daemon's own rig isn't read for it.
  if (!record || !rigCli) return { state: "unknown", cause: "not_recorded", why: SEAT_RIG_NOT_RECORDED };
  const daemon = (ctx.daemon ??= daemonRigCli());
  return seatRigCliState({
    seat: { logicalId: row.logical_id, rigName: row.rig_name, runtime: row.runtime },
    launchRig: { rigCli, ...(record.rigVia ? { rigVia: record.rigVia } : {}), ...(record.rigPath ? { rigPath: record.rigPath } : {}) },
    daemonCli: daemon.cli,
    openrigHome: daemon.openrigHome,
    packages: ctx.packages,
  });
}

interface ProjectedNodeInventoryItem {
  entry: NodeInventoryEntry;
  codexResolution?: CodexResumeResolution;
  codexDaemonOptOut?: boolean;
}

/**
 * Build the shared inventory projection from a registration and its rig context.
 * Apply only current-occupant identity evidence and retain stored status alongside
 * effective status so readers can distinguish absence from registration history.
 */
function buildInventoryItem(
  db: Database.Database,
  row: InventoryRow,
  ctx: InventoryBuildContext,
): ProjectedNodeInventoryItem {
  const {
    usableSnapshot,
    workspaceSpec,
    identityVerdicts,
    restoreOutcomes,
    orienteds,
    currentLaunchObservations,
    permissionSelections,
    customPolicyCache,
    launchSnapshotByRig,
    freshOccupantRelationsByRig,
    seatRig: seatRigContext,
  } = ctx;
  const launchWrapper = parseStoredLaunchWrapper(row.launch_wrapper, `Seat ${row.node_id} launch_wrapper`);
  if (launchWrapper && !isLaunchWrapperRuntime(row.runtime)) {
    throw new Error(`Seat ${row.node_id} launch_wrapper: only valid when runtime is "pi", "omp-tui", "codex", "claude-code" or a supported community harness`);
  }
  const effortResolution = resolveSeatEffort({ effort: row.effort, effortChoice: row.effort_choice });
  const recordedLaunch = currentLaunchObservations.get(row.node_id);
  const codexResolution = row.runtime === "codex"
    ? resolveCodexResumeResolution(
      row,
      recordedLaunch,
      permissionSelections,
      customPolicyCache,
      launchWrapper,
    )
    : undefined;
  const resumeDisplay = codexResolution && !codexResolution.ok
    ? { command: null, label: row.resume_token ? codexResolution.diagnostic : null }
    : buildNativeResumeDisplay(
      row.runtime,
      row.resume_token,
      null,
      row.codex_config_profile,
      codexResolution?.input.codexDaemonOptOut,
      row.claude_mcp,
      codexResolution?.input,
      launchWrapper,
    );
  // FS-1 W1.3 S1 — O(1) lookup into the once-per-rig restore-outcome map
  // (byte-identical to the prior per-node deriveRestoreOutcome; "n-a" when a node
  // is referenced by no restore event, matching the prior fall-through).
  const restore = restoreOutcomes.get(restoreKey(row.rig_id, row.node_id));
  const restoreOutcome = restore?.outcome ?? "n-a";
  // An acknowledgement covers the occupant session it named; a newer occupant's attention stands.
  const restoreAcknowledgment = restore?.acknowledgment && restore.acknowledgment.sessionId === row.session_id
    ? restore.acknowledgment : undefined;
  // OPR.0.4.3.19 rev1-r2 B1 — a durable verdict is keyed only by node_id, so
  // after a rebind/relaunch (same node, NEW session + NEW pane) a stale
  // `verified` verdict for the OLD pane would otherwise be served for the new
  // pane until the next 5s reconcile tick, suppressing down-rank and rendering
  // a fresh squat/orphan false-green. Make applicability LOAD-BEARING at read
  // time: a stored verdict applies ONLY when it was computed against the
  // current binding (its sessionName === the latest session AND its
  // registeredPane === the current binding pane). Otherwise treat it as ABSENT
  // (null) — a STALE verdict becomes fail-open (never down-ranks a running
  // seat), it does NOT itself down-rank. Only a MATCHING mismatch/pane_missing
  // verdict down-ranks.
  const identityVerdict = applicableVerdict(identityVerdicts.get(row.node_id) ?? null, row);
  // Keep registry history intact; only an applicable, explicit absence changes
  // the current status. Unavailable tmux and process mismatches are not absence.
  const paneExited = row.session_status === "running" && identityVerdict?.reason === "pane_exited";
  // A seat joined with `rig attach` runs in someone else's program (seat-kinds: no inbound transport, an external process
  // owner), so OpenRig can't see whether it runs: a stored running, or a detached a tmux probe once wrote, isn't its state.
  // It reads attached, with liveness unknown and its own newest queue action as the only evidence.
  const externallyAttached = row.binding_attachment_type != null
    && seatProcessOwner(resolveSeatKind(row.binding_attachment_type)) === "external"
    && (row.session_status === "running" || row.session_status === "detached");
  const sessionStatus = externallyAttached ? "attached" : paneExited ? "exited"
    : row.session_status === "running" && identityVerdictConfirmsSessionMissing(identityVerdict) ? "detached" : row.session_status;
  const startupStatus = paneExited || (sessionStatus === "running" && identityVerdictDownranksRunning(identityVerdict?.verdict))
    ? "attention_required" : row.startup_status as NodeInventoryEntry["startupStatus"];
  // #2940: a keep_alive seat whose recovery ran out waits for a person while it isn't running. A stop (requested or
  // confirmed) is that person's answer: the incident no longer shows, even before the supervisor ends it.
  const keepAliveIncident = row.keep_alive === 1 && row.keep_alive_attempts !== null && row.intentionally_stopped !== 1
    ? { attempts: row.keep_alive_attempts, exhausted: row.keep_alive_exhausted_at !== null,
      lastError: row.keep_alive_last_error, lastAttemptAt: row.keep_alive_last_attempt_at }
    : null;
  // #2940: a stop is confirmed once its request no longer carries the attempt that recorded it (a confirmation clears it;
  // a row recorded before attempts were kept has none), the session reads exited or superseded, and no binding is left.
  const stopConfirmed = row.intentionally_stopped === 1 && row.stop_attempt === null
    && (row.session_status === "exited" || row.session_status === "superseded") && row.binding_id === null;
  // Read only for a seat stopped and exited (as before), and once: the wake below uses the same reading. A schema without
  // the columns it needs never reaches it for a running seat.
  const standby = row.intentionally_stopped === 1 && row.session_status === "exited" ? readStandbyStop(db, row.node_id) : null;
  const standbyStopped = standby !== null;
  // A stop recorded before the seat ever started. A shell still running from a failed start reads running.
  const stoppedBeforeStart = sessionStatus !== "running" ? stopBeforeStart(db, row.node_id) : null;
  const lifecycleState = keepAliveIncident?.exhausted && sessionStatus !== "running" ? "attention_required"
    : externallyAttached && startupStatus !== "attention_required" && restoreOutcome !== "attention_required" ? "unknown" : deriveNodeLifecycleState({
    sessionStatus,
    startupStatus,
    restoreOutcome,
    nodeId: row.node_id,
    usableSnapshot,
    identityVerdict: identityVerdict?.verdict ?? null,
    identityReason: identityVerdict?.reason ?? null,
    currentSeatSession: sessionStatus !== "running"
      ? psCurrentSeatSession(db, row.rig_id, row.node_id, row.runtime, row.restore_policy, usableSnapshot, launchSnapshotByRig, freshOccupantRelationsByRig) : undefined,
    restoreAcknowledged: restoreAcknowledgment !== undefined,
  });
  const agentLiveness = deriveAgentLiveness(row.runtime, sessionStatus, startupStatus, identityVerdict, row.session_origin === "claimed");
  const conversationUnverified = deriveConversationUnverified(db, row, sessionStatus, startupStatus, restore);
  const seatRig = sessionStatus === "running" && deriveNodeKind(row.runtime) === "agent" ? seatRigOf(row, seatRigContext) : undefined;
  // This session's own startup failure, when it's the node's newest startup event: read once, for its stage and its error.
  const ownFailure = (row.startup_status === "attention_required" || row.startup_status === "failed") && row.session_id
    ? getLatestStartupFailedEvent(db, row.node_id, row.session_id) : null;
  const entry: NodeInventoryEntry = {
    nodeId: row.node_id,
    ...(row.runtime === "claude-code" && recordedLaunch?.statusLineDecision
      ? { statusLineDecision: recordedLaunch.statusLineDecision } : {}),
    rigId: row.rig_id,
    rigName: row.rig_name,
    logicalId: row.logical_id,
    podId: row.pod_id,
    podNamespace: row.pod_namespace,
    // OPR.0.4.6.FAC1: the seat-side role dimension (nodes.role,
    // declared in the pod-member spec) — the workflow binding layer's
    // candidate filter. null = role-less (never role-resolved).
    role: row.role,
    canonicalSessionName: row.session_name,
    attachmentType: (row.binding_attachment_type as NodeInventoryEntry["attachmentType"]) ?? null,
    nodeKind: deriveNodeKind(row.runtime),
    runtime: row.runtime,
    configuredAccount: configuredAccount(row.runtime, Boolean(row.has_claude_token_ref), row.claude_token_ref, row.account_home),
    ...(communityHarnessOf(row.session_community_harness, row.runtime) ? { communityHarness: communityHarnessLabel(row.runtime!, undefined, { resumeType: row.resume_type, resumeToken: row.resume_token, resumeProvenance: row.resume_provenance ?? null, runner: recordedRunner(row.session_community_runner), activityHooks: recordedActivityHooks(row.session_community_hooks) }) } : {}),
    ...(launchWrapper ? { launchWrapper } : {}),
    sessionStatus,
    storedSessionStatus: row.session_status,
    ...(externallyAttached ? { externalAttachment: { liveness: "unknown" as const, ...lastOwnQueueAction(db, row.session_name) } } : {}),
    // An explicit down records a failed start's rolled-back session without changing its superseded status.
    intentionallyStopped: stopConfirmed || stoppedBeforeStart !== null,
    ...(stoppedBeforeStart ? { stoppedBeforeFirstStart: stoppedBeforeStart } : {}),
    ...(standbyStopped ? { standbyStopped: true as const } : {}),
    // On demand (its launch recipe says so): it sleeps once its work is done, and new work wakes it.
    ...(readSeatOnDemand(db, row.node_id, row.logical_id) ? { onDemand: true as const } : {}),
    // Wake on a send: a sleeping seat's wake (waking, or failed with its reason) and when it last woke (standby-send.ts).
    ...(standby ? readSeatWake(db, row.node_id, standby) : {}),
    // #2940: a stop recorded but not confirmed yet (the session not yet gone, the daemon lost mid-stop, or a request
    // recorded on a row already exited or superseded that no probe has proven absent: its attempt is still set).
    ...(row.intentionally_stopped === 1 && !stopConfirmed && !standbyStopped ? { stopRequested: true } : {}),
    // #2940: the seat declares keep_alive (absent = off, so other seats' output is unchanged).
    ...(row.keep_alive === 1 ? { keepAlive: true } : {}),
    ...(keepAliveIncident ? { keepAliveIncident } : {}),
    // Match the graph's current-status projection without rewriting the startup
    // result. Applicable mismatch (including ambiguity) or pane_missing overrides it.
    storedStartupStatus: row.startup_status as NodeInventoryEntry["startupStatus"],
    startupStatus,
    restoreOutcome,
    // FS-1 W1.3 S2 — O(1) lookup into the fleet-batched oriented map
    // (byte-identical to the prior per-node deriveOriented; "n-a" when a node has
    // no proof events, matching deriveOriented's no-challenge branch).
    oriented: orienteds.get(row.node_id) ?? "n-a",
    lifecycleState,
    occupantLifecycle: deriveOccupantLifecycle(row, identityVerdict),
    continuityOutcome: deriveContinuityOutcome(row, restore),
    handoverResult: row.handover_result as NodeInventoryEntry["handoverResult"] ?? null,
    previousOccupant: row.previous_occupant,
    handoverAt: row.handover_at,
    ...(row.binding_attachment_type === "tmux" && row.session_name
      ? { tmuxCommand: daemonTmuxAttachCommand() } : {}),
    tmuxAttachCommand: row.binding_attachment_type === "tmux" && row.session_name ? tmuxAttachCommand(row.session_name) : null,
    ...(row.binding_attachment_type === "tmux" && row.session_name && daemonTmuxServerArgs().length
      ? { tmuxServerArgs: [...daemonTmuxServerArgs()] } : {}),
    ...(row.binding_attachment_type === "tmux" && row.session_name && daemonTmuxServerInfo()
      ? { tmuxServerMode: daemonTmuxServerInfo()!.mode } : {}),
    resumeCommand: resumeDisplay?.command ?? null,
    resumeCommandLabel: resumeDisplay?.label ?? null,
    // OPR.0.4.0.26: recoveryGuidance is NOT inlined per node in the LIST
    // payload. It duplicated ~47KB of templated prose across all nodes and
    // no node-list consumer reads it. The full guidance is recomputed on
    // the single-node detail path (getNodeDetail / GET
    // /api/rigs/:rigId/nodes/:logicalId) — relocation, not loss.
    recoveryGuidance: null,
    latestError: row.startup_status === "ready" ? null : getLatestError(db, row.rig_id, row.node_id),
    // The stage of this session's own startup failure, when it is the node's newest startup event: a later launch's
    // attention never inherits an earlier session's stage.
    latestErrorStage: row.startup_status === "attention_required" ? ownFailure?.stage ?? null : null,
    // That failure's error, for a start that failed or ended needing attention: null when this session has none of its own (a
    // restore's check can leave a start needing attention without one), so a reader never shows an earlier start's error as
    // this one's. latestError stays the node's newest recorded error, whichever session wrote it.
    startupError: typeof ownFailure?.error === "string" && ownFailure.error ? ownFailure.error : null,
    sessionStartedAt: row.session_created_at ? isoUtc(row.session_created_at) : null,
    // The effective session status, as reported above: a stored running whose tmux session the identity check found
    // missing reads detached, and an exited pane reads exited, so neither is offered as continuable.
    ...startupContinue(db, { ...row, session_status: sessionStatus }),
    // Extended fields
    model: row.model,
    // Configured launch effort only; an observed level is reported by the
    // seat-effort route, which reads the running process and native transcript.
    effort: effortResolution.effective,
    effortSource: effortResolution.source,
    agentRef: row.agent_ref,
    profile: row.profile,
    codexConfigProfile: row.codex_config_profile,
    resolvedSpecName: row.resolved_spec_name,
    resolvedSpecVersion: row.resolved_spec_version,
    resolvedSpecHash: row.resolved_spec_hash,
    agentSummary: row.agent_summary ?? null,
    label: row.label ?? null,
    cwd: row.cwd,
    restorePolicy: row.restore_policy,
    resumeType: row.resume_type,
    resumeToken: row.resume_token,
    startupCompletedAt: row.startup_completed_at,
    // PL-007 Workspace Primitive — per-node workspace summary derived
    // from cwd against the rig's typed workspace block. null when the
    // rig has no workspace declaration.
    workspace: resolveNodeWorkspace({ spec: workspaceSpec, cwd: row.cwd }),
    // OPR.0.4.3.19 — the liveness identity verdict (third axis). null when
    // never observed; carries evidence on mismatch/missing.
    identityVerdict,
    ...(agentLiveness ? { agentLiveness } : {}),
    ...(conversationUnverified ? { conversationUnverified } : {}),
    ...(restoreAcknowledgment ? { restoreAcknowledgment: { attemptId: restoreAcknowledgment.attemptId,
      reason: restoreAcknowledgment.reason, unproven: restoreAcknowledgment.unproven } } : {}),
    ...(seatRig ? { seatRig } : {}),
    heldReason: deriveHeldReason(db, row.rig_id, row.node_id, sessionStatus),
    ...inputHolds(db, row.node_id, row.session_name),
    ...(row.handover_at ? startedWithoutRequired(db, row.node_id, row.session_id) : {}),
  };
  return {
    entry,
    codexResolution,
    codexDaemonOptOut: recordedLaunch?.daemonOptOut,
  };
}

/** What the seat's input holds while OpenRig's own paste there stands unsubmitted (standingWithheldPaste); nothing otherwise.
 *  Read only for a seat whose typing guard is on, where the draft-aware checks run, so every other seat costs one indexed
 *  lookup; a guard turned off since hides it here, and `rig seat held-messages` still shows it. Only a paste made for the
 *  seat's current occupant and pane, as the guard binds them. */
function inputHolds(db: Database.Database, nodeId: string, sessionName: string | null): { inputHolds?: string } {
  if (!sessionName) return {};
  let current: ReturnType<typeof resolveGuardTarget> = null;
  try {
    if (!db.prepare("SELECT 1 FROM seat_delivery_guards WHERE node_id = ? AND (desired != 0 OR effective != 0)").get(nodeId)) return {};
    current = resolveGuardTarget(db, nodeId);
  } catch { return {}; }
  const standing = standingWithheldPaste(db, nodeId, [sessionName], current);
  return standing ? { inputHolds: standing.notice } : {};
}

/** The explicit relaunch's current-session decision for a seat that isn't running, read from this projection's snapshot
 *  as the launch reads its occupant and carried source. When the newest snapshot names no running occupant (every seat
 *  was down), this projection has none, and the launch's own selection is read instead, once per rig per build. The rig's
 *  fresh-occupant relation is likewise read once per rig per build. */
function psCurrentSeatSession(db: Database.Database, rigId: string, nodeId: string, runtime: string | null,
  restorePolicy: string | null, usable: Snapshot | null, launchSnapshotByRig: Map<string, Snapshot | null>,
  freshOccupantRelationsByRig: Map<string, Record<string, string | null>>): CurrentSeatSessionFollow | undefined {
  if ((restorePolicy ?? "resume_if_possible") !== "resume_if_possible") return undefined;
  try {
    let snapshot = usable;
    if (!snapshot) {
      if (!launchSnapshotByRig.has(rigId)) launchSnapshotByRig.set(rigId, new SnapshotRepository(db).findLatestRestoreUsable(rigId));
      snapshot = launchSnapshotByRig.get(rigId) ?? null;
    }
    if (!snapshot) return undefined;
    const captured = resolveActiveSnapshotSession(snapshot.data, nodeId);
    if (captured.kind === "ambiguous") return undefined;
    const carried = captured.kind === "none" && carriesDownSeatResumeSources(snapshot.kind) ? snapshot.data.periodicResumeSourcesByNode?.[nodeId] : undefined;
    if (carried && carried.nodeId !== nodeId) return undefined; // a contradictory carried source keeps the launch's own decision
    const sessions = db.prepare("SELECT id, node_id AS nodeId, status, resume_type AS resumeType, resume_token AS resumeToken FROM sessions WHERE node_id = ?")
      .all(nodeId) as Session[];
    const source = captured.kind === "resolved" ? captured.session : carried?.nodeId === nodeId ? carried : null;
    let recorded = freshOccupantRelationsByRig.get(rigId);
    if (!recorded) {
      recorded = readFreshOccupantRelations(db, rigId);
      freshOccupantRelationsByRig.set(rigId, recorded);
    }
    return followCurrentSeatSession(db, sessions, rigId, nodeId, source?.id ?? null, runtime, source?.resumeToken, recorded);
  } catch {
    return undefined; // a projection read never fails on this forecast
  }
}

function buildInventoryEntry(
  db: Database.Database,
  row: InventoryRow,
  ctx: InventoryBuildContext,
): NodeInventoryEntry {
  return buildInventoryItem(db, row, ctx).entry;
}

/** #2456: the required startup files the seat's current occupant started without, as its handover recorded them. Only
 *  the handover whose successor session is still the current one counts, so a later launch or handover clears it. Read
 *  only for a seat that has had a handover. */
function startedWithoutRequired(db: Database.Database, nodeId: string, sessionId: string | null): { startedWithoutRequired?: string[] } {
  if (!sessionId) return {};
  const row = db.prepare(
    "SELECT payload FROM events WHERE node_id = ? AND type = 'seat.handover_completed' ORDER BY seq DESC LIMIT 1"
  ).get(nodeId) as { payload: string } | undefined;
  if (!row) return {};
  try {
    const event = JSON.parse(row.payload) as { startedWithoutRequired?: unknown; successorSessionId?: unknown };
    const files = Array.isArray(event.startedWithoutRequired) ? event.startedWithoutRequired.filter((f): f is string => typeof f === "string") : [];
    return event.successorSessionId === sessionId && files.length > 0 ? { startedWithoutRequired: files } : {};
  } catch {
    return {};
  }
}

/** FS-1 W1.2 — all-rigs batched form of `readRigWorkspaceJson`: one query,
 *  `rigId → WorkspaceSpec`. Rigs with no/malformed workspace are absent (callers
 *  default to null — byte-identical to `readRigWorkspaceJson`'s null return). */
function readAllRigWorkspaceJson(db: Database.Database): Map<string, WorkspaceSpec> {
  const out = new Map<string, WorkspaceSpec>();
  try {
    const rows = db.prepare("SELECT id, workspace_json FROM rigs").all() as Array<{ id: string; workspace_json: string | null }>;
    for (const row of rows) {
      if (!row.workspace_json) continue;
      try { out.set(row.id, JSON.parse(row.workspace_json) as WorkspaceSpec); } catch { /* malformed → absent → caller null (matches per-rig) */ }
    }
  } catch { /* column/table absent → empty → caller null (matches per-rig defensive path) */ }
  return out;
}

/**
 * FS-1 W1.2 — the rig-level N+1 collapse. Builds inventory for ALL rigs in a
 * bounded, rig-count-INDEPENDENT set of queries: 3 batched setup reads
 * (snapshots / workspaces / identity verdicts) + 1 all-rigs node SELECT, grouped
 * by rig_id. Every entry is built through the SAME `buildInventoryEntry` that the
 * per-rig `getNodeInventory` uses, so `getNodeInventoryForAllRigs(db).get(rigId)`
 * is byte-identical to `getNodeInventory(db, rigId)` — the collapse changes only
 * HOW the context + rows are fetched (batched vs per-rig), never how an entry is
 * derived. Per-node reads inside `buildInventoryEntry` (`deriveRestoreOutcome`
 * etc.) remain per-node and ride the 047 index — NOT the rig-level N+1 removed here.
 */
// Shared batched builder — the common body of the all-rigs and scoped-rigs paths.
// Builds the fleet setup maps + EXACTLY one fleet startup-orientation
// (buildOrientedMap) and one fleet restore-outcome (buildRestoreOutcomeMap) scan
// ONCE, then builds a NodeInventoryEntry for each PROVIDED row via the SAME
// buildInventoryEntry, grouped by rig_id with per-rig created_at order preserved.
// `rows` decides the scope (all rigs vs a selected rig set); entry derivation is
// identical, so a rig's entries are byte-identical regardless of which caller ran.
function buildInventoryMapFromRows(db: Database.Database, rows: InventoryRow[]): Map<string, NodeInventoryEntry[]> {
  const snapshotByRig = findLatestUsableSnapshotsForAllRigs(db);
  const workspaceByRig = readAllRigWorkspaceJson(db);
  const verdictsByRig = new SeatIdentityStore(db).getForAllRigs();
  // FS-1 W1.3 S1/S2 — the per-node reads built ONCE (O(1) queries, not O(nodes)).
  // Restore map unscoped: a nodeId is referenced only by its own rig's restore
  // events, so each node's value equals the single-rig path.
  const restoreOutcomes = buildRestoreOutcomeMap(db); // one fleet restore-outcome scan
  const orienteds = buildOrientedMap(db);             // one fleet startup-orientation scan
  const currentLaunchObservations = new AppliedLaunchObservationStore(db).readCurrentObservations(); // one launch-fact read
  const permissionSelections = readPermissionSelectionsMap(db);
  const customPolicyCache = new Map<string, string | null>();
  const launchSnapshotByRig = new Map<string, Snapshot | null>();
  const freshOccupantRelationsByRig = new Map<string, Record<string, string | null>>();
  const seatRig: SeatRigBuildContext = { packages: new Map() };
  const out = new Map<string, NodeInventoryEntry[]>();
  for (const row of rows) {
    const entry = buildInventoryEntry(db, row, {
      usableSnapshot: snapshotByRig.get(row.rig_id) ?? null,
      workspaceSpec: workspaceByRig.get(row.rig_id) ?? null,
      identityVerdicts: verdictsByRig.get(row.rig_id) ?? new Map(),
      restoreOutcomes,
      orienteds,
      currentLaunchObservations,
      permissionSelections,
      customPolicyCache,
      launchSnapshotByRig,
      freshOccupantRelationsByRig,
      seatRig,
    });
    let list = out.get(row.rig_id);
    if (!list) { list = []; out.set(row.rig_id, list); }
    list.push(entry);
  }
  return out;
}

export function getNodeInventoryForAllRigs(db: Database.Database): Map<string, NodeInventoryEntry[]> {
  return buildInventoryMapFromRows(db, queryInventoryRows(db));
}

// slice-04 — inventory for a SELECTED set of rigs only (e.g. the rigs a summary
// actually returns), so the per-node fold never widens to rigs the caller excluded
// (e.g. archived). Retains exactly one fleet startup-orientation + one fleet
// restore-outcome scan via the shared builder. Empty set → empty Map, NO scans and
// no invalid `IN ()`. getNodeInventoryForRigs(db, {r}).get(r) is byte-identical to
// the all-rigs path's entry list for r (same rows, same builder).
export function getNodeInventoryForRigs(db: Database.Database, rigIds: ReadonlySet<string>): Map<string, NodeInventoryEntry[]> {
  if (rigIds.size === 0) return new Map();
  return buildInventoryMapFromRows(db, queryInventoryRowsForRigs(db, [...rigIds]));
}

/** PL-007 — read the rig's typed workspace block from `rigs.workspace_json`
 *  defensively. Migration 038 may not yet be applied in older test fixtures
 *  that bypass the canonical migration list, so a missing column returns
 *  null cleanly. */
function readRigWorkspaceJson(db: Database.Database, rigId: string): WorkspaceSpec | null {
  try {
    const row = db.prepare("SELECT workspace_json FROM rigs WHERE id = ?")
      .get(rigId) as { workspace_json: string | null } | undefined;
    if (!row || !row.workspace_json) return null;
    return JSON.parse(row.workspace_json) as WorkspaceSpec;
  } catch {
    return null;
  }
}

/**
 * Get detailed node information including startup files, resources, and events.
 * The adapter dependency is optional — when provided, uses live listInstalled;
 * otherwise falls back to projection entries from startup context.
 */
export function getNodeDetail(
  db: Database.Database,
  rigId: string,
  logicalId: string,
  opts?: {
    adapters?: Record<string, RuntimeAdapter>;
    /** Pre-resolved installed resources from adapter.listInstalled() — route layer provides this. */
    installedResourcesOverride?: Array<{ id: string; category: string; targetPath: string }>;
  },
): NodeDetailEntry | null {
  // Project the rig's inventory once and reuse the target seat's resolved Codex inputs for recoveryGuidance.
  const allItems = projectRigInventoryItems(db, rigId);
  const allEntries = allItems.map((item) => item.entry);
  const targetItem = allItems.find((item) => item.entry.logicalId === logicalId);
  if (!targetItem) return null;
  const entry = targetItem.entry;

  // Find the node ID
  const nodeRow = db.prepare(
    "SELECT id FROM nodes WHERE rig_id = ? AND logical_id = ?"
  ).get(rigId, logicalId) as { id: string } | undefined;
  if (!nodeRow) return null;
  const nodeId = nodeRow.id;

  // Binding
  const bindingRow = db.prepare("SELECT * FROM bindings WHERE node_id = ?").get(nodeId) as BindingRow | undefined;
  const binding: Binding | null = bindingRow ? {
    id: bindingRow.id,
    nodeId,
    attachmentType: (bindingRow.attachment_type as Binding["attachmentType"]) ?? "tmux",
    tmuxSession: bindingRow.tmux_session,
    tmuxWindow: bindingRow.tmux_window,
    tmuxPane: bindingRow.tmux_pane,
    externalSessionName: bindingRow.external_session_name ?? null,
    cmuxWorkspace: bindingRow.cmux_workspace,
    cmuxSurface: bindingRow.cmux_surface,
    updatedAt: bindingRow.updated_at,
  } : null;

  // Startup context
  const ctxRow = db.prepare(
    "SELECT * FROM node_startup_context WHERE node_id = ?"
  ).get(nodeId) as StartupContextRow | undefined;

  const startupFiles = ctxRow ? JSON.parse(ctxRow.resolved_files_json) : [];
  const startupActions = ctxRow ? JSON.parse(ctxRow.startup_actions_json) : [];
  const projectionEntries = ctxRow ? JSON.parse(ctxRow.projection_entries_json) : [];
  // The seat's guidance file as its runtime resolves it now, and what it holds, read once for the guidance entries.
  const guidanceEvidence = (): { file: string | null; content: string | null } => {
    const runtime = (ctxRow as { runtime?: string | null } | undefined)?.runtime ?? entry.runtime;
    const recorded = (ctxRow as { guidance_file?: string | null } | undefined)?.guidance_file;
    const file = entry.cwd ? seatGuidanceFile(runtime, entry.cwd, new RigRepository(db).getRigClaudeManagedBlockFile(rigId), recorded) : null;
    let content: string | null = null;
    if (file) {
      try { content = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null; } catch { content = null; }
    }
    return { file, content };
  };

  // Installed resources: override (from async adapter call) > projection fallback
  let installedResources: NodeDetailEntry["installedResources"];
  if (opts?.installedResourcesOverride) {
    installedResources = opts.installedResourcesOverride;
  } else if (opts?.adapters?.[entry.runtime ?? ""] && binding) {
    // Adapter is available — caller should have pre-resolved via listInstalled (async).
    // If caller passed adapters but not override, try sync call for test compatibility.
    try {
      const adapter = opts.adapters[entry.runtime ?? ""]!;
      const nodeBinding = { ...binding, cwd: entry.cwd ?? "." };
      const resources = adapter.listInstalled(nodeBinding) as unknown;
      // Handle both sync (test mocks) and Promise (real adapters)
      if (Array.isArray(resources)) {
        installedResources = (resources as Array<{ effectiveId: string; category: string; installedPath: string }>).map((r) => ({
          id: r.effectiveId,
          category: r.category,
          targetPath: r.installedPath,
        }));
      } else {
        // Async — fall through to projection
        installedResources = mapProjectionEntries(projectionEntries, guidanceEvidence());
      }
    } catch {
      installedResources = mapProjectionEntries(projectionEntries, guidanceEvidence());
    }
  } else {
    // Projection fallback
    installedResources = mapProjectionEntries(projectionEntries, guidanceEvidence());
  }

  // Recent events (last 20 for this node)
  const eventRows = db.prepare(
    "SELECT * FROM events WHERE node_id = ? ORDER BY seq DESC LIMIT 20"
  ).all(nodeId) as EventRow[];

  const recentEvents = eventRows.map((r) => {
    let payload: Record<string, unknown> = {};
    try { payload = JSON.parse(r.payload); } catch { /* empty */ }
    return {
      type: r.type,
      createdAt: r.created_at,
      payload,
    };
  });

  // Infrastructure startup command
  let infrastructureStartupCommand: string | null = null;
  if (entry.nodeKind === "infrastructure" && startupActions.length > 0) {
    const sendTextAction = startupActions.find((a: { type: string }) => a.type === "send_text");
    if (sendTextAction) {
      infrastructureStartupCommand = sendTextAction.value;
    }
  }

  // Peers: other nodes in the same rig
  const peers: NodeDetailPeer[] = allEntries
    .filter((e) => e.logicalId !== logicalId)
    .map((e) => ({
      logicalId: e.logicalId,
      canonicalSessionName: e.canonicalSessionName,
      attachmentType: e.attachmentType,
      runtime: e.runtime,
    }));

  // Edges: outgoing and incoming for this node
  const edgeRows = db.prepare(
    "SELECT e.kind, e.source_id, e.target_id, src.logical_id as src_logical, tgt.logical_id as tgt_logical " +
    "FROM edges e " +
    "JOIN nodes src ON src.id = e.source_id " +
    "JOIN nodes tgt ON tgt.id = e.target_id " +
    "WHERE e.rig_id = ? AND (e.source_id = ? OR e.target_id = ?)"
  ).all(rigId, nodeId, nodeId) as Array<{ kind: string; source_id: string; target_id: string; src_logical: string; tgt_logical: string }>;

  const nodeSessionMap = new Map(allEntries.map((e) => [e.logicalId, e.canonicalSessionName]));
  const outgoing: NodeDetailEdge[] = [];
  const incoming: NodeDetailEdge[] = [];
  for (const row of edgeRows) {
    if (row.source_id === nodeId) {
      outgoing.push({ kind: row.kind, to: { logicalId: row.tgt_logical, sessionName: nodeSessionMap.get(row.tgt_logical) ?? null } });
    }
    if (row.target_id === nodeId) {
      incoming.push({ kind: row.kind, from: { logicalId: row.src_logical, sessionName: nodeSessionMap.get(row.src_logical) ?? null } });
    }
  }

  // Compact spec summary
  const compactSpec: NodeDetailCompactSpec = {
    name: entry.resolvedSpecName,
    version: entry.resolvedSpecVersion,
    profile: entry.profile,
    skillCount: installedResources.filter((r) => r.category === "skill" || r.category === "skills").length,
    guidanceCount: installedResources.filter((r) => r.category === "guidance" || r.category === "guidance_merge").length,
  };

  return {
    ...entry,
    // OPR.0.4.0.26: the LIST omits recoveryGuidance to stay slim; the
    // single-node detail recomputes the full guidance from the entry's
    // resume fields (relocation of the per-node prose, not loss).
    recoveryGuidance: computeRecoveryGuidance({
      runtime: entry.runtime,
      resumeToken: entry.resumeToken,
      cwd: entry.cwd,
      sessionName: entry.canonicalSessionName,
      codexConfigProfile: entry.codexConfigProfile,
      codexDaemonOptOut: targetItem.codexDaemonOptOut,
      codexResolution: targetItem.codexResolution,
      claudeMcp: entry.runtime === "claude-code" ? readSeatClaudeMcp(db, nodeId) : undefined,
    }),
    binding,
    startupFiles,
    startupActions,
    installedResources,
    recentEvents,
    infrastructureStartupCommand,
    peers,
    edges: { outgoing, incoming },
    transcript: { enabled: false, path: null, tailCommand: null }, // populated by route handler
    compactSpec,
  };
}

/**
 * Context-aware wrapper: returns inventory with context usage attached.
 * Uses one daemon-owned ContextUsageStore for all reads.
 */
export function getNodeInventoryWithContext(
  db: Database.Database,
  rigId: string,
  contextUsageStore: ContextUsageStore,
  transcriptStore?: Pick<TranscriptStore, "getIngestHealth">,
): NodeInventoryEntry[] {
  const entries = getNodeInventory(db, rigId);

  // Find node IDs for batch read
  const nodeRows = db.prepare(
    "SELECT id, logical_id FROM nodes WHERE rig_id = ?"
  ).all(rigId) as Array<{ id: string; logical_id: string }>;
  const nodeIdByLogicalId = new Map(nodeRows.map((r) => [r.logical_id, r.id]));

  const contextEntries = entries.map((e) => ({
    nodeId: nodeIdByLogicalId.get(e.logicalId) ?? "",
    currentSessionName: e.canonicalSessionName,
  }));

  const contextMap = contextUsageStore.getForNodes(contextEntries);

  return entries.map((e) => {
    const nodeId = nodeIdByLogicalId.get(e.logicalId) ?? "";
    const usage = contextMap.get(nodeId) ?? contextUsageStore.unknownUsage("no_data");
    // OPR.0.4.0.26: drop the heavy `currentUsage` blob from the LIST
    // contextUsage (a serialized per-node usage payload, ~79KB across a
    // large fleet; no node-list consumer reads it). All scalars are kept so
    // the ring/table/filter consumers are unaffected. The full currentUsage
    // remains on the detail/whoami path (getNodeDetailWithContext, whoami).
    const transcriptIngest = transcriptStore && e.canonicalSessionName
      ? {
          ...transcriptStore.getIngestHealth(e.rigName, e.canonicalSessionName),
          runtime: e.runtime,
        }
      : undefined;
    return {
      ...e,
      contextUsage: { ...usage, currentUsage: null },
      ...(transcriptIngest ? { transcriptIngest } : {}),
    };
  });
}

/**
 * Context-aware wrapper: returns node detail with context usage attached.
 */
export function getNodeDetailWithContext(
  db: Database.Database,
  rigId: string,
  logicalId: string,
  contextUsageStore: ContextUsageStore,
  opts?: Parameters<typeof getNodeDetail>[3],
): NodeDetailEntry | null {
  const detail = getNodeDetail(db, rigId, logicalId, opts);
  if (!detail) return null;

  const nodeRow = db.prepare(
    "SELECT id FROM nodes WHERE rig_id = ? AND logical_id = ?"
  ).get(rigId, logicalId) as { id: string } | undefined;

  if (nodeRow) {
    detail.contextUsage = contextUsageStore.getForNode(nodeRow.id, detail.canonicalSessionName);
  } else {
    detail.contextUsage = contextUsageStore.unknownUsage("no_data");
  }

  return detail;
}

/** The rungs that can answer the needs-input signal (the ones `arbitrate` consults,
 *  chrome > hooks > self-report). Sampling carries no needs-input evidence. */
const NEEDS_INPUT_RUNGS: readonly EvidenceRungId[] = ["needs-input-chrome", "lifecycle-hooks", "self-report"];

/**
 * The shared per-seat and rig-rollup attention predicate. Clients render the
 * served result rather than repeating this rule. A seat
 * needs attention iff ANY of:
 *   - lifecycle `attention_required`
 *   - startup `attention_required`/`failed` — counted DIRECTLY from
 *     startupStatus; `latestError` may legitimately be null here
 *   - `needs_input`: the ARBITRATED seat state is the first answer when it has one
 *     (`arbitratedNeedsInput` — the same oracle the per-seat row renders, pane chrome
 *     included), and the served activity's `needs_input` is the fallback when the
 *     arbitrated signal is `null`: a live hook, else the cached pane reading
 *     (`hookOrPaneActivity`), which sees a prompt no hook reported. Stale hooks
 *     arrive as `unknown` and contribute nothing — never guessed. The rig total
 *     and the seat row must not disagree about the same seat.
 *   - a fresh Claude authentication or billing failure (`providerFailureNeedsAttention`, #3571). It keeps the
 *     hook's `unknown` state, so it is never a `needs_input` request and an arbitrated clear doesn't cancel it.
 *   - a held seat, except an unlaunched hold with no assigned work and no recorded
 *     launch or restore result (`isUnlaunchedHeldWithoutWork`)
 *   - a recorded startup error (`latestError` present)
 *   - an occupant a handover started without a required startup file (`startedWithoutRequired`, #2456)
 */
export function seatNeedsAttention(
  entry: NodeInventoryEntry,
  activity: AgentActivity | null,
  arbitratedNeedsInput: boolean | null = null,
  assignedWorkCount?: number,
): boolean {
  return entry.lifecycleState === "attention_required"
    || entry.startupStatus === "attention_required"
    || entry.startupStatus === "failed"
    || (arbitratedNeedsInput ?? activity?.state === "needs_input")
    || providerFailureNeedsAttention(activity, entry.runtime)
    || (entry.heldReason != null && !isUnlaunchedHeldWithoutWork(entry, assignedWorkCount))
    || entry.latestError != null
    || (entry.startedWithoutRequired?.length ?? 0) > 0;
}

/** The newest queue transition a seat wrote itself (a claim, note or handoff): for a seat attached from an outside program,
 *  the one sign OpenRig has that it's working. It reads the live history and the archive retention moves finished work to
 *  (one indexed row from each), so an archived action still counts. Null when it has written none; "unavailable" when its
 *  history couldn't be read, so a failed read never reads as none. */
function lastOwnQueueAction(db: Database.Database, session: string | null):
  Pick<NonNullable<NodeInventoryEntry["externalAttachment"]>, "lastOwnQueueAction" | "lastOwnQueueActionRead"> {
  if (!session) return { lastOwnQueueAction: null, lastOwnQueueActionRead: "read" };
  try {
    const newest = ["queue_transitions", "queue_transitions_archive"]
      .map((table) => db.prepare(`SELECT transition_id, ts, qitem_id, state FROM ${table} WHERE actor_session = ? ORDER BY transition_id DESC LIMIT 1`)
        .get(session) as { transition_id: number; ts: string; qitem_id: string; state: string } | undefined)
      .filter((row) => row !== undefined)
      .sort((a, b) => b.transition_id - a.transition_id)[0];
    return { lastOwnQueueAction: newest ? { at: newest.ts, qitemId: newest.qitem_id, state: newest.state } : null, lastOwnQueueActionRead: "read" };
  } catch { return { lastOwnQueueAction: null, lastOwnQueueActionRead: "unavailable" }; }
}

/**
 * An explicit hold on a never-launched seat with no outstanding queue work.
 *
 * `restoreOutcome === "n-a"` is the existing fact for "no launch or restore result has ever
 * named this seat". It keeps a seat that an earlier launch or restore ended `failed` or
 * `awaiting-decision` out of the exemption: a later subset launch only writes `node.held`
 * for the seats it did not select and records no result for them, so without this a failure
 * with no session left and no startup error would silently lose its attention.
 */
export function isUnlaunchedHeldWithoutWork(entry: NodeInventoryEntry, assignedWorkCount: number | undefined): boolean {
  return entry.heldReason != null && entry.sessionStatus === null && entry.storedSessionStatus === null
    && entry.attachmentType !== "external_cli" && (entry.canonicalSessionName != null || deriveCanonicalFromEntry(entry) != null)
    && entry.restoreOutcome === "n-a" && assignedWorkCount === 0;
}

/**
 * A Claude StopFailure whose typed reason is an authentication or billing failure (#3571), from the seat's own runtime,
 * still current: fresh, generation-valid and normalized as such (a stale or mismatched row comes back demoted). Only
 * the documented auth and billing values qualify; a generic or unlisted provider error never asks for a person.
 */
export function providerFailureNeedsAttention(activity: AgentActivity | null | undefined, seatRuntime: string | null | undefined): boolean {
  if (!activity || activity.evidenceSource !== "runtime_hook" || activity.stale === true || activity.fallback === true
    || activity.state !== "unknown" || !activity.runtime || activity.runtime !== seatRuntime) return false;
  const reason = claudeProviderFailureReason(activity.runtime, activity.rawEvent, activity.rawSubtype);
  return (reason === "provider_auth_error" || reason === "provider_billing_error") && activity.reason === reason;
}

/** #99: a current, occupant-checked sign-in or billing failure (providerFailureNeedsAttention) no older than the usage limit
 *  the oracle holds: it's the seat's state now, and waiting for the limit's reset won't fix it, so the row keeps its typed
 *  reason and its attention. The held limit stays served beside it (activityState.usageLimit). */
export function providerFailureSinceLimit(served: AgentActivity | null | undefined, held: { observedAt: string }, runtime: string | null | undefined): boolean {
  if (!providerFailureNeedsAttention(served, runtime)) return false;
  const at = Date.parse(served!.eventAt ?? served!.sampledAt), limitAt = Date.parse(held.observedAt);
  return !Number.isFinite(limitAt) || !Number.isFinite(at) || at >= limitAt;
}

/** #99: what a seat's row serves while the oracle holds a usage limit (the rig's attention total reads it the same way):
 *  - a question the oracle counts: the reading that shows it;
 *  - a current sign-in or billing failure since the limit: that failure, with its reason and attention, whether it is the
 *    served reading or the one the store retains behind a later reading (the limit's menu captured after it);
 *  - anything else (a stale hook, the idle prompt, a redraw, the limit's own menu): the limit (activityUnderUsageLimit).
 *  Undefined (not attached on this read) stays undefined. */
export function servedUnderUsageLimit(served: AgentActivity | null | undefined, held: HeldUsageLimit, seat: {
  store?: Partial<Pick<AgentActivityStore, "latestUnsupersededProviderFailure">> | null; nodeId?: string | null; sessionName: string | null | undefined;
  runtime: string | null | undefined; now: Date; questionCounted: boolean;
}): AgentActivity | undefined {
  if (served === undefined) return undefined;
  if (served && seat.questionCounted && served.state === "needs_input") return served;
  if (served && providerFailureSinceLimit(served, held, seat.runtime)) return served;
  const retained = retainedProviderFailure(seat.store, { nodeId: seat.nodeId, sessionName: seat.sessionName, runtime: seat.runtime, now: seat.now }, null);
  if (retained && providerFailureSinceLimit(retained, held, seat.runtime)) return retained;
  return activityUnderUsageLimit(served, held, seat.runtime, seat.questionCounted);
}

/** #3571: the current occupant's last Claude authentication or billing failure that no newer turn has superseded, for
 *  a Claude seat whose newest hook isn't a turn. A store that can't read it (a partial double) gives the newest hook,
 *  which providerFailureActivity still judges as before. */
export function retainedProviderFailure(
  store: Partial<Pick<AgentActivityStore, "latestUnsupersededProviderFailure">> | null | undefined,
  seat: { nodeId?: string | null; sessionName: string | null | undefined; runtime: string | null | undefined; now?: Date },
  newest: AgentActivity | null | undefined,
): AgentActivity | null {
  if (seat.runtime !== "claude-code" || !seat.sessionName || newest?.state === "running" || newest?.state === "needs_input") return null;
  if (typeof store?.latestUnsupersededProviderFailure !== "function") return newest ?? null;
  return store.latestUnsupersededProviderFailure({ nodeId: seat.nodeId, sessionName: seat.sessionName, now: seat.now });
}

/** The pane's own interactive prompts: a picker or question, and a permission or confirmation. A draft in the input
 *  box is not one. */
const NATIVE_PROMPT_REASONS: ReadonlySet<string> = new Set(["selection_prompt", "permission_prompt", "hook_trust_gate"]);

/**
 * The served activity for a seat with a current Claude authentication or billing failure (`retainedProviderFailure`):
 * that hook, ahead of the cached pane reading, so the row shows the reason it counts for attention. Only a native prompt from a
 * capture that began strictly after the failure outranks it (a capture's completion can lag the bytes it read, and
 * without a start time the failure stays); a draft in the input box doesn't. Kept out of `hookOrPaneActivity`, whose
 * other readers (prompt-clear and reachable wake recovery, the usage-limit watchdog) keep the pane's reading: the
 * report holds no send or wake.
 */
export function providerFailureActivity(
  hookActivity: AgentActivity | null | undefined,
  structural: StructuralObservation | null,
  runtime: string | null | undefined,
): AgentActivity | null {
  if (!hookActivity || !providerFailureNeedsAttention(hookActivity, runtime)) return null;
  if (structural?.state === "attention" && NATIVE_PROMPT_REASONS.has(structural.reason)
    && Date.parse(structural.captureStartedAt ?? "") > Date.parse(hookActivity.eventAt ?? "")) return null;
  return hookActivity;
}

/**
 * #180 review — the arbitrated needs-input answer is TRI-STATE; collapsing it to
 * `needsInput.count > 0` treats `count: 0` as a definite "no" even when no source said
 * "no". `count: 0` is also the default when no authoritative rung reported needs-input:
 * a Codex seat (hooks at `trial`), a generic/Pi/OMP seat (sampling floor only), a seat
 * with no declaration, or a Claude seat whose declared rungs have not reported (after a
 * daemon restart, or once its hook rung is downgraded). A live `PermissionRequest` in
 * the hook store must still count there. Rules:
 *   - count > 0                                    → true  (the service only reports a
 *     positive count from an authoritative source)
 *   - count is 0 AND needs-input evidence from an authoritative rung supplied it → false
 *     (an observed clear legitimately supersedes a stale hook)
 *   - otherwise                                    → null (let the hook store decide).
 *     A declared rung is a capability, not an observation that the seat is clear.
 */
export function arbitratedNeedsInputSignal(
  state: Pick<ArbitratedSeatState, "needsInput" | "needsInputEvidence"> | null,
): boolean | null {
  if (!state) return null;
  if (state.needsInput.count > 0) return true;
  const observedClear = state.needsInputEvidence != null
    && NEEDS_INPUT_RUNGS.includes(state.needsInputEvidence.rung);
  return observedClear ? false : null;
}

/**
 * Slice 15 — populate `terminalActive` + `hasAssignedWork` per node.
 *
 * Two orthogonal enrichments computed independently (non-inference
 * contract per IMPL-PRD §2.3):
 *   - `terminalActive`: read from SeatActivityService (tmux signal)
 *   - assigned-work counts: pending, in-progress, and blocked queue_items
 *     where destination_session matches either canonical coordinate for the seat
 *
 * Pure / synchronous — keeps the projection cheap for both `rig ps` and
 * the UI which both fetch this per-request. The two enrichments do not
 * read each other's source.
 */
export function attachTerminalActivityAndWork(
  entries: NodeInventoryEntry[],
  deps: { db: Database.Database; seatActivity?: SeatActivityService; agentActivity?: AgentActivityStore; now?: Date; assignedByDest?: Map<string, AssignedWorkCounts> },
): NodeInventoryEntry[] {
  const seatActivity = deps.seatActivity ?? null;
  // Only these entries' counts are read, so only work addressed to them is: a whole-queue read here resolved every open
  // destination on each seat or rig read, including old work left addressed to rigs that are gone.
  const assignedByDest = deps.assignedByDest ?? readAssignedWorkForSessions(deps.db, entries.flatMap(assignedWorkKeysForEntry));
  const now = deps.now ?? new Date();
  return entries.map((entry) => {
    const sessionMissing = identityVerdictConfirmsExecutorStopped(entry.identityVerdict);
    let terminalActive: boolean | null | undefined = sessionMissing ? false : undefined;
    // ARCH RULING 3a947fb1 (FR-7 additive): project the RAW lastActivityAt fact
    // alongside terminalActive from the SAME observation — honest-absence ladder
    // (obs → value, no obs → null, no service → undefined). No ageSeconds
    // sibling; age is derived renderer-side from this fact + a reader clock (C3).
    let lastActivityAt: string | null | undefined = sessionMissing ? null : undefined;
    if (!sessionMissing && seatActivity && entry.canonicalSessionName) {
      const obs = seatActivity.getSeatActivity(entry.canonicalSessionName);
      terminalActive = obs ? obs.isActiveWithinWindow : null;
      lastActivityAt = obs ? obs.lastActivityAt : null;
    }
    // S19 — the arbitrated taxonomy state from the ONE oracle, display pre-derived
    // through the single bridge (consumers render, never re-arbitrate).
    // An agent proven exited to its shell has no activity to serve: its last hook state (working, a pending prompt) would
    // read beside "exited" as current, so neither its state nor its needs-input count is served.
    const agentExited = entry.agentLiveness?.state === "exited";
    let activityState: NodeInventoryEntry["activityState"] = sessionMissing || agentExited ? null : undefined;
    // Capability-checked: a partial injected double without the S19 surface keeps the
    // pre-taxonomy shape (undefined) rather than faking a null oracle answer.
    const arb = !sessionMissing && !agentExited && seatActivity && entry.canonicalSessionName && typeof seatActivity.getSeatStateBySession === "function"
      ? seatActivity.getSeatStateBySession(entry.canonicalSessionName) : null;
    const held = heldUsageLimitOf(arb, now);
    // While the oracle holds a limit, the older reading (agentActivity) serves it too: a stale hook, the idle prompt or a
    // redraw isn't a newer turn, so `--active`, the activity column and attention don't present the seat as busy or resting.
    const agentActivity = held ? servedUnderUsageLimit(entry.agentActivity, held, { store: deps.agentActivity, nodeId: entry.nodeId,
      sessionName: entry.canonicalSessionName, runtime: entry.runtime, now, questionCounted: (arb?.needsInput.count ?? 0) > 0 }) : entry.agentActivity;
    if (!sessionMissing && !agentExited && seatActivity && entry.canonicalSessionName && typeof seatActivity.getSeatStateBySession === "function") {
      activityState = arb
        ? {
            activity: arb.activity,
            display: deriveDisplayActivity(arb.activity, arb.needsInput),
            needsInput: arb.needsInput,
            decidedBy: arb.decidedBy,
            seq: arb.seq,
            lastSwap: arb.lastSwap,
            // A typed usage limit and its stated reset, beside the unknown activity it explains, with where that reset stands.
            ...(held ? { usageLimit: held } : {}),
          }
        : null;
    }
    // A seat whose tmux this sweep couldn't reach may be gone: an idle at its prompt is the last thing it said, as
    // attachAgentActivity reads it. Working and waiting readings stay.
    if (activityState && unseenByTmux(entry) && activityState.activity === "idle-at-prompt" && activityState.needsInput.count === 0) {
      activityState = { ...activityState, activity: "unknown", display: "unknown" };
    }
    const work = countAssignedWorkForEntry(entry, assignedByDest);
    const arbitratedNeedsInput = arbitratedNeedsInputSignal(arb);
    const latest = !sessionMissing && entry.agentActivity == null && entry.canonicalSessionName
      ? deps.agentActivity?.getLatestForNode({ nodeId: entry.nodeId, sessionName: entry.canonicalSessionName, now,
        order: hookReadOrder(entry.runtime) }) ?? null : null;
    const hook = !sessionMissing && entry.agentActivity == null
      ? retainedProviderFailure(deps.agentActivity, { nodeId: entry.nodeId, sessionName: entry.canonicalSessionName,
        runtime: entry.runtime, now }, latest) ?? latest : latest;
    return {
      ...entry,
      ...(agentActivity !== entry.agentActivity ? { agentActivity } : {}),
      terminalActive,
      lastActivityAt,
      activityState,
      // The activity this row serves (a live hook, else the cached pane reading) when it was attached, so a prompt
      // only the pane shows counts; the hook store alone where it wasn't.
      needsAttention: seatNeedsAttention(entry, agentActivity ?? hook, arbitratedNeedsInput, work.assignedWorkCount),
      arbitratedNeedsInput,
      needsInputEvidence: arb?.needsInputEvidence ?? null,
      hasAssignedWork: work.assignedWorkCount > 0,
      ...work,
    };
  });
}

/**
 * QA baseline-deep-dogfood BLOCKING-A2:
 * adopted/live-session rigs do NOT surface assigned queue work because
 * the prior lookup matched destination_session ONLY against
 * canonicalSessionName.
 *
 * For MANAGED seats, canonicalSessionName equals the canonical form
 * `{pod}-{member}@{rig}` (set by deriveCanonicalSessionName at
 * materialize time) and queue operators address them by that form, so
 * the single-key lookup works.
 *
 * For ADOPTED seats, canonicalSessionName is the RAW tmux session
 * name (whatever the adopter chose, e.g., `my-existing-claude`).
 * Operators address adopted seats by the canonical form (logical
 * `{pod}-{member}@{rig}`) through `rig queue create --destination`,
 * so the single-key lookup misses.
 *
 * Resolve via BOTH forms:
 *   1. entry.canonicalSessionName (covers managed + adopted-by-raw)
 *   2. derived `{pod}-{member}@{rig}` from logicalId + rigName
 *      (covers adopted-by-canonical)
 *
 * The logicalId is the pod-aware `pod.member` form (dot-separated).
 * The canonical session form replaces the dot with a dash to match the
 * convention from deriveCanonicalSessionName (so `dev.driver-2` in
 * rig `my-rig` becomes `dev-driver-2@my-rig`).
 *
 * Sums distinct destination_session keys to avoid double-counting
 * when both forms are identical (managed seats whose
 * canonicalSessionName already equals the derived canonical form).
 */
export interface AssignedWorkCounts {
  assignedWorkCount: number;
  pendingWorkCount: number;
  inProgressWorkCount: number;
  blockedWorkCount: number;
}

/** The keys an entry's assigned work is counted under: its session name and its derived `{pod}-{member}@{rig}`. */
export function assignedWorkKeysForEntry(entry: NodeInventoryEntry): string[] {
  const keys: string[] = [];
  if (entry.canonicalSessionName) keys.push(entry.canonicalSessionName);
  const derived = deriveCanonicalFromEntry(entry);
  if (derived && derived !== entry.canonicalSessionName) keys.push(derived);
  return keys;
}

export function countAssignedWorkForEntry(
  entry: NodeInventoryEntry,
  assignedByDest: Map<string, AssignedWorkCounts>,
): AssignedWorkCounts {
  const keys = new Set(assignedWorkKeysForEntry(entry));
  const total: AssignedWorkCounts = {
    assignedWorkCount: 0,
    pendingWorkCount: 0,
    inProgressWorkCount: 0,
    blockedWorkCount: 0,
  };
  for (const key of keys) {
    const counts = assignedByDest.get(key);
    if (!counts) continue;
    total.assignedWorkCount += counts.assignedWorkCount;
    total.pendingWorkCount += counts.pendingWorkCount;
    total.inProgressWorkCount += counts.inProgressWorkCount;
    total.blockedWorkCount += counts.blockedWorkCount;
  }
  return total;
}

/** EXPORTED (OPR.0.4.6.FAC1): the derived canonical coordinate
 *  `{pod}-{member}@{rig}` for an inventory entry — the binding layer's
 *  ONE string rule (tiebreak key AND recorded destination) reuses
 *  exactly this dual-key derivation, never a parallel one. */
export function deriveCanonicalFromEntry(entry: NodeInventoryEntry): string | null {
  if (!entry.rigName || !entry.logicalId) return null;
  const dotIdx = entry.logicalId.indexOf(".");
  if (dotIdx <= 0 || dotIdx === entry.logicalId.length - 1) return null;
  const pod = entry.logicalId.slice(0, dotIdx);
  const member = entry.logicalId.slice(dotIdx + 1);
  return deriveCanonicalSessionName(pod, member, entry.rigName);
}

export function readAssignedWorkBySession(db: Database.Database): Map<string, AssignedWorkCounts> {
  return readAssignedWork(db, null);
}

/**
 * The same counts as readAssignedWorkBySession, for these session keys only (other keys are absent, never partial).
 * A destination is counted under the physical session it resolves to (physicalSessionName), and the only spellings that
 * resolve to a key are the key itself (resolveCurrentSessionAddress's exact branch returns the binding's own name) and the
 * derived `{pod}-{member}@{rig}` alias of a seat whose binding carries that name (its derived branch). Those spellings
 * bound the read; each destination found still maps through physicalSessionName, so the counts match the whole-queue read.
 */
export function readAssignedWorkForSessions(db: Database.Database, keys: Iterable<string>): Map<string, AssignedWorkCounts> {
  const targets = new Set([...keys].filter(Boolean));
  if (targets.size === 0) return new Map();
  // The spellings and the work addressed to them are read in one snapshot: a seat bound to one of these names by another
  // connection between the two reads would otherwise have its work counted without its alias, or the reverse.
  return db.transaction(() => {
    const aliases = db.prepare(`SELECT DISTINCT replace(n.logical_id, '.', '-') || '@' || r.name AS alias
        FROM bindings b JOIN nodes n ON n.id = b.node_id JOIN rigs r ON r.id = n.rig_id
        WHERE b.tmux_session IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify([...targets])) as Array<{ alias: string }>;
    const spellings = new Set([...targets, ...aliases.map((row) => row.alias)]);
    const counts = readAssignedWork(db, [...spellings]);
    for (const key of [...counts.keys()]) if (!targets.has(key)) counts.delete(key);
    return counts;
  }).deferred();
}

function readAssignedWork(db: Database.Database, destinations: string[] | null): Map<string, AssignedWorkCounts> {
  const only = destinations ? "AND destination_session IN (SELECT value FROM json_each(?))" : "";
  const params = destinations ? [JSON.stringify(destinations)] : [];
  // The aggregate and notice subtraction must observe one snapshot, including with another connection writing. A read
  // only, so deferred: it takes no writer.
  return db.transaction(() => {
    const rows = db.prepare(`
      SELECT destination_session,
        COUNT(*) as assigned_count,
        SUM(CASE WHEN state = 'pending' THEN 1 ELSE 0 END) as pending_count,
        SUM(CASE WHEN state = 'in-progress' THEN 1 ELSE 0 END) as in_progress_count,
        SUM(CASE WHEN state = 'blocked' THEN 1 ELSE 0 END) as blocked_count
      FROM queue_items
      WHERE state IN ('pending', 'in-progress', 'blocked') ${only}
      GROUP BY destination_session
    `).all(...params) as Array<{
      destination_session: string;
      assigned_count: number;
      pending_count: number;
      in_progress_count: number;
      blocked_count: number;
    }>;
    // Keep ordinary work aggregated in SQLite. Only OpenRig-authored candidates need the shared classifier;
    // a matching sender alone does not make a row informational.
    const byDestination = new Map(rows.map(row => [row.destination_session, row]));
    const candidates = db.prepare(`SELECT qitem_id, source_session, destination_session, state FROM queue_items
      WHERE state IN ('pending', 'in-progress', 'blocked') AND source_session = ? ${only}`)
      .iterate(OPENRIG_SENDER, ...params) as IterableIterator<{ qitem_id: string; source_session: string; destination_session: string; state: string }>;
    for (const row of candidates) {
      if (!isRosterReadyNotice(row)) continue;
      const counts = byDestination.get(row.destination_session);
      if (!counts) continue; // A candidate without an aggregate destination must not affect another destination.
      counts.assigned_count--;
      if (row.state === "pending") counts.pending_count--;
      else if (row.state === "in-progress") counts.in_progress_count--;
      else counts.blocked_count--;
    }
    const out = new Map<string, AssignedWorkCounts>();
    for (const r of rows) {
      if (r.assigned_count === 0) continue;
      const address = physicalSessionName(db, r.destination_session);
      const prior = out.get(address);
      out.set(address, {
        assignedWorkCount: (prior?.assignedWorkCount ?? 0) + r.assigned_count,
        pendingWorkCount: (prior?.pendingWorkCount ?? 0) + r.pending_count,
        inProgressWorkCount: (prior?.inProgressWorkCount ?? 0) + r.in_progress_count,
        blockedWorkCount: (prior?.blockedWorkCount ?? 0) + r.blocked_count,
      });
    }
    return out;
  }).deferred();
}

/**
 * The capture-free answer from a seat's newest hook and its cached pane reading, before motion is applied, or `null`
 * when neither answers. The per-seat activity below and the rig attention count both read it, so a prompt that only
 * the pane shows counts in both.
 */
export function hookOrPaneActivity(
  hookActivity: AgentActivity | null | undefined,
  structural: StructuralObservation | null,
  /** A positive idle hook gives way to a current complete idle frame (D2). */
  idleYieldsToFrame = false,
  runtime?: string | null,
): { source: "hook" | "limit" | "pane"; activity: AgentActivity } | null {
  // A verified process exit outranks a pane sample taken before that exit. A later pane observation can still win.
  if (hookActivity?.rawEvent === "Stop" && isRunnerExit(hookActivity.rawSubtype, runtime ?? null)
    && hookActivity.generationProvenance === "resolved" && hookActivity.stale !== true
    && !(Date.parse(structural?.captureStartedAt ?? "") > Date.parse(hookActivity.eventAt ?? ""))) {
    return { source: "hook", activity: hookActivity };
  }
  // A current hook-review menu can follow Stop without posting another lifecycle hook. Only a capture begun after
  // that idle hook replaces it; running/needs_input hooks keep their meaning. The structural cache owns freshness.
  const newerHookReview = runtime === "codex" && structural?.state === "attention" && structural.reason === "hook_trust_gate"
    && Date.parse(structural.captureStartedAt ?? "") > Date.parse(hookActivity?.eventAt ?? "");
  if (hookActivity && hookActivity.state !== "unknown" && !(hookActivity.state === "idle" && (idleYieldsToFrame || newerHookReview))) {
    return { source: "hook", activity: withCodexApprovalCommand(hookActivity, structural, runtime) };
  }

  // A typed provider-interruption row (Codex at_limit or Claude StopFailure/rate_limit) is positive evidence
  // even though its state is unknown by construction (it must never count
  // as waiting-on-a-person). Deliver it instead of the cached pane reading
  // so a limited seat shows the limit, not idle — but only while current.
  // Terminal redraws are not recovery evidence and must not erase the limit.
  // Only a strictly newer, current attention observation outranks it.
  // A demoted row (aged out or generation-mismatched) falls through to the
  // structural reading like any other stale hook.
  if (hookActivity && (
    hookActivity.rawEvent === "at_limit"
    || (hookActivity.runtime === runtime
      && isClaudeRateLimitHook(hookActivity.runtime, hookActivity.rawEvent, hookActivity.rawSubtype))
  ) && hookActivity.stale !== true && !(
    structural?.state === "attention" &&
    Date.parse(structural.observedAt) > Date.parse(hookActivity.eventAt ?? "")
  )) {
    return { source: "limit", activity: hookActivity };
  }

  // Hook ABSENT or unknown/stale → consult the CACHED structural observation. This read is
  // capture-FREE: the pane capture already happened on the background SeatStructuralActivityService
  // tick, never here (the healthz-wedge no-per-request-capture invariant is preserved). A structural
  // motion verdict is a LIVENESS signal that OVERRIDES an absent/stale hook (constraint 2 — liveness
  // beats hook-arrival age) and makes ACTIVITY real on the DEFAULT path for hook-less / Codex /
  // just-finished-a-turn seats: the exact fleet-blindness this fix targets. Structural discrimination
  // is STRUCTURAL (spinner shapes / esc-to-interrupt / idle prompt), never a verb allowlist.
  if (structural && (structural.state !== "unknown" || structural.reason === "unrecognized_client_version")) {
    return {
      source: "pane",
      activity: {
        state: mapPaneState(structural.state),
        reason: structural.reason,
        evidenceSource: "pane_heuristic",
        sampledAt: structural.observedAt,
        evidence: structural.evidence,
      },
    };
  }
  return null;
}

/** A Codex seat's pane-confirmed permission names the command it asks about, as the pane reading does: the confirmation
 *  records only that a prompt is on screen. Only a pane reading taken at or after the confirmation, recognized in full as
 *  Codex's command approval, lends its evidence; an earlier one may be an earlier prompt. */
function withCodexApprovalCommand(hook: AgentActivity, structural: StructuralObservation | null, runtime?: string | null): AgentActivity {
  if (runtime !== "codex" || hook.rawEvent !== "PermissionPromptConfirmed" || structural?.state !== "attention"
    || structural.reason !== "permission_prompt" || !isCodexCommandApprovalEvidence(structural.evidence)
    || !(Date.parse(structural.observedAt) >= Date.parse(hook.eventAt ?? hook.sampledAt))) return hook;
  return { ...hook, evidence: structural.evidence };
}

function hookReadOrder(runtime: string | null | undefined): "source" | "arrival" {
  // A community preset's own exit hook can arrive after a newer working post.
  return runtime === "claude-code" || isCommunityHarnessRuntime(runtime) ? "source" : "arrival";
}

/** A seat's activity now from a live hook, else the cached pane reading (hookOrPaneActivity), without terminal motion.
 *  Capture-free. Prompt wakes read it; readSeatActivityAsRigPs adds the motion rig ps applies. */
export function readCurrentSeatActivity(sources: {
  hooks: Pick<AgentActivityStore, "getLatestForNode">;
  structural: { getStructuralActivity(sessionName: string): StructuralObservation | null };
  runtimeOf: (sessionName: string) => string | null;
}, sessionName: string): { activity: AgentActivity | null; runtime: string | null; structural: StructuralObservation | null } {
  const runtime = sources.runtimeOf(sessionName);
  const structural = sources.structural.getStructuralActivity(sessionName);
  const resolved = hookOrPaneActivity(sources.hooks.getLatestForNode({ sessionName,
    order: hookReadOrder(runtime) }), structural, false, runtime);
  return { activity: resolved?.activity ?? null, runtime, structural };
}

/** A seat's activity as rig ps shows it, capture-free: the hook and the cached pane reading, with the cached terminal
 *  motion lifting idle or unknown to running (capturelessSeatActivity), and the same placeholder for a seat with
 *  neither. The provider plan and apply read it for each seat. One rig ps step isn't applied: rig ps reads an idle seat
 *  as unknown when the identity reconciler's verdict says its tmux couldn't be reached (unseenIdleIsUnknown); here such
 *  a seat still reads idle. */
export function readSeatActivityAsRigPs(sources: {
  hooks: Pick<AgentActivityStore, "getLatestForNode"> & Partial<Pick<AgentActivityStore, "latestUnsupersededProviderFailure">>;
  structural: { getStructuralActivity(sessionName: string): StructuralObservation | null };
  motion: { getSeatActivity(sessionName: string): SeatActivity | null };
  runtimeOf: (sessionName: string) => string | null;
  now?: () => Date;
}, sessionName: string): AgentActivity {
  const now = sources.now?.() ?? new Date();
  const runtime = sources.runtimeOf(sessionName);
  const hookActivity = sources.hooks.getLatestForNode({ sessionName, now, order: hookReadOrder(runtime) });
  const { activity, withMotion } = capturelessSeatActivity({ sessionName, runtime, hookActivity,
    structural: sources.structural.getStructuralActivity(sessionName), motion: sources.motion.getSeatActivity(sessionName), now,
    providerFailure: retainedProviderFailure(sources.hooks, { sessionName, runtime, now }, hookActivity) });
  return activity ?? withMotion({ state: "unknown", reason: "no_runtime_hook", evidenceSource: "session_registry",
    sampledAt: now.toISOString(), evidence: null, fallback: true });
}

/**
 * A seat's activity from what the daemon already holds, capture-free, the way rig ps reads it: its newest hook, the
 * cached pane reading and the cached terminal motion (needs_input > running > MOTION > idle / unknown). `activity` is
 * null when there is no hook and no pane verdict; `withMotion` lifts whatever the caller falls back to then.
 */
export function capturelessSeatActivity(input: {
  sessionName: string;
  runtime: string | null | undefined;
  hookActivity: AgentActivity | null | undefined;
  structural: StructuralObservation | null;
  motion: SeatActivity | null;
  now: Date;
  /** The seat's current Claude authentication or billing failure, if any (`retainedProviderFailure`, #3571). */
  providerFailure?: AgentActivity | null;
}): { activity: AgentActivity | null; withMotion: (activity: AgentActivity) => AgentActivity } {
  const { sessionName, runtime, hookActivity, structural, motion } = input;
  const sampledAt = input.now;

  /**
   * Freshness is decided HERE, at read time, from the RAW `lastActivityAt` against the request
   * clock — NEVER from the cached `isActiveWithinWindow` boolean alone.
   *
   * WHY (dev50-guard HOLD on 29ad1b2b9): `SeatActivityService.pollSeat` returns null on a tmux
   * error BEFORE it replaces or deletes the cached record, and `pollAllRunningTmuxSeats` only
   * evicts seats that are no longer running in the DB. A seat still marked running whose tmux read
   * keeps failing therefore KEEPS its last observation forever — including a `true`. Trusting that
   * boolean turned an UNAVAILABLE observation into an affirmative liveness claim: ACTIVITY would
   * report `running` indefinitely after the instrument went dark.
   *
   * That is this ladder's own no-fabrication rule broken in the unwatched direction. Three guards
   * below stop motion inventing `idle` from silence; none of them stopped a dead cache inventing
   * `running`. A silent seat and a seat we can no longer SEE are different states, and only the
   * raw timestamp distinguishes them.
   *
   * Fail CLOSED when the fact cannot be aged (absent or unparseable): an un-ageable affirmative is
   * indistinguishable from a long-dead one, so it must not become a liveness claim.
   *
   * The seat's OWN `silenceWindowSeconds` is the threshold — the same one the service used at poll
   * time. No second threshold is invented here. A negative age (raw fact slightly ahead of the
   * request clock) still reads live, preserving pollSeat's deliberate clock-skew tolerance.
   */
  const motionRunning = (() => {
    if (motion?.isActiveWithinWindow !== true) return false;
    const rawMs = motion.lastActivityAt ? Date.parse(motion.lastActivityAt) : Number.NaN;
    if (!Number.isFinite(rawMs)) return false;
    const ageSeconds = (sampledAt.getTime() - rawMs) / 1000;
    return ageSeconds < motion.silenceWindowSeconds;
  })();

  /**
   * ACTIVITY D1+D2 — precedence below, except for a current typed usage limit:
   *
   *     needs_input > running > MOTION > idle / unknown
   *
   * A current, target-bound complete idle frame is the narrow idle exception to motion below.
   * An explicitly unsupported client version also retains unknown rather than inferring work from redraws.
   * A generic footer or old idle capture is not completed-idle evidence; D2 remains unchanged.
   * Live motion otherwise UPGRADES a verdict of `idle` or `unknown`; it never touches `needs_input` or an
   * already-`running` verdict, and it never MANUFACTURES `idle`. That asymmetry is the whole
   * safety argument, and it is what each half of the defect needs:
   *
   *   D1 (Codex → unknown) is COVERAGE. A Codex seat has no hook, and the structural matcher is
   *     Claude-shaped over a fixed 8-line tail window, so a tall Codex footer pushes the real work
   *     line out of view and the seat falls to `unknown`. Motion is a fact about bytes on the pane,
   *     so it covers every runtime without a matcher per provider — the treadmill this avoids.
   *   D2 (Claude → idle) is PRECEDENCE. A seat that Stopped and then RESUMED still carries the
   *     stale positive `idle` hook as its latest, and the old early-return handed that back as
   *     authoritative before anything else was consulted. A perfect motion source placed further
   *     down the ladder would still have lost to it. Motion has to outrank a POSITIVE idle hook,
   *     not merely an absent one.
   *
   * Why `needs_input` outranks motion: motion cannot tell "working" from "waiting at a prompt" —
   * any per-second redraw keeps the window fresh. If motion outranked a needs_input TEXT verdict,
   * a seat asking for permission would be relabelled `running`, and the parking watch would step
   * over the one seat that is actually blocked.
   *
   * Why motion never yields `idle`: a silent window is not evidence of a quiet agent (a seat can
   * think for a long time without printing). Deriving `idle` from silence would satisfy
   * "not unknown" by relabelling the default, which is the closed union rotting rather than the
   * signal improving. Silence therefore leaves the prior verdict exactly as it was.
   */
  const withMotion = (activity: AgentActivity, currentIdleFrame = false): AgentActivity => {
    if (!motionRunning || activity.reason === "unrecognized_client_version" || (currentIdleFrame && activity.state === "idle")) return activity;
    if (activity.state !== "idle" && activity.state !== "unknown") return activity;
    // A confirmed exit is newer than output from before it. window_activity has second precision,
    // so output in the exit's second cannot establish that the seat ran after the exit either.
    if (activity.rawEvent === "Stop" && isRunnerExit(activity.rawSubtype, runtime ?? null)
      && activity.generationProvenance === "resolved" && activity.stale !== true
      && !(Math.floor(Date.parse(motion?.lastActivityAt ?? "") / 1000) > Math.floor(Date.parse(activity.eventAt ?? "") / 1000))) return activity;
    return {
      state: "running",
      reason: "window_activity_motion",
      evidenceSource: "terminal_activity",
      sampledAt: motion!.lastObservedAt,
      // The RAW `#{window_activity}` timestamp that earned the verdict — a reader can age it
      // against their own clock and see for themselves why this seat reads running.
      evidence: motion!.lastActivityAt ?? null,
      runtime: runtime ?? null,
    };
  };
  const lift = (activity: AgentActivity) => withMotion(activity);

  // Reuse the existing cached capture. Only a complete supported idle frame, bound to this
  // target and started in a later second than the last write, distinguishes idle redraw from resumed work.
  // window_activity has second precision: same-second ordering is unknown. Poll/completion time is not write time.
  const capturedMs = Date.parse(structural?.idleFrame?.captureStartedAt ?? "");
  const unchangedMs = runtime === "codex" ? Date.parse(structural?.codexUnchangedFrame?.captureStartedAt ?? "") : NaN;
  const motionMs = Date.parse(motion?.lastActivityAt ?? "");
  const currentIdleFrame = structural?.state === "agent_idle"
    && ((structural.idleFrame?.sessionName === sessionName
      && structural.idleFrame?.runtime === runtime
      && Number.isFinite(capturedMs) && capturedMs <= sampledAt.getTime()
      && sampledAt.getTime() - capturedMs < DEFAULT_STRUCTURAL_STALE_MS
      && (!motionRunning || (Number.isFinite(motionMs)
        && Math.floor(capturedMs / 1000) > Math.floor(motionMs / 1000))))
      || (runtime === "codex" && Number.isFinite(unchangedMs) && unchangedMs <= sampledAt.getTime()
        && sampledAt.getTime() - unchangedMs < DEFAULT_STRUCTURAL_STALE_MS
        && (!motionRunning || (Number.isFinite(motionMs)
          && Math.floor(unchangedMs / 1000) > Math.floor(motionMs / 1000)))));

  // A current Claude auth or billing failure stands over the pane reading and motion, as a limit does (#3571).
  const providerFailure = providerFailureActivity(input.providerFailure, structural, runtime);
  if (providerFailure) return { activity: providerFailure, withMotion: lift };

  // An idle hook alone still yields to motion (D2); when a current complete idle frame exists, report
  // that frame's provenance instead.
  const resolved = hookOrPaneActivity(hookActivity, structural,
    motionRunning && (currentIdleFrame || structural?.reason === "unrecognized_client_version"), runtime);
  if (resolved?.source === "hook") return { activity: withMotion(resolved.activity), withMotion: lift };
  if (resolved?.source === "limit") return { activity: resolved.activity, withMotion: lift };
  if (resolved?.source === "pane") return { activity: withMotion(resolved.activity, currentIdleFrame), withMotion: lift };

  // No positive hook and no structural verdict. A stale/unknown hook, if one exists, is delivered
  // HONESTLY as-is (unknown/stale) — never upgraded to a quiet-seat verdict on arrival age alone.
  // Live motion DOES upgrade it. A demoted hook is not exotic: a seat whose agent process lacks the
  // relay's launch environment (for example, relaunched outside the product launcher without
  // OPENRIG_RUNTIME or an occupant generation) posts no new hooks, so its newest stored hook can be
  // an old one from a prior tenure, read as generation_mismatch. Product-launched seats carry the
  // generation and post resolvable hooks. Where a hook is demoted, it — not a positive idle one —
  // is what stands between a working seat and a truthful label.
  if (hookActivity) return { activity: withMotion(hookActivity), withMotion: lift };
  return { activity: null, withMotion: lift };
}

export async function attachAgentActivity(
  entries: NodeInventoryEntry[],
  deps: {
    tmuxAdapter: TmuxAdapter;
    activityStore?: AgentActivityStore;
    /** 5b82324b — the cached STRUCTURAL pane observation (SeatStructuralActivityService). READ-only
     *  and capture-FREE: lifts structural motion into the ACTIVITY signal on the DEFAULT path so a
     *  live hook-less/stale-hook seat stops rendering as `unknown`. Absent = the pre-5b behavior. */
    structuralActivity?: { getStructuralActivity(sessionName: string): StructuralObservation | null };
    /** ACTIVITY D1+D2 — the cached MOTION observation (SeatActivityService, tmux
     *  `#{window_activity}` at 1Hz). READ-only and capture-FREE, same as `structuralActivity`.
     *
     *  This signal was already computed per seat and already rendered — in the SEPARATE `TERMINAL`
     *  column, and in the UI's own activity fold (activity-visuals.ts has returned
     *  `{state: "running", source: "terminal_activity"}` on `terminalActive === true` since slice
     *  15). ACTIVITY was the one consumer that never read it, which is why the web UI could show a
     *  seat working while `rig ps` called the same seat `unknown`. Absent = the pre-fix behavior. */
    seatActivity?: { getSeatActivity(sessionName: string): SeatActivity | null };
    now?: Date;
    // OPR.0.4.3 healthz-wedge amplification fix: cheap by default. The per-node
    // tmux `capturePaneContent` fallback (probeSessionActivity) is the storm that
    // amplifies fleet-scale under the CLI `rig ps --nodes` fan-out + the graph/nodes
    // polls. It is ONLY reached for hook-less seats (getLatestForNode returns null),
    // and it uniquely adds ONLY pane-heuristic `needs_input` for those seats — the
    // SeatActivityService snapshot (terminalActive) already serves running/idle at a
    // higher UI precedence, and getLatestForNode serves hook activity (incl.
    // hook-needs_input). So cheap-default skips the capture and emits an HONEST
    // `unknown/no_runtime_hook` placeholder (running/idle then come from the snapshot
    // at render time). Set `captureFallback: true` (via ?full=/?refresh=) to opt into
    // the per-node tmux capture — needs-input surfaces (useNeedsInputSeats, node
    // detail) request it explicitly.
    captureFallback?: boolean;
    captureObserver?: Pick<CaptureObserver, "record">;
    observationBinding?: (entry: NodeInventoryEntry) => Omit<ObservedBinding, "sessionName">;
  },
): Promise<NodeInventoryEntry[]> {
  const sampledAt = deps.now ?? new Date();
  const captureFallback = deps.captureFallback ?? false;
  const attached = await Promise.all(entries.map(async (entry): Promise<NodeInventoryEntry> => {
    // A cached hook, pane sample or motion cannot revive a confirmed absent executor, nor an agent the identity poll
    // proved exited into its shell (agent_exited_to_shell). Preserve the applicable observation without probing.
    if (identityVerdictConfirmsExecutorStopped(entry.identityVerdict) || entry.agentLiveness?.state === "exited") {
      return {
        ...entry,
        agentActivity: {
          state: "unknown",
          reason: entry.identityVerdict!.reason!,
          evidenceSource: entry.identityVerdict!.evidenceSource ?? "tmux_session",
          sampledAt: entry.identityVerdict!.observedAt,
          evidence: entry.canonicalSessionName,
        },
      };
    }
    // ACTIVITY D1+D2 — the MOTION reading, resolved once for the activity ladder below.
    const motion = entry.canonicalSessionName
      ? deps.seatActivity?.getSeatActivity(entry.canonicalSessionName) ?? null
      : null;

    const hookActivity = entry.canonicalSessionName ? deps.activityStore?.getLatestForNode({
      nodeId: entry.nodeId,
      sessionName: entry.canonicalSessionName,
      now: sampledAt,
      order: hookReadOrder(entry.runtime),
    }) : null;
    const structural = entry.canonicalSessionName
      ? deps.structuralActivity?.getStructuralActivity(entry.canonicalSessionName) ?? null
      : null;
    const { activity, withMotion } = capturelessSeatActivity({ sessionName: entry.canonicalSessionName ?? "", runtime: entry.runtime,
      hookActivity, structural, motion, now: sampledAt,
      providerFailure: retainedProviderFailure(deps.activityStore, { nodeId: entry.nodeId, sessionName: entry.canonicalSessionName,
        runtime: entry.runtime, now: sampledAt }, hookActivity) });
    if (activity) return { ...entry, agentActivity: activity };

    if (!captureFallback) {
      // CHEAP DEFAULT — no per-node tmux capture. A hook-less seat's pane-heuristic needs_input
      // still requires ?full/?refresh; running now comes from the capture-FREE motion read above,
      // so the honest `unknown` placeholder is reached only by a seat that is genuinely silent.
      return {
        ...entry,
        agentActivity: withMotion({
          state: "unknown",
          reason: "no_runtime_hook",
          evidenceSource: "session_registry",
          sampledAt: sampledAt.toISOString(),
          evidence: null,
          fallback: true,
        }),
      };
    }

    return {
      ...entry,
      agentActivity: withMotion(await probeSessionActivity({
      sessionName: entry.canonicalSessionName,
      runtime: entry.runtime,
      attachmentType: entry.attachmentType,
      tmuxAdapter: deps.tmuxAdapter,
      now: sampledAt,
      captureObserver: deps.captureObserver,
      binding: deps.captureObserver ? deps.observationBinding?.(entry) : undefined,
      communityHarness: entry.communityHarness?.harness ?? null,
    })),
    };
  }));
  return attached.map((entry) => withFinishedTurn(unseenIdleIsUnknown(entry), deps.activityStore, sampledAt));
}

/** #5275: a Claude seat's newest finished turn that no later sign-in failure followed (latestUnsupersededFinishedTurn), served
 *  as `finishedTurnAt`. The served activity can't carry it: once the Stop hook ages out, the row serves the pane's reading. A
 *  store that can't read it gives null, never a turn; a seat whose executor is confirmed stopped, or another runtime's, gets
 *  nothing. */
function withFinishedTurn(entry: NodeInventoryEntry, store: Partial<Pick<AgentActivityStore, "latestUnsupersededFinishedTurn">> | undefined,
  now: Date): NodeInventoryEntry {
  if (entry.runtime !== "claude-code" || !entry.canonicalSessionName || typeof store?.latestUnsupersededFinishedTurn !== "function"
    || identityVerdictConfirmsExecutorStopped(entry.identityVerdict)) return entry;
  let turn: AgentActivity | null;
  try { turn = store.latestUnsupersededFinishedTurn({ nodeId: entry.nodeId, sessionName: entry.canonicalSessionName, now }); } catch { turn = null; }
  return { ...entry, finishedTurnAt: turn ? turn.eventAt ?? turn.sampledAt : null };
}

/** This sweep couldn't reach the seat's tmux (or its server didn't answer), so whether it still runs is unknown. */
function unseenByTmux(entry: NodeInventoryEntry): boolean {
  return entry.identityVerdict?.reason === "tmux_unavailable" || identityVerdictNotAnswering(entry.identityVerdict);
}

/** A seat whose tmux this sweep couldn't reach may be gone: an idle reading is the last thing it said, not what it is
 *  now, so it reads unknown. Working and waiting readings stay, as the agent's own report of work. */
function unseenIdleIsUnknown(entry: NodeInventoryEntry): NodeInventoryEntry {
  if (!unseenByTmux(entry) || entry.agentActivity?.state !== "idle") return entry;
  return { ...entry, agentActivity: { ...entry.agentActivity, state: "unknown", reason: "tmux_unavailable",
    evidenceSource: "tmux_session", sampledAt: entry.identityVerdict?.observedAt ?? entry.agentActivity.sampledAt } };
}
