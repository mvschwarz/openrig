import { isPerSeatRoleStartupFile } from "./managed-blocks.js";
import type { Binding, StartupFile } from "./types.js";
import type { ClaudeFragmentEntry, ProjectionPlan } from "./projection-planner.js";
import type { ClaudeResumeRotation } from "./native-process-lineage.js";

// -- Bridge type: NodeBinding extends Binding with cwd --
// Interim repo type. The current repo only has Binding in types.ts.
// The startup orchestrator (AS-T07) constructs NodeBinding from Binding + node.cwd.

export interface NodeBinding extends Binding {
  environmentRestore?: NonNullable<import("./types.js").SnapshotData["environmentBindingsByNode"]>[string];
  cwd: string;
  /** In-place Claude continuation only: executable observed before the old process exits. */
  claudeExecutable?: string;
  /** #3766: with a kept pane's `claudeExecutable` (a resolved file), the installation's launcher carried forward from the
   *  running Claude: its launch record, or a reconstruction from its command line and PATH. */
  claudeLauncher?: { path: string; how: string; reconstructed: boolean };
  claudeScript?: string;
  claudeLaunch?: import("./claude-continuation-launch.js").ClaudeContinuationLaunch;
  /** Resolved startup selection for the launch, when it can differ from the saved seat. */
  claudeActivitySelected?: boolean;
  model?: string;
  effort?: string;
  /** Claude-only, session-scoped Advisor model. */
  advisor?: string;
  codexConfigProfile?: string;
  /** Shared by all guidance writes and configuration reads belonging to this launch. */
  codexGuidance?: import("./codex-guidance-budget.js").CodexGuidanceObservation;
  /** #875: the file this launch merges its managed guidance blocks into, chosen once at a fresh launch
   *  (`guidanceFileFor`) or carried from a restore's saved startup context. Null means the rule's file in `cwd`;
   *  undefined means not chosen yet. */
  guidanceFile?: string | null;
  /** #875: this fresh launch carries its managed guidance as launch developer instructions (Codex), not in a file. */
  guidanceLaunchInstructions?: boolean;
  /** A staged account-home selection; null explicitly returns to configured defaults before commit. */
  accountHome?: string | null;
  accountToken?: import("./claude-seat-token.js").ClaudeSeatTokenRef | null;
  claudePermissions?: import("./claude-permission-rules.js").ClaudePermissionRules;
  /** #3245: `launch.claude_sideload` as this launch's operation read it, set by the startup orchestrator and the successor
   *  launcher. Off, the Claude launch allows reading the seat's skill list and skills, and forwards no plugin folders. */
  claudeSideload?: boolean;
  /** The seat's Claude `autoMode` block, read live; composed into the launch's one --settings value. */
  claudeAutoMode?: import("./claude-auto-mode.js").ClaudeAutoModeChoice;
  claudeMcp?: import("./claude-mcp.js").ClaudeMcp;
  /** A staged runtime switch's target selection; [] means none. Never saved before cutover. */
  roleMcpEntries?: readonly import("./projection-planner.js").ProjectionEntry[];
  launchWrapper?: readonly string[];
  /** A Codex seat's own permission envelope, read live; emitted instead of the posture decision. */
  codexPermissions?: import("./codex-member-permissions.js").CodexMemberPermissions;
  /** Rebuild only: a process/conversation-bound native predecessor policy. */
  codexRebuildPermissions?: import("./codex-rebuild-permissions.js").CodexPermissionEnvelope;
  /** OPR.0.4.8.3 Seam B: the seat's RESOLVED launch posture from its permission_policy
   * attachment (member > rig precedence, resolved by the core resolver at materialize /
   * restore). Absent = no policy attached → the env-driven floor/YOLO decision stands.
   * Present = authoritative for this seat (overrides the env read in BOTH directions). */
  launchPosture?: "floor" | "full_bypass" | "auto";
  /** Explicit Claude native mode; checked against the bound managed executable. */
  permissionMode?: string;
  /** Only a recorded automatic new-team choice may use its prior defaults when capability discovery is unavailable. */
  automaticPermissionFallback?: import("./native-permission-selection.js").AutomaticPermissionFallback;
  /** Persisted rig opt-in to per-launch warning acceptance, only at full_bypass. */
  nonInterruptive?: boolean;
  /** Launch-only operational default, derived from the persisted kernel rig and explicit selections. */
  kernelAuthority?: boolean;
  /** Derived at launch only when no authored policy, seat choice or native profile applies. */
  teamPermissionDefault?: boolean;
  /** A Claude seat on Claude's own mode (native-permission-store): its launch passes no
   *  permission flag, so the person's settings, else Claude's built-in Auto where available, else Manual decide. */
  claudeNativeDefault?: boolean;
  /** Reserved successor generation; current tenure remains the input fence until commit. */
  launchGeneration?: string;
  /** Slice 16: a successor staged beside the seat's current occupant on another runtime. That occupant stays the
   *  bound one until the runtime switch commits. */
  runtimeSwitchFrom?: { runtime: string; session: string; pane: string; generation: string };
  /** A Claude successor's own switch steps (its identity read, the switch's confirmation, its queue reads when it takes
   *  over), as allow rules in its launch's settings, so a seat in Manual doesn't stop at them. Only the Claude adapter reads it. */
  runtimeSwitchAllow?: readonly string[];
  /** The canonical Claude occupant that stays bound while a native fork starts beside it. */
  claudeForkFrom?: { session: string; pane: string; generation: string };
  /** A transient fork binding has its own launch evidence until the canonical binding commits. */
  stagedClaudeFork?: true;
  /** OPR.0.7.0.13: where this seat's skills go, its own storage outside the project (the plugin there is already on the
   *  seat's CLAUDE_CODE_PLUGIN_DIRS). Absent = the project, as before. Only the Claude adapter reads it. */
  seatSkillsRoot?: string;
  /** OPR.0.7.0.13: set when `seatSkillsRoot` is a seat's storage that a link refused: why. Every skill meant for it is then
   *  refused and named (none is written there or into the project), and a selected plugin's bundled skills are named lost. */
  seatSkillsRefused?: string;
  /** OPR.0.7.0.9: this seat's own launch additions, copies in its seat storage. Only the Claude adapters read them. */
  launchAdditions?: import("./seat-launch-additions.js").SeatLaunchAdditions;
  /** #25: the rig's `managed_blocks.claude-code` file. Absent = CLAUDE.md. Only the Claude adapter reads it. */
  claudeManagedBlockFile?: import("./managed-blocks.js").ClaudeManagedBlockFile;
}

