import { claudeDenyInsteadOfPromptingStatus, type ClaudeDenyInsteadOfPromptingStatus } from "./claude-permission-rules.js";
import { claudeAutoModeStatus, type ClaudeAutoModeStatus } from "./claude-auto-mode.js";
import { claudeDeniedMcpServersStatus, type ClaudeDeniedMcpServersStatus } from "./claude-denied-mcp-servers.js";
import { readObservedCompactions, type ObservedCompactionsStatus } from "./compaction-observations.js";
import type { ClaudeCompactionEnforcer, ObservedCompaction } from "./claude-compaction-enforcer.js";
import path from "node:path";
import { readSeatReaperSettings, type SeatReaperSettings } from "./seat-reaper-settings.js";
import { homedir } from "node:os";
import { readPlatformEnv } from "./platform-env.js";
import { TerminalPolicyStore } from "./terminal-policy.js";
import { RigRepository } from "./rig-repository.js";
import type { SeatDeliveryGuard } from "./seat-delivery-guard.js";
import { attachTerminalActivityAndWork, deriveCanonicalFromEntry, getNodeInventory, getNodeInventoryEntry, providerFailureSinceLimit, retainedProviderFailure } from "./node-inventory.js";
import type { SeatActivityService } from "./seat-activity-service.js";
import { parseSessionName } from "./session-name.js";
import { recordedRunner, resolveCurrentSessionAddress, sessionCommunityRunnerSelect } from "./session-registry.js";
import type { NodeInventoryEntry, SeatIdentityVerdict } from "./types.js";
import { isNewTeamAutoDefault, NativePermissionStore, type StoredNativePermissionSelection, type ResolvedSeatPermission } from "./native-permission-store.js";
import { AppliedLaunchObservationStore, type StoredAppliedLaunchObservation } from "./applied-launch-observation-store.js";
import { planPermissionAccount, type PermissionAccount } from "./permission-account.js";
import { seatAccountHome, RUNTIME_HOME_VAR, seatRuntimeHome, type HomeRuntime } from "./seat-runtime-home.js";
import { claudeSeatTokenFallbackNotice, claudeSeatTokenFileProblem, readClaudeSeatTokenRef } from "./claude-seat-token.js";
import { unavailablePermissionStop, type PermissionStopStatus } from "./permission-stop-observation.js";
import { latestClaudePermissionMode, type AgentActivityStore } from "./agent-activity-store.js";
import { readRefocusRecord, type RefocusRecord } from "./refocus-record.js";
import { readGuidanceProjection, type GuidanceProjection, type GuidanceSession } from "./guidance-projection.js";
import { readNodeStartupSnapshot, seatGuidanceFile } from "./restore-guidance.js";
import { resolveOpenRigHome } from "../openrig-compat.js";

const SEAT_LOOKUP_GUIDANCE = "List seats with: rig ps --nodes";

export interface SeatStatus {
  inputRoute?: "typed" | "native";
  /** Latest bounded observation across actors, not aggregate pending state or proof a guard ran.
   * Completion applies only to the displayed actor; other actors' pending state is unknown. */
  permission_stop?: PermissionStopStatus;
  /** #4219: compactions the runtime itself reported, by occupant, with the context size before and after each. Unknown
   *  (never 0) for a runtime with no confirmed signal. */
  observed_compactions?: ObservedCompactionsStatus & { managedAttemptContext?: { stage: string; detail: string; counted: false } };
  compaction?: ObservedCompaction & { owedRestore: ReturnType<ClaudeCompactionEnforcer["getOwedRestore"]> };
  /** Claude and Codex seats: what OpenRig's own refocus hook has recorded for this seat, from its state files. Evidence
   *  of what ran, not readiness from configuration. */
  refocus?: RefocusRecord;
  seat_ref: string;
  rig_id: string;
  rig_name: string;
  logical_id: string;
  pod_id: string | null;
  pod_namespace: string | null;
  runtime: string | null;
  /** Configured cwd for future launches; an existing process can still use its old cwd. */
  launch_cwd: string | null;
  /** The registered person who answers this seat's runner permission requests; null when no one is chosen. */
  permissions_to: string | null;
  /** Whether the seat's newest session was launched as a community runner, the kind that submits permission requests. */
  runner: boolean;
  /** #4003: `launched` when OpenRig launched the seat's newest session; `claimed` when it adopted one it didn't launch, which
   *  stop, restart and clean refuse; null with no session or an unreadable record. */
  origin: "launched" | "claimed" | null;
  current_occupant: string | null;
  /** The session status node inventory serves (its sessionStatus, as rig ps --nodes reads it): the record's own status, except
   *  `exited` for a running record whose pane is verified exited, `detached` for a running record whose session is confirmed
   *  missing, and `attached` for a running or detached record of a seat joined from an outside program (`rig attach`). A pane
   *  OpenRig can't confirm as the seat's runtime (a bare shell) keeps it `running`; `lifecycle_state` says how the seat reads. */
  session_status: string | null;
  /** The same capture-free activity projection served by rig ps --nodes. */
  activityState?: NodeInventoryEntry["activityState"];
  /** Beside a held usage limit only: the current sign-in or billing failure (reason, Claude's value, when), as rig ps serves it. */
  agentActivity?: NodeInventoryEntry["agentActivity"];
  /** A seat attached from an outside program (`rig attach`): its liveness is unknown to OpenRig, and its own newest queue
   *  action is the only evidence (node-inventory's externalAttachment). */
  external_attachment?: NonNullable<NodeInventoryEntry["externalAttachment"]>;
  standby_stopped?: true;
  /** The seat is on_demand: it sleeps once its work is done, and new work wakes it (node-inventory's onDemand). */
  on_demand?: true;
  /** Whether an on_demand seat actually sleeps here now: `on`, or why not (seat scaling is off, observe only, its rig is
   *  protected), or `unknown` when the settings can't be read. Only present with `on_demand`. */
  on_demand_sleep?: "on" | "seat_scale_off" | "observe_only" | "rig_protected" | "reaper_stopped" | "unknown";
  /** With `reaper_stopped`: the reaper's recorded end (reap-cap, failed-passes, stop_uncertain), which stops all sleeping
   *  until it's cleared (seat-scaling.md). */
  reaper_end?: string;
  /** With `on`, for an awake on_demand seat: the reaper's latest reason for leaving it awake (input-not-empty,
   *  quiet-window, pending-work, ineligible, defer-probe-failed, post-compact-stage-owed), when it has one. */
  reaper_decision?: string;
  /** The seat's state as `rig ps --nodes` shows it (node-inventory's lifecycleState): `attention_required`, never
   *  `running`, while startup needs attention or the pane's process identity down-ranks it. */
  lifecycle_state: NodeInventoryEntry["lifecycleState"];
  /** Beside the lifecycle, as `rig ps --nodes` reads it (node-inventory's agentLiveness): the current identity check saw a
   *  shell in the pane's foreground and didn't verify the seat's agent. Absent otherwise. */
  agent_liveness?: NonNullable<NodeInventoryEntry["agentLiveness"]>;
  /** Beside the startup status, as `rig ps --nodes` reads it (node-inventory's conversationUnverified, #4443). */
  conversation_unverified?: NonNullable<NodeInventoryEntry["conversationUnverified"]>;
  session_reason: SeatIdentityVerdict["reason"];
  startup_status: NodeInventoryEntry["startupStatus"];
  occupant_lifecycle: NodeInventoryEntry["occupantLifecycle"];
  continuity_outcome: NodeInventoryEntry["continuityOutcome"];
  handover_result: NodeInventoryEntry["handoverResult"];
  previous_occupant: string | null;
  handover_at: string | null;
  restore_outcome: NodeInventoryEntry["restoreOutcome"];
  /** Claude, Codex and Pi seats: the home (and with it the login) configured for the seat's launches. Configured, not
   *  proof of which login a running process holds. `ignored` is a declared value that isn't an absolute path;
   *  `launchWrapper` is present when a wrapper runs around the harness and may override `variable` at launch. */
  runtime_home?: {
    variable: "CLAUDE_CONFIG_DIR" | "CODEX_HOME" | "PI_CODING_AGENT_DIR";
    home: string | null;
    source: "member" | "rig" | "account-switch" | "daemon" | "native_default";
    ignored?: { source: "member" | "rig" | "account-switch"; value: string };
    launchWrapper?: string[];
    effectiveHome?: "unverified";
  };
  /** A Claude seat's own subscription token: its reference (never the value), and whether the file would give Claude the
   *  token at the next launch. When it wouldn't, Claude starts on the config dir's stored login, and `notice` says so. */
  claude_token?: { kind?: "api-key"; label: string; token_file: string; file: "readable" | "unusable"; problem?: string; notice?: string };
  /** A running Claude or Codex seat: OpenRig's blocks in its guidance file, set against when the running agent loaded
   *  that file. Whether a block could be in the agent's context, never whether the agent read it. */
  guidance?: GuidanceProjection;
  terminalPolicy: ReturnType<TerminalPolicyStore["account"]> | { state: "unknown"; error: string };
  permissions: {
    selectionState: "explicit" | "automatic" | "inherit" | "unknown";
    desired: StoredNativePermissionSelection | null;
    lastLaunchArguments: StoredAppliedLaunchObservation | null;
    nativeEffect: "unverified";
    error?: string;
    effective?: ResolvedSeatPermission;
    /** The planned account for the next fresh managed launch (permission-account.ts); absent when it can't be read. */
    account?: PermissionAccount;
    /** A Claude seat's autoMode block, saved against the last launch's; absent when neither has one. */
    claudeAutoMode?: ClaudeAutoModeStatus;
    claudeDenyInsteadOfPrompting?: ClaudeDenyInsteadOfPromptingStatus;
    claudeDeniedMcpServers?: ClaudeDeniedMcpServersStatus;
  };
}