// -- Resolved startup file with source-root provenance --

export interface ResolvedStartupFile {
  /** Builder provenance for the implicit culture and authored member overlays; never inferred from a path. */
  origin?: "rig_culture" | "member";
  /** Explicit per-seat role orientation; never inferred from the filename. */
  orientation?: "role";
  path: string;
  absolutePath: string;
  ownerRoot: string;
  deliveryHint: "auto" | "guidance_merge" | "skill_install" | "send_text";
  required: boolean;
  appliesOn: ("fresh_start" | "restore")[];
  /** Optional discriminator; startup artifacts are files only. */
  kind?: "file";
}

// -- Adapter result types --

export interface InstalledResource {
  effectiveId: string;
  category: string;
  installedPath: string;
}

export interface ProjectionResult {
  warnings?: string[];
  projected: string[];
  skipped: string[];
  failed: Array<{ effectiveId: string; error: string }>;
}

export interface StartupDeliveryResult {
  warnings?: string[];
  delivered: number;
  failed: Array<{ path: string; error: string }>;
}

export interface ReadinessResult {
  ready: boolean;
  reason?: string;
  code?: string;
  /** Ready because the pane's process proved the seat with no launch record (#1477): the screen alone would not have. */
  provedWithoutLaunch?: boolean;
}

export const ATTENTION_REQUIRED_READINESS_CODES = new Set([
  "trust_gate",
  "hook_trust_gate",
  "update_gate",
  "login_required",
  "mcp_gate",
  "bypass_consent_gate",
  // Claude's gated-grants backstop (#2820 item 2): approving the folder's pre-approved tool permissions is the person's call.
  "claude_gated_grants_gate",
  // An authored additional working directory needs its own trust decision; never auto-answer it.
  "claude_additional_directory_gate",
  // Claude's resume chooser or picker waits for a person to choose a conversation; startup stops waiting and says so.
  "claude_resume_selection_prompt",
  // Codex auth refusal (stored OAuth token can no longer be refreshed).
  // Defensive: row 6's verifyResumeLaunch patch propagates attention_required
  // through the launch path so the readiness fallback shouldn't see this code,
  // but adding it here keeps the two paths semantically aligned.
  "codex_auth_refusal",
  "codex_client_incompatible",
]);

export function isAttentionRequiredReadinessCode(code: string | undefined): boolean {
  return !!code && ATTENTION_REQUIRED_READINESS_CODES.has(code);
}

/** `resumeRotation`: the rotation recorded with `resumeToken` (#1077), as `rig seat clear-attention` passes it, so a
 *  seat whose Claude continued its conversation under a new id is proved by the process that recorded the rotation. */
export interface ReadinessOptions {
  resumeToken?: string | null;
  resumeRotation?: ClaudeResumeRotation | null;
  /** The poll this check belongs to. An adapter that honours it takes its process listings from the pass, so the
   *  agents checked in one poll share them; an adapter that doesn't reads for itself, as before. */
  observationPass?: import("./process-observation-pass.js").ObservationPass;
}

// -- Harness launch result --

export type HarnessLaunchRecovery = "retry_fresh" | "attention_required";