export type SeatStatusResult =
  | { ok: true; status: SeatStatus }
  | { ok: false; code: "seat_ref_required" | "seat_not_found"; message: string; guidance: string }
  | { ok: false; code: "seat_ambiguous"; message: string; guidance: string; matches: Array<{ rig_name: string; logical_id: string; current_occupant: string | null }> };

interface SeatMatch {
  entry: NodeInventoryEntry;
}

/** #5140: the name a seat command hands the delivery guard. A name the guard resolves stays as written. A logical
 *  pod.member@rig reference becomes its node ID. Send, wake and watchdog delivery don't use this. */
export function seatCommandRef(guard: SeatDeliveryGuard, ref: string): string {
  if (guard.maybeTarget(ref)) return ref;
  return new SeatStatusService({ rigRepo: new RigRepository(guard.db) }).logicalSeatNodeId(ref) ?? ref;
}

export class SeatStatusService {
  private rigRepo: RigRepository;
  private env: NodeJS.ProcessEnv;
  private nativeHome: string | undefined;
  private compactionEnforcer?: Pick<ClaudeCompactionEnforcer, "recoverSeat" | "observedCompaction" | "getOwedRestore">;
  private activityStore?: Pick<AgentActivityStore, "getPermissionStopForNode"> & Partial<Pick<AgentActivityStore, "latestUnsupersededProviderFailure">>;
  private seatActivity?: SeatActivityService;
  /** The reaper's settings, read for an on_demand seat's line (a test seam; production reads the config). */
  private readReaperSettings: () => SeatReaperSettings;
  /** The seat reaper's latest decision for a seat (SeatReaperService.decisionFor), when the reaper runs here. */
  private reaperDecision?: (nodeId: string) => { decision: string; at: number } | null;

  constructor(deps: { rigRepo: RigRepository; env?: NodeJS.ProcessEnv; compactionEnforcer?: SeatStatusService["compactionEnforcer"];
    activityStore?: SeatStatusService["activityStore"]; seatActivity?: SeatActivityService; readReaperSettings?: () => SeatReaperSettings;
    reaperDecision?: (nodeId: string) => { decision: string; at: number } | null }) {
    this.reaperDecision = deps.reaperDecision;
    this.readReaperSettings = deps.readReaperSettings ?? (() => readSeatReaperSettings());
    this.activityStore = deps.activityStore;
    this.seatActivity = deps.seatActivity;
    this.compactionEnforcer = deps.compactionEnforcer;
    this.rigRepo = deps.rigRepo;
    this.env = deps.env ?? process.env;
    // Production startup pins HOME to os.homedir(), rather than the launching
    // shell's HOME. Explicit test/environment inputs retain their own roots.
    this.nativeHome = deps.env === undefined ? homedir()
      : (process.platform === "win32" ? readPlatformEnv(deps.env, "USERPROFILE") : undefined) || readPlatformEnv(deps.env, "HOME");
  }