// `launchedProcess` (Claude resume launches): the first process the launch's own readiness check
// pinned as the one it started, kept even when a later sample saw it replaced (#1077).
export type HarnessLaunchResult = {
  /** Non-secret issuance ID for exact cleanup by later Core readiness owners. Never the token. */
  activityGrantId?: string;
  firstInput?: import("./community-harness-first-input.js").FirstInputPassed;
  /** A community launcher that opts in was handed the seat's declared model as OPENRIG_MODEL: "confirmed" when the launch
   *  command's send succeeded, "uncertain" when typing began and the send then failed. Never proof of the model that runs. */
  modelInput?: { model: string; dispatch: "confirmed" | "uncertain" } } & (
  | { ok: true; resumeToken?: string; resumeType?: string; appliedLaunch?: import("./permission-drift.js").AppliedLaunchObservation;
    /** The fork reopen showed Claude's current composer for the exact launched conversation. */
    claudeReopenReady?: true;
    /** Where resumeToken came from, when not a pane scrape: a community harness's launcher reported it. */
    resumeProvenance?: "launcher" | "passed";
    /** Launch notes for the person, such as a community harness whose launch identity is unavailable. */
    warnings?: string[];
    /** A community launch whose launcher hadn't written its result within the launch wait: that attempt's result file,
     *  kept with the session so a later refresh can read a late record (#4551). */
    launchResultFile?: string;
    launchedProcess?: import("./native-process-lineage.js").ClaudeLaunchedProcess;
    /** Claude: the executable the launch ran (a managed launch's frozen one, or a classic continuation's verified launch
     *  path) and whether it is a #! script (#2341), which a later proof of that launch needs as readiness has it (the
     *  handover recovery, #2985). */
    /** `launcher`: the installation's launcher the launch went through (#3766), when it differs from `path`, the file it
     *  selected (a managed launch runs the file its PATH's `claude` resolved to). */
    /** `script`: a Node-run Claude's script (Windows npm's cli.js), when `path` is the Node that runs it. Node is the
     *  process a proof finds; the script is Claude's file. */
    launchedExecutable?: { path: string; isScript: boolean; script?: string; launcher?: string; launcherHow?: string; launcherReconstructed?: boolean };
    /** A classic launch with no pinned executable: the file its pane shell wrote what its `claude` lookup found to
     *  (`claudeLookupFile`), for the launch's record. */
    classicLookupFile?: string;
    /** Codex (#1524): the native process a managed resume was proven on from Codex's own records. Restore's join
     *  compares the process it verifies later against this one before it reports the seat resumed. */
    resumedProcess?: { pid: number; startedAt: string } }
  // `evidence` carries the last-N pane lines for `attention_required` outcomes
  // so the failure can flow honest evidence through to RestoreNodeResult's
  // attentionEvidence field. Omitted for non-attention recoveries.
  // `missingConversation` is set only when the runtime itself reported that the requested
  // conversation doesn't exist; other `retry_fresh` failures (such as a pane back at its shell)
  // leave it unset.
  | { ok: false; error: string; recovery?: HarnessLaunchRecovery; evidence?: string; missingConversation?: true;
    /** Claude explicitly rejected the exact fork ID in this launch's output. */
    claudeReopenRejected?: true;
    /** The settings sent to a launch retained for attention; absent if native dispatch did not happen. */
    appliedLaunch?: import("./permission-drift.js").AppliedLaunchObservation;
    /** With `recovery: "attention_required"`: the launch notes of the launch kept for attention, which still runs. */
    warnings?: string[];
    /** With `recovery: "attention_required"`: the conversation identity the launch captured before it failed (a fresh or
     *  forked thread whose composer could not be verified). The live conversation keeps running, so its identity is
     *  recorded for resume and inspection. */
    resumeToken?: string;
    resumeType?: string;
    probe?: import("./native-resume-probe-evidence.js").NativeResumeProbeEvidence;
    /** The native resume probe's code for the startup gate that stopped the launch (for example `hook_trust_gate`),
     *  when one did. Reporting only: it changes no recovery decision. */
    gate?: string;
    /** Reporting only, with `gate: "update_gate"`: whether that screen offered a choice (an update prompt with a skip
     *  option) rather than an update already in progress. */
    gateChoice?: boolean;
    /** Reporting only: what the resume verification itself typed into the pane. */
    verifierInput?: "none" | "update_skip_key_sent" | "update_skip_key_failed";
    /** Reporting only: the reported screen is the last one seen before the verification's own input (`verifierInput`);
     *  nothing after that input was observed. */
    screenBeforeInput?: true;
    /** Codex (#1524), reporting only: a managed resume of a known conversation ended without proof and without a gate
     *  on the newest screen (records unread or unknown, or the window ended, whatever the last frame showed). Not set
     *  for a disproved resume (see `resumeMismatch`). The resumed Codex may still be running the conversation.
     *  Claude Code: its managed resume's wait ended with Claude possibly still starting (no gate, no other
     *  occupant). Not set for a sign-in, trust or MCP gate. */
    resumeUnproven?: true;
    /** Codex (#1524), reporting only: the resumed process's own records name a different conversation (`opened`). */
    resumeMismatch?: { opened: string };
    /** Codex, reporting only, with `resumeUnproven` or `resumeMismatch`: `error` without its closing "The session was
     *  preserved; nothing was restarted.", for a caller that did restart the pane (an in-place restart). */
    resumeDetail?: string;
    /** The native fork command was sent, but its child identity is not yet available. */
    forkIdentityPending?: boolean;
    launchedProcess?: import("./native-process-lineage.js").ClaudeLaunchedProcess });

// -- Shared concrete-hint resolver --

/**
 * Resolve 'auto' delivery hint to a concrete hint.
 * Single source of truth — used by both the startup partition and adapter delivery.
 * Rules match existing adapter logic byte-for-byte.
 */
export function resolveConcreteHint(
  path: string,
  content: string,
  orientation?: string,
): "guidance_merge" | "skill_install" | "send_text" {
  // A seat's own role never merges into the file its pod-mates share.
  if (isPerSeatRoleStartupFile(path, orientation)) return "send_text";
  if (path.endsWith("SKILL.md") || content.startsWith("# SKILL")) return "skill_install";
  if (path.endsWith(".md")) return "guidance_merge";
  return "send_text";
}

// -- Runtime adapter contract --

/**
 * Member-level fork-source input translated by the startup orchestrator from
 * the rigspec member's `sessionSource` field. v1 narrow MVP: kind="native_id"
 * only; other shapes are rejected at schema validation today.
 *
 * Adapters that support fork (claude-code, codex) build their respective
 * fork command from this input and capture the NEW post-fork token, never
 * the parent. Adapters that don't support fork (terminal) refuse with a
 * clear runtime-mismatch error.
 */
export interface ForkSource {
  kind: "native_id" | "artifact_path" | "name" | "last";
  value?: string;
  /** Set only by a seat handover: a launch whose new id isn't captured yet still succeeds, with the id
   *  pending, so the handover can commit the ready successor. Every other fork caller keeps the
   *  refusal on a missed capture. */
  pendingIdAllowed?: boolean;
}

/**
 * The five-method runtime adapter contract.
 * Adapters own projection, delivery, harness launch, reconciliation, and readiness.
 * Startup action execution is NOT part of this contract — that belongs
 * to the startup orchestrator after checkReady().
 */
/** Where a launch's managed guidance goes (#875): a file (null: the rule's file in the working directory), or, with
 *  `launchInstructions`, the launch's own developer instructions and no file at all. */
export interface GuidanceChoice { file: string | null; note?: string; launchInstructions?: true }

/** Prepare before typing and await after paste, before Enter. A warning describes a change to the staged text.
 *  Cancel releases the request and must be idempotent. */
export type PreparedInput = (() => Promise<void | string>) & { cancel?: () => void };

export interface RuntimeAdapter {
  /** Optional environment-driver v1 operations. Absence means unsupported; the host launch path is unchanged. */
  readonly environment?: Pick<import("./environment-platform.js").EnvironmentPlatform, "protocolVersion" | "create" | "attach" | "project" | "validate" | "forNode">;
  preflightEnvironmentStartup?(binding: NodeBinding, opts: { resumeToken?: string; resumeType?: string; forkSource?: unknown }): Promise<void>;
  prepareEnvironmentStartup?(files: ResolvedStartupFile[], binding: NodeBinding): Promise<StartupDeliveryResult>;
  /** Claude's managed capability/launch seam, shared with seat selection. */
  readonly claudeManagedLaunch?: import("./claude-managed-launch.js").ClaudeManagedLaunch;
  readonly runtime: string;
  /** Check launch preconditions before an in-place handover ends the predecessor.
   * A concrete conflict refuses; an inconclusive check may allow launch with a warning. */
  preflightLaunch?(binding: NodeBinding, opts?: { forkSource?: ForkSource }): Promise<{ ok: true; warnings?: string[] } | { ok: false; error: string }>;
  /** Native input acknowledgement, when supported. Preparation must precede the paste it acknowledges. */
  prepareInput?(sessionName: string, text: string): PreparedInput;
  /** The file an adapter's project() writes for a skill when it lives outside
   *  the Claude project tree, for "already in place" detection. Absent = the
   *  instantiator's default target. */
  skillTargetPath?(tmuxSession: string | null, effectiveId: string): string | null;
  /** #875: where this seat's managed guidance should go, decided at a fresh launch and recorded with its startup context.
   *  Absent, or a null file, keeps the rule's file in the working directory; a note says why the seat's own file wasn't used. */
  /** `resuming`: a resume, fork or startup continuation. `resumingConversation`: of those, a resume of the seat's own
   *  conversation (a restore or `rig up --existing`), which launches and can carry guidance as a fresh launch does. */
  guidanceFileFor?(binding: NodeBinding, opts?: { resuming?: boolean; resumingConversation?: boolean }): GuidanceChoice | Promise<GuidanceChoice>;