  /** An on_demand seat's line: whether it sleeps here now, from the settings and the reaper's recorded end. */
  private onDemandLine(rigName: string | null | undefined, awakeNodeId: string | null): Pick<SeatStatus, "on_demand" | "on_demand_sleep" | "reaper_end" | "reaper_decision"> {
    let end: string | null = null;
    try {
      end = (this.rigRepo.db.prepare("SELECT terminal_reason FROM seat_reaper_control WHERE singleton = 1").get() as { terminal_reason: string | null } | undefined)?.terminal_reason ?? null;
    } catch { end = null; }
    const sleep = onDemandSleep(rigName, this.readReaperSettings);
    if (sleep === "on" && end) return { on_demand: true, on_demand_sleep: "reaper_stopped", reaper_end: end };
    let decision: string | null = null;
    try { decision = sleep === "on" && awakeNodeId ? this.reaperDecision?.(awakeNodeId)?.decision ?? null : null; } catch { decision = null; }
    return { on_demand: true, on_demand_sleep: sleep, ...(decision ? { reaper_decision: decision } : {}) };
  }

  getStatus(seatRef: string): SeatStatusResult {
    const ref = seatRef.trim();
    if (!ref) {
      return { ok: false, code: "seat_ref_required", message: "seat reference is required", guidance: SEAT_LOOKUP_GUIDANCE };
    }

    const matches = this.findMatches(ref);
    if (matches.length === 0) {
      return { ok: false, code: "seat_not_found", message: `Seat "${ref}" not found`, guidance: SEAT_LOOKUP_GUIDANCE };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        code: "seat_ambiguous",
        message: `Seat "${ref}" matched multiple nodes`,
        guidance: SEAT_LOOKUP_GUIDANCE,
        matches: matches.map(({ entry }) => ({
          rig_name: entry.rigName,
          logical_id: entry.logicalId,
          current_occupant: entry.canonicalSessionName,
        })),
      };
    }