  /** Compare the last complete guidance file this batch wrote against the runtime's effective byte limit.
   * Undefined bytes means nothing was written; an unavailable limit can be reported without failing the write. */

  /** #3039: the guidance block ids the last launch in this tmux session sent as developer instructions, once (the record is
   *  cleared when read, and when a later projection carries guidance). Undefined when that launch sent none or the adapter doesn't carry any. */
  launchGuidanceSent?(tmuxSession: string): string[] | undefined;

  /** Prove operator recovery without submitting a prompt or launching a replacement. */
  verifyRecovery?(input: import("./runtime-recovery.js").RecoveryVerificationInput): Promise<import("./runtime-recovery.js").RecoveryVerificationResult>;

  /** List currently installed/projected resources for a node. */
  listInstalled(binding: NodeBinding): Promise<InstalledResource[]>;

  /** Project resources from a projection plan to the runtime target locations. */
  project(plan: ProjectionPlan, binding: NodeBinding): Promise<ProjectionResult>;

  /** Refresh opted-in fragments before a native start without replaying unrelated projection. */
  refreshRuntimeFragments?(entries: ClaudeFragmentEntry[], binding: NodeBinding): ProjectionResult;

  /** Deliver startup files. Claude's post-launch path can reuse the orchestrator's checked send.
   * The adapter still owns file reads, ordering, provisioning and required/optional errors. An adapter that types a file
   * itself awaits `beforeTyping` first, each time; it throws when that file is held, and nothing is typed then. */
  deliverStartup(files: ResolvedStartupFile[], binding: NodeBinding, sendInteractiveText?: (text: string) => Promise<void>,
    beforeTyping?: () => Promise<void>): Promise<StartupDeliveryResult>;

  /**
   * Launch the harness (claude/codex/terminal) inside the tmux session.
   *
   * `resumeToken` and `forkSource` are mutually exclusive. If both are
   * provided, adapters MUST refuse with a clear error rather than guess.
   * `forkSource` triggers a fork from the named source; the captured
   * resumeToken in the result is the NEW post-fork token, never the parent.
   */
  launchHarness(
    binding: NodeBinding,
    opts: { name: string; resumeToken?: string; forkSource?: ForkSource;
      /** Community opt-in only: the already composed first interactive startup turn. */
      firstInputText?: string;
      /** The saved token's type, when known (a community harness resumes only its own `community:<name>` ids). */
      resumeType?: string;
      /** Gather evidence for a recorded Claude fork during the normal resume. */
      observeClaudeReopen?: boolean;
      /** Explicit selected-history startup rechecks identity at the adapter's actual input boundary. */
      beforeNativeDispatch?: () => boolean;
      /** A successor launched in a reused pane that still holds the retired occupant's output. */
      inPlace?: boolean },
  ): Promise<HarnessLaunchResult>;

  /** Observe an already launched fork without sending input or starting another process. */
  captureForkIdentity?(
    binding: NodeBinding, parentToken: string,
  ): Promise<{ resumeToken: string; resumeType: string } | null>;

  /** Discard an abandoned fork's launch evidence, or adopt it at the committed binding. */
  finishStagedClaudeFork?(staged: NodeBinding, committed?: NodeBinding): void;

  /** Check if the runtime harness is responsive and ready. `options.resumeToken` is the seat's recorded conversation,
   *  passed by a caller that holds the real binding (its pane) and has no launch to ask: the Claude adapter then
   *  proves a banner-less auto-mode screen by that exact conversation (#1477). */
  checkReady(binding: NodeBinding, options?: ReadinessOptions): Promise<ReadinessResult>;
}