    return { ok: true, status: this.projectStatus(ref, matches[0]!.entry) };
  }

  /** Whether a reference names a seat here (one or several), by getStatus's own match, without reading any seat's status. */
  namesSeat(seatRef: string): boolean {
    const ref = seatRef.trim();
    return ref !== "" && this.findMatches(ref).length > 0;
  }

  /** The node a logical seat reference (pod.member@rig) names by this lookup; null for any other spelling, or
   *  unless exactly that one logical seat matches. */
  logicalSeatNodeId(seatRef: string): string | null {
    const ref = seatRef.trim();
    const parsed = parseSessionName(ref);
    if (parsed.kind !== "canonical" || !parsed.member.includes(".")) return null;
    const matches = this.findMatches(ref);
    return matches.length === 1 && matches[0]!.entry.logicalId === parsed.member ? matches[0]!.entry.nodeId : null;
  }

  getStatusByNodeId(nodeId: string): SeatStatusResult {
    const id = nodeId.trim();
    if (!id) return { ok: false, code: "seat_ref_required", message: "node ID is required", guidance: SEAT_LOOKUP_GUIDANCE };
    const row = this.rigRepo.db.prepare(`SELECT n.rig_id FROM nodes n JOIN rigs r ON r.id = n.rig_id
      WHERE n.id = ? AND r.archived_at IS NULL`).get(id) as { rig_id: string } | undefined;
    const entry = row && this.entryForNode(row.rig_id, id);
    if (!entry) return { ok: false, code: "seat_not_found", message: `Node "${id}" not found in an active rig.`, guidance: SEAT_LOOKUP_GUIDANCE };
    return { ok: true, status: this.projectStatus(entry.canonicalSessionName ?? deriveCanonicalFromEntry(entry) ?? entry.logicalId, entry) };
  }

  private findMatches(ref: string): SeatMatch[] {
    // A name delivery resolves is the seat delivery reaches. Delivery tries a current binding's exact tmux session first, then
    // the derived address (session-registry.ts resolveCurrentSessionAddress, used by session-transport's resolveSessions). An
    // attached tmux session can keep a name whose "@" part isn't its rig (self-attach keeps the session's own name), which the
    // member@rig parse below can't place. Registration refuses a tmux name that is another seat's address (pod-member@rig),
    // but not one spelled like another seat's dotted logical id (pod.member@rig): when a seat's tmux session holds that exact
    // name, this finds that seat, as delivery does, where the parse found the dotted id's owner. A caller that has already
    // chosen a node reads it by id (getStatusByNodeId) or names it by its address. No single current match leaves the parse
    // to decide, as before.
    const current = this.currentSeat(ref);
    if (current) return [{ entry: current }];
    // OPR.0.4.6.MH1 FR-8: the shared parse contract (greedy first-@ rig).
    const parsed = parseSessionName(ref);
    if (parsed.kind === "canonical") {
      const localRef = parsed.member;
      const rigName = parsed.rig;
      const rigs = this.rigRepo.findUnarchivedRigsByName(rigName);
      return rigs.flatMap((rig) => this.entriesForRig(rig.id).filter((entry) =>
        entry.canonicalSessionName === ref
        || deriveCanonicalFromEntry(entry) === ref
        || entry.logicalId === localRef
      ).map((entry) => ({ entry })));
    }

    return this.rigRepo.listRigs().flatMap((rig) =>
      this.entriesForRig(rig.id).filter((entry) =>
        entry.canonicalSessionName === ref || entry.logicalId === ref
      ).map((entry) => ({ entry }))
    );
  }

  /** The seat a name reaches through a current binding, as delivery reaches it: a current session's exact tmux name, then the
   *  derived address (resolveCurrentSessionAddress). Null when none or several. Status reads it first; the lifecycle verbs read
   *  it for a name their member@rig parse places nowhere (seat-lifecycle-service.ts resolveSeat). */
  currentSeat(ref: string): NodeInventoryEntry | null {
    let current: ReturnType<typeof resolveCurrentSessionAddress>;
    // A read model without bindings or sessions has no current binding to resolve.
    try { current = resolveCurrentSessionAddress(this.rigRepo.db, ref); } catch { return null; }
    if (!current) return null;
    const row = this.rigRepo.db.prepare(`SELECT n.rig_id FROM nodes n JOIN rigs r ON r.id = n.rig_id
      WHERE n.id = ? AND r.archived_at IS NULL`).get(current.nodeId) as { rig_id: string } | undefined;
    return (row && this.entryForNode(row.rig_id, current.nodeId)) ?? null;
  }

  private entryForNode(rigId: string, nodeId: string): NodeInventoryEntry | undefined {
    const db = this.rigRepo.db;
    const entry = getNodeInventoryEntry(db, rigId, nodeId);
    return entry && this.seatActivity
      ? attachTerminalActivityAndWork([entry], { db, seatActivity: this.seatActivity })[0]
      : entry;
  }

  private entriesForRig(rigId: string): NodeInventoryEntry[] {
    const entries = getNodeInventory(this.rigRepo.db, rigId);
    return this.seatActivity ? attachTerminalActivityAndWork(entries, { db: this.rigRepo.db, seatActivity: this.seatActivity }) : entries;
  }

  private projectStatus(seatRef: string, entry: NodeInventoryEntry): SeatStatus {
    return {
      permission_stop: this.permissionStopStatus(entry),
      ...this.compactionStatus(entry),
      observed_compactions: this.observedCompactions(entry),
      ...this.refocusStatus(entry),
      seat_ref: seatRef,
      inputRoute: this.rigRepo.getNodeInputRoute(entry.nodeId),
      rig_id: entry.rigId,
      rig_name: entry.rigName,
      logical_id: entry.logicalId,
      pod_id: entry.podId,
      pod_namespace: entry.podNamespace ?? null,
      runtime: entry.runtime,
      launch_cwd: entry.cwd,
      permissions_to: this.rigRepo.getNodePermissionsTo(entry.nodeId),
      runner: this.launchedAsRunner(entry.nodeId),
      origin: this.sessionOrigin(entry.nodeId),
      current_occupant: entry.canonicalSessionName,
      session_status: entry.sessionStatus,
      ...(entry.externalAttachment ? { external_attachment: entry.externalAttachment } : {}),
      ...(entry.standbyStopped ? { standby_stopped: true as const } : {}),
      ...(entry.onDemand ? this.onDemandLine(entry.rigName, entry.standbyStopped ? null : entry.nodeId) : {}),
      lifecycle_state: entry.lifecycleState,
      ...(entry.agentLiveness ? { agent_liveness: entry.agentLiveness } : {}),
      ...(entry.conversationUnverified ? { conversation_unverified: entry.conversationUnverified } : {}),
      ...(entry.activityState !== undefined ? { activityState: entry.activityState } : {}),
      ...this.providerFailureUnderLimit(entry),
      session_reason: entry.identityVerdict?.reason ?? null,
      startup_status: entry.startupStatus,
      occupant_lifecycle: entry.occupantLifecycle,
      continuity_outcome: entry.continuityOutcome,
      handover_result: entry.handoverResult,
      previous_occupant: entry.previousOccupant,
      handover_at: entry.handoverAt,
      restore_outcome: entry.restoreOutcome,
      ...this.runtimeHomeStatus(entry.nodeId, entry.runtime, entry.launchWrapper),
      ...this.claudeTokenStatus(entry.nodeId, entry.runtime),
      ...this.guidanceStatus(entry),
      permissions: this.permissionStatus(entry.nodeId, entry.runtime, entry.canonicalSessionName ?? deriveCanonicalFromEntry(entry) ?? seatRef),
      terminalPolicy: this.terminalPolicyStatus(entry.nodeId, entry.runtime),
    };
  }

  /** #99: beside a held usage limit, the current sign-in or billing failure the rollup serves for it (servedUnderUsageLimit):
   *  the occupant's last one no newer turn superseded, no older than the limit. Waiting for the reset won't fix it, so the
   *  status carries it as the seat's activity. A question the oracle counts stays the activity, and a seat whose executor is
   *  confirmed stopped has no activityState, so neither gets one. */
  private providerFailureUnderLimit(entry: NodeInventoryEntry): { agentActivity?: NodeInventoryEntry["agentActivity"] } {
    const state = entry.activityState;
    if (!state?.usageLimit || state.needsInput.count > 0) return {};
    try {
      const failure = retainedProviderFailure(this.activityStore, { nodeId: entry.nodeId, sessionName: entry.canonicalSessionName,
        runtime: entry.runtime, now: new Date() }, null);
      return failure && providerFailureSinceLimit(failure, state.usageLimit, entry.runtime) ? { agentActivity: failure } : {};
    } catch { return {}; }
  }

  private permissionStopStatus(entry: NodeInventoryEntry): PermissionStopStatus {
    try {
      const observed = entry.canonicalSessionName ? this.activityStore?.getPermissionStopForNode(entry.nodeId, entry.canonicalSessionName) : undefined;
      return entry.occupantLifecycle === "active" && entry.sessionStatus === "running" ? observed ?? unavailablePermissionStop()
        : unavailablePermissionStop();
    }
    catch { return unavailablePermissionStop(); }
  }

  private refocusStatus(entry: NodeInventoryEntry): Pick<SeatStatus, "refocus"> {
    if ((entry.runtime !== "claude-code" && entry.runtime !== "codex") || !entry.canonicalSessionName) return {};
    // The same home the hook resolves (refocus.cjs), by the shared rule.
    const home = resolveOpenRigHome(this.env);
    return { refocus: readRefocusRecord(home, entry.canonicalSessionName, entry.resumeToken ?? null) };
  }

  private guidanceStatus(entry: NodeInventoryEntry): Pick<SeatStatus, "guidance"> {
    if ((entry.runtime !== "claude-code" && entry.runtime !== "codex") || entry.sessionStatus !== "running" || !entry.cwd) return {};
    const db = this.rigRepo.db;
    let recorded: string | null = null;
    try { recorded = readNodeStartupSnapshot(db, entry.nodeId)?.guidanceFile ?? null; } catch { /* the runtime's default file */ }
    const file = seatGuidanceFile(entry.runtime, entry.cwd, this.rigRepo.getRigClaudeManagedBlockFile(entry.rigId), recorded);
    if (!file) return {};
    let session: GuidanceSession | null = null;
    try {
      const row = db.prepare("SELECT origin, created_at, startup_completed_at FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1")
        .get(entry.nodeId) as { origin: string; created_at: string | null; startup_completed_at: string | null } | undefined;
      if (row && (row.origin === "claimed" || row.origin === "launched")) session = { origin: row.origin, createdAt: row.created_at, startupCompletedAt: row.startup_completed_at };
    } catch { /* no session to place the blocks against: they read unknown */ }
    return { guidance: readGuidanceProjection({ db, file, runtime: entry.runtime, session }) };
  }

  /** The count is only what the runtime reported. A managed attempt or its pre-compact step shows a compaction was asked for
   *  or prepared, not that it happened: it rides beside the count as context and is never counted. */
  private observedCompactions(entry: NodeInventoryEntry): ObservedCompactionsStatus & { managedAttemptContext?: { stage: string; detail: string; counted: false } } {
    const observed = readObservedCompactions(this.rigRepo.db, entry.nodeId, entry.runtime);
    const managed = this.compactionStatus(entry).compaction;
    return managed ? { ...observed, managedAttemptContext: { stage: managed.stage, detail: managed.detail, counted: false } } : observed;
  }

  private compactionStatus(entry: NodeInventoryEntry): Pick<SeatStatus, "compaction"> {
    const enforcer = this.compactionEnforcer, session = entry.canonicalSessionName;
    if (!enforcer || entry.runtime !== "claude-code" || !session) return {};
    enforcer.recoverSeat({ sessionName: session, cwd: entry.cwd, runtime: entry.runtime });
    const observed = enforcer.observedCompaction(session);
    return observed ? { compaction: { ...observed, owedRestore: enforcer.getOwedRestore(session) } } : {};
  }

  /** #4003: whether OpenRig launched the seat's newest session, or adopted one it didn't launch (stop, restart and clean
   *  refuse those); null with no session, or when the record can't be read. */
  private sessionOrigin(nodeId: string): "launched" | "claimed" | null {
    try {
      const row = this.rigRepo.db.prepare("SELECT origin FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1")
        .get(nodeId) as { origin: string | null } | undefined;
      return row?.origin === "claimed" || row?.origin === "launched" ? row.origin : null;
    } catch { return null; }
  }

  private launchedAsRunner(nodeId: string): boolean {
    const db = this.rigRepo.db;
    const row = db.prepare(`SELECT ${sessionCommunityRunnerSelect(db)} AS community_runner FROM sessions s WHERE s.node_id = ? ORDER BY s.id DESC LIMIT 1`)
      .get(nodeId) as { community_runner: number | null } | undefined;
    return recordedRunner(row?.community_runner);
  }

  private runtimeHomeStatus(nodeId: string, runtime: string | null, launchWrapper?: readonly string[]): Pick<SeatStatus, "runtime_home"> {
    if (!runtime || !Object.hasOwn(RUNTIME_HOME_VAR, runtime)) return {};
    const variable = RUNTIME_HOME_VAR[runtime as HomeRuntime];
    const own = seatRuntimeHome(this.rigRepo.db, nodeId, runtime as HomeRuntime);
    const ignored = own.ignored ? { ignored: own.ignored } : {};
    const wrapper = launchWrapper?.length ? { launchWrapper: [...launchWrapper], effectiveHome: "unverified" as const } : {};
    if (own.home && own.source) return { runtime_home: { variable, home: own.home, source: own.source, ...wrapper } };
    // The daemon's explicit value, as its launches pass it on; else the runtime's native default under HOME.
    const daemon = runtime === "pi" ? undefined : readPlatformEnv(this.env, variable);
    if (daemon) return { runtime_home: { variable, home: daemon, source: "daemon", ...ignored, ...wrapper } };
    const home = this.nativeHome;
    // Unconfigured Pi uses its managed seat directory, not the operator's ~/.pi/agent login.
    const native = home && runtime !== "pi" ? path.join(home, runtime === "codex" ? ".codex" : ".claude") : null;
    return { runtime_home: { variable, home: native, source: "native_default", ...ignored, ...wrapper } };
  }

  /** Report a Claude token's stored reference and file availability without reading its value or verifying the login. */
  private claudeTokenStatus(nodeId: string, runtime: string | null): Pick<SeatStatus, "claude_token"> {
    if (runtime !== "claude-code") return {};
    const ref = readClaudeSeatTokenRef(this.rigRepo.db, nodeId);
    if (!ref) return {};
    const problem = claudeSeatTokenFileProblem(ref);
    return { claude_token: { ...(ref.kind ? { kind: ref.kind } : {}), label: ref.label, token_file: ref.tokenFile, file: problem ? "unusable" : "readable",
      ...(problem ? { problem, notice: seatAccountHome(this.rigRepo.db, nodeId, "claude-code")
        ? "The selected account token is unusable; no agent will start." : claudeSeatTokenFallbackNotice(ref, problem) } : {}) } };
  }

  private terminalPolicyStatus(nodeId: string, runtime: string | null): SeatStatus["terminalPolicy"] {
    try { return new TerminalPolicyStore(this.rigRepo.db).account(nodeId, runtime); }
    catch (error) { return { state: "unknown", error: (error as Error).message }; }
  }

  private permissionStatus(nodeId: string, runtime: string | null | undefined, seat: string): SeatStatus["permissions"] {
    const lastLaunchArguments = new AppliedLaunchObservationStore(this.rigRepo.db).readCurrent(nodeId);
    // Without a plan, whether the next launch is in auto mode is unknown, not false.
    const autoModeStatus = (account?: PermissionAccount) => {
      const status = runtime === "claude-code" ? claudeAutoModeStatus(this.rigRepo.db, nodeId, lastLaunchArguments?.claudeAutoMode,
        account ? /--permission-mode auto\b/.test(account.nativeArgument ?? "") : undefined) : undefined;
      const denied = runtime === "claude-code" ? claudeDeniedMcpServersStatus(this.rigRepo.db, nodeId,
        lastLaunchArguments?.claudeDeniedMcpServers, lastLaunchArguments?.claudeDeniedMcpNotApplied) : undefined;
      const prompts = runtime === "claude-code" ? claudeDenyInsteadOfPromptingStatus(this.rigRepo.db, nodeId, lastLaunchArguments?.claudeDenyInsteadOfPrompting) : undefined;
      return { ...(status ? { claudeAutoMode: status } : {}), ...(prompts ? { claudeDenyInsteadOfPrompting: prompts } : {}), ...(denied ? { claudeDeniedMcpServers: denied } : {}) };
    };
    // Each fact is read on its own, so one that can't be read doesn't hide the others.
    const store = new NativePermissionStore(this.rigRepo.db);
    let desired: ReturnType<NativePermissionStore["read"]> | undefined;
    let effective: ReturnType<NativePermissionStore["resolve"]> | undefined;
    let account: PermissionAccount | undefined;
    const errors: string[] = [];
    try { desired = store.read(nodeId); } catch (error) { errors.push((error as Error).message); }
    try { if (runtime) effective = store.resolve(nodeId, runtime); } catch (error) { errors.push((error as Error).message); }
    try { account = planPermissionAccount(this.rigRepo.db, nodeId, seat, runtime ?? null); } catch (error) { errors.push((error as Error).message); }
    // The mode Claude itself reports from this occupant's hooks: what the seat runs in, not what its launch asked for.
    const claudeModeNow = runtime === "claude-code" ? latestClaudePermissionMode(this.rigRepo.db, nodeId) : null;
    return { selectionState: desired === undefined ? "unknown" : isNewTeamAutoDefault(desired) ? "automatic" : desired ? "explicit" : "inherit", desired: desired ?? null, lastLaunchArguments,
      nativeEffect: "unverified", ...(effective ? { effective } : {}), ...(account ? { account } : {}),
      ...(claudeModeNow ? { claudeModeNow } : {}),
      ...(errors.length ? { error: errors.join("; ") } : {}), ...autoModeStatus(account) };
  }

}

/** Whether an on_demand seat of this rig sleeps now, from the reaper's settings: the flag alone doesn't make it sleep. */
export function onDemandSleep(rigName: string | null | undefined, read: () => SeatReaperSettings = readSeatReaperSettings):
  "on" | "seat_scale_off" | "observe_only" | "rig_protected" | "unknown" {
  let settings: SeatReaperSettings;
  try { settings = read(); } catch { return "unknown"; }
  if (!settings.enabled) return "seat_scale_off";
  if (settings.observe) return "observe_only";
  if (!rigName || rigName === "coordination" || settings.protectedRigs.includes(rigName)) return rigName ? "rig_protected" : "unknown";
  return "on";
}
