import type { StartupSubmissionDiagnostic } from "./startup-submission-evidence.js";
import type { readSendOutcome } from "./connection-contract.js";
import type { RuntimeHomeRecordRef } from "./seat-runtime-home-record-types.js";

export interface Rig {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
}

export interface Pod {
  id: string;
  rigId: string;
  namespace: string;
  label: string;
  summary: string | null;
  continuityPolicyJson: string | null;
  createdAt: string;
}

export interface ContinuityState {
  podId: string;
  nodeId: string;
  status: "healthy" | "degraded" | "restoring";
  artifactsJson: string | null;
  lastSyncAt: string | null;
  updatedAt: string;
}

export interface Node {
  /** Immutable seat-owned file placement when its current logical name differs from the storage key. */
  seatStorageKey?: string;
  inputRoute?: "typed" | "native";
  id: string;
  rigId: string;
  logicalId: string;
  role: string | null;
  runtime: string | null;
  model: string | null;
  effort?: string | null;
  /** Session-scoped Claude Advisor model; never written to shared Claude settings. */
  advisor?: string | null;
  /** Claude MCP loading for this seat; null/absent preserves the provider default. */
  claudeMcp?: import("./claude-mcp.js").ClaudeMcp | null;
  /** Optional argv prefix wrapping local built-in Pi, Codex and Claude Code launches; null/absent = none. */
  launchWrapper?: string[] | null;
  /** The seat's own process limits (spec `process_limits`, #3253): applied to its new launches; null/absent = none. */
  processLimits?: import("./process-limits.js").ProcessLimits | null;
  /** #3253: the stored process_limits can't be read (kept as stored; only this seat's launch and status are affected). */
  processLimitsError?: string;
  /** #2940: the seat declares keep_alive (resolved member > profile > agent defaults); present only when on. */
  keepAlive?: boolean;
  /** #3416 (3): the seat's status line throttle in seconds (spec `statusline_throttle`, `rig seat set-statusline-throttle`);
   *  null/absent = none. */
  statuslineThrottle?: number | null;
  /** #3871: a Claude seat's Remote Control at startup (spec `claude_remote_control`); null/absent = Claude decides. */
  claudeRemoteControl?: boolean | null;
  /** OPR.0.7.0.7: the seat's explicit effort choice (rig seat set-effort); null = none. */
  effortChoice?: string | null;
  /** Explicit native account-home selection; a path only, not credential data. */
  accountHome?: string | null;
  codexConfigProfile?: string | null;
  /** A Claude seat's own subscription credential, as a reference (operator label and token-file path); null = none. */
  claudeTokenRef?: { label: string; tokenFile: string; kind?: "api-key" } | null;
  /** OPR.0.4.8.3 Seam B: attached permission_policy REF (builtin:<name> or spec-relative custom
   *  path), or null when none is attached (= the floor). */
  permissionPolicy?: string | null;
  /** The member's own declared launch environment (not merged with the rig's), or null. */
  env?: Record<string, string> | null;
  cwd: string | null;
  surfaceHint: string | null;
  workspace: string | null;
  restorePolicy: string | null;
  packageRefs: string[];
  podId: string | null;
  agentRef: string | null;
  profile: string | null;
  label: string | null;
  /** Exact validated RigSpec declaration retained for export/recreate fidelity. */
  sessionSource?: SessionSourceSpec | null;
  resolvedSpecName: string | null;
  resolvedSpecVersion: string | null;
  resolvedSpecHash: string | null;
  occupantLifecycle: OccupantLifecycle | null;
  continuityOutcome: ContinuityOutcome | null;
  handoverResult: HandoverResult;
  previousOccupant: string | null;
  handoverAt: string | null;
  createdAt: string;
}

export interface Edge {
  id: string;
  rigId: string;
  sourceId: string;
  /** Node ID, or the declared address when targetRef is present. */
  targetId: string;
  targetRef?: string;
  kind: string;
  createdAt: string;
}

export interface Binding {
  id: string;
  nodeId: string;
  attachmentType?: "tmux" | "external_cli";
  tmuxSession: string | null;
  tmuxWindow: string | null;
  tmuxPane: string | null;
  externalSessionName?: string | null;
  cmuxWorkspace: string | null;
  cmuxSurface: string | null;
  updatedAt: string;
}

export interface Session {
  id: string;
  nodeId: string;
  sessionName: string;
  status: string;
  resumeType: string | null;
  resumeToken: string | null;
  // OPR.0.4.3.20 FR-3/FR-6 — resume ledger provenance + verification freshness.
  // Optional so pre-45 rows and old serialized snapshots degrade (undefined →
  // treated as missing/unverified in the restore plan), never a crash.
  resumeProvenance?: string | null;
  resumeLastVerified?: string | null;
  resumeLastProbeStatus?: string | null;
  /** On a snapshot's occupant row only: the snapshot was taken before this session's native id was known, and the id was
   *  completed from the session's own record when the snapshot was read (completeOccupantResumeIds). */
  resumeIdFromSessionRecord?: true;
  restorePolicy: string;
  lastSeenAt: string | null;
  createdAt: string;
  origin: "launched" | "claimed";
  startupStatus: "pending" | "ready" | "attention_required" | "failed";
  startupCompletedAt: string | null;
  /** The community harness this session was launched for (selected through its preset); absent otherwise. */
  communityHarness?: string;
}

// -- Event types --

/** What a delivery-evidence record says was admitted: the outbox rows that exist, none, or unknown when they couldn't be read. */
export type DeliveryEvidenceAdmitted = { outboxIds: string[] } | "none" | "unknown";
/** A send's own screen check as it reported it, or nulls when none ran. */
export type DeliveryEvidenceObserved = { outcome: string | null; verified: boolean | null };
/** A seat's current usage-limit reading: when OpenRig recorded it, and the reset it states. */
export type UsageLimitReading = { asOf: string; resetsAt: string };

/** Facts a runner reports about its own process; launch authentication is not independent native verification. */
export interface RunnerObservations {
  session?: { nativeRef: string };
  model?: { id: string };
  context?: { usedTokens?: number; windowTokens?: number; usedPercentage?: number; inputTokens?: number; outputTokens?: number };
}
export interface RunnerObservation {
  nodeId: string;
  sessionRowId: string;
  generation: string;
  runId: string;
  grantId: string;
  family: "observation";
  sequence: number;
  occurredAt: string;
  receivedAt: string;
  observations: RunnerObservations;
}

/** Live: where a request was filed before a later filing (rig queue tag), on queue.updated; all three null when it was unfiled. */
export interface FiledFrom { project: string | null; mission: string | null; slice: string | null }

export type RigEvent =
  | { type: "scope.sources_changed"; scope: string }
  | { type: "proof.judged" | "proof.sources_changed"; scope: string; revision: string }
  | { type: "event.delivery_poisoned"; poisonedSeq: number; error: string; payloadSha: string }
  | { type: "rig.created"; rigId: string }
  // B8 / slice-07 A3 — the durable model-divergence proclamation record: effective vs pinned at the
  // earliest reliable read, with every channel's delivery outcome (delivered/failed/deferred) named.
  | {
      type: "seat.model_divergence";
      rigId: string;
      nodeId: string;
      sessionName: string;
      runtime: string | null;
      pinnedModel: string;
      effectiveModel: string;
      diagnosis: string | null;
      /** Absent on events written before this field existed. When present, a restarted daemon doesn't proclaim it again. */
      occurrenceId?: string;
      channels: Array<{ channel: string; target: string | null; status: string; detail?: string }>;
    }
  | { type: "rig.deleted"; rigId: string }
  | { type: "node.input_route_changed"; rigId: string; nodeId: string; from: "typed" | "native"; to: "typed" | "native"; reason: string; actor: string | null }
  | { type: "node.added"; rigId: string; nodeId: string; logicalId: string }
  | { type: "node.removed"; rigId: string; nodeId: string }
  | { type: "binding.updated"; rigId: string; nodeId: string }
  | { type: "session.status_changed"; rigId: string; nodeId: string; status: string }
  | { type: "session.detached"; rigId: string; nodeId: string; sessionName: string }
  // #3315 — the daemon's tmux server stopped or started answering (terminal-server-reachability.ts): one event per
  // change, never per attempt. The daemon stays up through both; neither event says a seat's session is gone.
  | { type: "tmux.server_gone"; socket: string; cause: string; since: string }
  | { type: "tmux.server_back"; socket: string; since: string; goneSince: string }
  // S5 (OPR.0.5.4.7) — seat-lifecycle audit trail: the three supported seat verbs each persist
  // their mutation with actor + reason in the same transaction as the mutation itself.
  | { type: "node.terminal_policy_changed"; rigId: string; nodeId: string; scope: "seat" | "rig_default"; config: unknown; actor: string; reason: string }
  /** `to: null`: the saved model was cleared (`rig seat set-model --clear`). */
  | { type: "node.model_changed"; actorClass?: string; rigId: string; nodeId: string; logicalId: string; from: string | null; to: string | null; reason: string; operator: string | null }
  | { type: "node.cwd_changed"; rigId: string; nodeId: string; logicalId: string; from: string | null; to: string; reason: string; operator: string | null }
  | { type: "node.launch_wrapper_changed"; rigId: string; nodeId: string; logicalId: string; from: string[] | null; to: string[] | null; reason: string; operator: string | null }
  | { type: "seat.runtime_home_recorded"; rigId: string; nodeId: string; logicalId: string; runtime: string; from: string | null; to: string;
      slot: "account_home" | "member_env"; revision: number; operationId: string; original: string | null; occupantGeneration: string | null;
      reason: string; operator: string | null }
  | { type: "node.effort_changed"; actorClass?: string; rigId: string; nodeId: string; logicalId: string; from: string | null; to: string | null; reason: string; operator: string | null }
  | { type: "node.statusline_throttle_changed"; rigId: string; nodeId: string; logicalId: string; from: number | null; to: number | null; reason: string; operator: string | null }
  /** #4273: names only; the values stay in the seat's saved env. */
  | { type: "node.env_changed"; rigId: string; nodeId: string; logicalId: string; set: string[]; unset: string[]; reason: string; operator: string | null }
  | { type: "node.permissions_to_changed"; rigId: string; nodeId: string; logicalId: string; from: string | null; to: string | null; reason: string; operator: string | null }
  | { type: "node.permission_rules_changed"; rigId: string; nodeId: string; from: unknown; to: unknown; actor: string; reason: string; effect: "future_launches_only" }
  | { type: "node.claude_prompt_handling_changed"; rigId: string; nodeId: string; from: unknown; to: boolean | null; actor: string; reason: string; effect: "future_launches_only" }
  | { type: "node.claude_auto_mode_changed"; rigId: string; nodeId: string; from: unknown; to: unknown; actor: string; reason: string; effect: "future_launches_only" }
  | { type: "node.claude_denied_mcp_servers_changed"; rigId: string; nodeId: string; from: unknown; to: unknown; actor: string; reason: string; effect: "future_launches_only" }
  | { type: "node.permissions_changed"; rigId: string; nodeId: string; from: unknown; to: unknown; actor: string; reason: string; source: "seat_selection"; effect: "future_launches_only"; replaced?: unknown }
  | { type: "node.codex_permissions_changed"; rigId: string; nodeId: string; from: unknown; to: unknown; replaced?: unknown; actor: string; reason: string; effect: "future_launches_only" }
  | { type: "node.codex_profile_changed"; rigId: string; nodeId: string; from: string | null; to: string | null; observation?: unknown; actor: string; reason: string; effect: "future_launches_only" }
  | { type: "node.policy_changed"; rigId: string; nodeId: string; logicalId: string; from: string | null; to: string; launchPosture: "floor" | "full_bypass" | "auto"; reason: string; operator: string }
  | { type: "session.stopped"; rigId: string; nodeId: string; sessionName: string; sessionId?: string; reason: string; operator: string | null; standbyPane?: string; nameHeldElsewhere?: true }
  | import("./seat-reaper-events.js").SeatReapedEvent
  // #2940: the keep_alive supervisor's recovery of a fallen seat. `attempted` is persisted with the attempt's count before
  // its launch starts; `exhausted` once per incident, when the attempts ran out or a launch outcome needs a person.
  | { type: "seat.keep_alive.attempted"; rigId: string; nodeId: string; logicalId: string; incidentId: string; attempts: number }
  | { type: "seat.keep_alive.recovered"; rigId: string; nodeId: string; logicalId: string; incidentId: string; attempts: number; status: string }
  | { type: "seat.keep_alive.exhausted"; rigId: string; nodeId: string; logicalId: string; incidentId: string; attempts: number; status?: string; lastError?: string }
  | { type: "session.cleaned"; rigId: string; nodeId: string; sessionName: string | null; reason: string; operator: string | null; actions: { sessionsExited: string[]; bindingCleared: boolean } }
  | { type: "node.launched"; rigId: string; nodeId: string; logicalId: string; sessionName: string }
  | { type: "topology.roster_recorded"; rigId: string; intendedNodeIds: string[]; source: "materialized_topology" }
  // OPR.0.7.0.5 — in-place restart (same conversation, same pane). Started is persisted before any signal, so
  // a request that waited behind it is refused rather than repeated, and so is one while it runs in this daemon (#4628).
  | { type: "seat.restart_in_place_started"; rigId: string; nodeId: string; logicalId: string; sessionName: string; pane: string; paneShape: "shell_backed" | "direct_native"; oldPid: number; oldStartedAt: string | null; codexHome: string; reason: string; operator: string | null }
  | { type: "seat.restart_in_place_finished"; sessionId?: string; rigId: string; nodeId: string; logicalId: string; sessionName: string; outcome: "restarted_account_unverified" | "not_started" | "incomplete" | "native_unknown"; newPid: number | null; newStartedAt: string | null; codexHome: string; paneHeld: boolean; accountLinesAtRestart?: Record<string, number> | null; accountTextAtRestart?: { anchor: string[]; counts: Record<string, number> } | null; finishedAt: string }
  // #3766: a Claude seat's in-place restart, in the same journal as Codex's (overlapping-request sequencing reads both).
  | { type: "seat.restart_in_place_started"; runtime: "claude-code"; rigId: string; nodeId: string; logicalId: string; sessionName: string; pane: string; paneShape: "shell_backed" | "direct_native"; oldPid: number; oldStartedAt: string | null; conversationId: string; fingerprint: string; restartAnyway: boolean; reason: string; operator: string | null; /** #3766 fleet: the run this restart was part of. */ fleetRun?: string }
  | { type: "seat.restart_in_place_finished"; runtime: "claude-code"; sessionId?: string; rigId: string; nodeId: string; logicalId: string; sessionName: string; outcome: "restarted" | "not_started" | "incomplete" | "native_unknown"; newPid: number | null; newStartedAt: string | null; conversationId: string; executable: string; targetVersion: string | null; settings: Array<{ name: string; result: string; composed: string }>; paneHeld: boolean; finishedAt: string; /** #3766 fleet: the run this restart was part of. */ fleetRun?: string }
  | { type: "seat.fresh_launched"; rigId: string; nodeId: string; logicalId: string; sessionName: string; sessionId: string; supersededSessionIds: string[]; retiringGeneration: string | null; newGeneration: string; nativeSessionId: string | null; nativeSessionIdReason?: string; model: string | null; effort?: string | null; advisor?: string | null; startupPolicyHash: string; reason: string; operator: string | null; status: "ready" | "attention_required" }
  | { type: "seat.fresh_launch_failed"; rigId: string; nodeId: string; logicalId: string; sessionName: string; sessionId: string; supersededSessionIds: string[]; retiringGeneration: string | null; newGeneration: string | null; model: string | null; effort?: string | null; advisor?: string | null; startupPolicyHash: string; reason: string; operator: string | null; errors: string[] }
  | { type: "snapshot.created"; rigId: string; snapshotId: string; kind: string }
  | { type: "restore.started"; rigId: string; snapshotId: string; snapshotSelection?: RestoreSnapshotSelection; intendedRoster?: Array<{ nodeId: string; logicalId: string }>; excludedNodes?: RestoreExcludedNode[]; kernelRecovery?: import("./kernel-restore-recovery.js").KernelRestoreWitness }
  | { type: "restore.kernel_seat_cleared"; rigId: string; nodeId: string; attemptId: number }
  | { type: "restore.kernel_seat_compensated"; rigId: string; nodeId: string; attemptId: number }
  | { type: "restore.completed"; rigId: string; snapshotId: string; result: RestoreResult }
  | { type: "restore.subset_completed"; rigId: string; snapshotId: string; result: RestoreResult }
  | { type: "node.held"; rigId: string; nodeId: string; logicalId: string; reason: string }
  // A person acknowledged one full-restore attempt's attention for one occupant session when the strict reconciler
  // couldn't prove recovery. Not a recovery: the outcome stays, and `unproven` names what the reconciler couldn't show.
  // Its own type, so no reader of `restore.outcome_reconciled` takes it for one.
  | { type: "restore.outcome_acknowledged"; rigId: string; nodeId: string; attemptId: number; from: "failed" | "attention_required"; sessionId: string; reason: string; unproven: { code: string; detail: string; probe?: import("./native-resume-probe-evidence.js").NativeResumeProbeEvidence } }
  // L3: appended (never replaces) when reconcileNodeRuntimeTruth upgrades a
  // failed/attention_required restoreOutcome to operator_recovered after
  // visible-runtime-evidence preconditions hold. The original failure event
  // is preserved in the log; this event records the audit trail of the upgrade.
  /** `to: "resumed"` is a later proof of an unproven resume (evidence source `later_proof`), never an operator recovery. */
  | { type: "restore.outcome_reconciled"; rigId: string; nodeId: string; attemptId: number; from: "failed" | "attention_required"; to: "operator_recovered" | "resumed"; evidence: import("./runtime-recovery.js").RecoveryEvidence | { source: string; reason?: string; kind?: string; state?: string; runtimeCwdVerified?: boolean } }
  | ({ type: "agent.runner_observation"; rigId: string } & RunnerObservation)
  | { type: "agent.activity"; rigId: string; nodeId: string; sessionName: string; runtime: string | null; activity: AgentActivity }
  /** What one send's own result says was admitted, written and seen on screen, for the seat and
   *  occupant it was sent to. Additive: it sits beside the send's result and never rewrites it. `written` is what the
   *  result shows reached the input; `terminalObserved` is today's screen check, verbatim; `inputBoundary` is unknown:
   *  no harness here reports a prompt's origin, so no hook attributes one. Never acceptance, a claim or completion. It names no node, so a node's own event
   *  reads never see it: the session and occupant generation name the seat. */
  | { type: "transport.delivery_evidence"; sessionName: string; seatKind: "tmux" | "external_cli" | "unknown";
      pane: string | null; occupantGeneration: string | null; messageId: string; attemptId: string;
      admitted: DeliveryEvidenceAdmitted;
      written: "submitted" | "submit_only" | "text_only" | "text_submit_unknown" | "uncertain" | "none" | "unknown";
      terminalObserved: DeliveryEvidenceObserved; inputBoundary: "unknown"; source: "send_result";
      wireSha256: string | null; wireBytes: number | null; writtenAt: string | null;
      /** The attempt's outcome in the shared words, from the same result: which fact, who established it, and the route. */
      outcome: ReturnType<typeof readSendOutcome>;
      /** Slice 13: the seat routes through its hook bridge, which couldn't take this send (its waiter expired, say), so it
       *  went to typed delivery: why, as the sender's warning said it. A message queued for the bridge and typed later is
       *  named by `transport.hook_bridge_fallback` instead. */
      hookBridgeUnavailable?: string;
      /** The seat's current usage-limit reading when the send started, for a send whose text reached the input: its
       *  agent isn't expected to read the text before the stated reset. */
      usageLimit?: UsageLimitReading }
  /** Slice 13: a Claude seat's hook bridge. A waiter armed at a turn boundary; a batch was delivered into the seat's
   *  context (one model turn on the seat's login; delivered, not acted on); a waiter expired before its hook's timeout; or
   *  queued messages were handed back to typed delivery because the bridge had no live arm. */
  | { type: "transport.hook_bridge_armed"; nodeId: string; sessionName: string; armId: string; hookEvent: string; generation: string | null; pendingOrder?: "latest" | "unobserved" }
  | { type: "transport.hook_bridge_wake"; nodeId: string; sessionName: string; armId: string; outboxIds: string[]; hookEvent: string }
  | { type: "transport.hook_bridge_expired"; nodeId: string; sessionName: string; armId: string }
  | { type: "transport.hook_bridge_fallback"; nodeId: string; sessionName: string; outboxIds: string[]; reason: string }
  | { type: "transport.hook_bridge_uncertain"; nodeId: string; sessionName: string; outboxIds: string[]; reason: string }
  /** A harness's own prompt hook, as it reported: a fingerprint and byte length of the prompt it received, its own session
   *  and prompt or turn id, and the generation the hook ran as. A raw observation, never a message's attribution: neither
   *  harness reports a prompt's origin, so which message (if any) it was isn't established, and each delivery record's
   *  input boundary stays unknown. It names no node. */
  | { type: "transport.prompt_observation"; sessionName: string; occupantGeneration: string | null; runtime: string | null;
      source: "UserPromptSubmit"; nativeSessionId: string | null; nativePromptId: string | null; nativeTurnId: string | null;
      promptSha256: string; promptBytes: number; observedAt: string | null }
  // OPR.0.4.1.10 — audit record for a --dangerously-interact send that drove a target's interactive
  // prompt / permission block. overrideReason = caller's --reason; detectedReason/evidenceSource =
  // what the classifier saw (kept distinct so permission_prompt vs selection_prompt vs unknown stays visible).
  // noReasonGiven: the override went ahead without a reason (away from a recognized prompt).
  | { type: "transport.prompt_override"; rigId: string; nodeId: string; sessionName: string; actorSession: string | null; detectedState: string; detectedReason: string; evidenceSource: string; overrideReason: string | null; noReasonGiven?: true; input?: { classification: string; visibleRows: number; suggestionRows: number; choice: "inspect" | "type_without_checking"; outcome: "stopped" | "proceed"; clearAttempted: false } }
  // OPR.0.4.6.PI1 FR-5 — "rpc" provenance is ADDITIVE: Pi session identity comes
  // from the pi-runner's RPC get_state / typed events, never pane scraping.
  | { type: "agent.runner_turn"; nodeId: string; runId: string; sequence: number; nativeTurnId: string;
      state: "opened" | "closed"; acceptedTurnIds: string[] }
  | { type: "agent.runner_turn_fenced"; nodeId: string; generation: string; runId: string; nativeTurnId: string }
  | { type: "agent.runner_map_lost"; nodeId: string; runId: string }
  | { type: "agent.session_identity"; rigId: string; nodeId: string; sessionName: string; runtime: string; sessionId: string; provenance: "hook" | "scrape" | "rpc" | "launcher" }
  // OPR.0.4.0.22 — append-only audit of a managed resume-token write. Emitted
  // on an operator set (`operator_set`) and on reconcile capture-on-adopt
  // (`reconcile_capture`). NEVER carries the raw token (credential-class);
  // `redacted: true` marks that the token value is intentionally omitted.
  | { type: "session.resume_token_set"; rigId: string; nodeId: string; sessionName: string; sessionId: string; resumeType: string; previousProvenance: "hook" | "scrape" | "operator" | null; newProvenance: "operator" | "scrape"; source: "operator_set" | "reconcile_capture"; reason?: string; operator?: string; redacted: true }
  // OPR.0.4.3.20 FR-3 — append-only observability of an adoption-boundary
  // resume-token capture (reconcile / adopt / bind). `captured` records a
  // successful persist (provenance "adoption"); `preserved` records that a valid
  // token WAS derived but the provenance guard refused the write because a
  // higher-rank token (hook/operator) already exists — the ledger is correctly
  // kept and the event must NOT falsely claim a captured adoption write;
  // `skipped` records an honest failure (the seat SHOULD have resumed but the
  // token was not derivable) with a stated reason — the "surfaced loudly, no
  // silent gap" AC. Terminal/unknown runtimes are exempt and emit NO event.
  // Carries resumeType/provenance, never the raw token (`redacted: true` = the
  // token value is intentionally omitted; this is observability, NOT a
  // secret-boundary control — resume tokens are not treated as secret per the
  // 2026-07-02 founder ruling).
  | { type: "session.resume_token_captured"; rigId: string; nodeId: string; sessionName: string; sessionId: string; runtime: string; outcome: "captured" | "preserved" | "skipped"; resumeType?: string; provenance?: "adoption"; reason?: "missing_sidecar" | "parse_error" | "probe_timeout" | "process_unreadable" | "invalid_token" | "stale_sidecar" | "higher_rank_present"; redacted: true }
  // A Claude launch that didn't give the seat its own subscription token: Claude started on its config dir's stored
  // login. The reference (label and file path) only; the token value never enters OpenRig.
  | { type: "seat.claude_token_not_applied"; rigId: string; nodeId: string; label: string; tokenFile: string; reason: string }
  /** A never-launched Claude seat's own credential reference, saved for its first launch (`rig provider switch`): labels and
   *  the file path only, never its contents. `operator` is the calling seat's session when the request named one. */
  | { type: "node.claude_token_ref_changed"; rigId: string; nodeId: string; logicalId: string; from: string | null; to: string | null; tokenFile: string | null; credential: "subscription_token" | "api_key" | "stored_login"; operator: string | null; effect: "first_launch" }
  | { type: "seat.attention_cleared"; rigId: string; nodeId: string; sessionName: string; from: string; to: "ready"; clearedBy: "evidence" | "operator_attestation"; evidence?: { kind: string; state?: string; reason?: string }; reason?: string; previousError: string | null }
  | { type: "seat.attention_clear_refused"; rigId: string; nodeId: string; sessionId: string; sessionName: string; attentionClass: "restore_outcome"; code: string; attemptId?: number; probe?: import("./native-resume-probe-evidence.js").NativeResumeProbeEvidence }
  | { type: "rig.imported"; rigId: string; specName: string; specVersion: string }
  // Package events (cross-rig, no rigId)
  | { type: "package.validated"; packageName: string; valid: boolean }
  | { type: "package.planned"; packageName: string; actionable: number; deferred: number; conflicts: number }
  | { type: "package.installed"; packageName: string; packageVersion: string; installId: string; applied: number; deferred: number }
  | { type: "package.rolledback"; installId: string; restored: number }
  | { type: "package.install_failed"; packageName: string; code: string; message: string }
  // Bootstrap events (cross-rig, no rigId)
  | { type: "bootstrap.planned"; runId: string; sourceRef: string; stages: number }
  | { type: "bootstrap.started"; runId: string; sourceRef: string }
  | { type: "bootstrap.completed"; runId: string; rigId: string; sourceRef: string }
  | { type: "bootstrap.partial"; runId: string; sourceRef: string; rigId?: string; completed: number; failed: number }
  | { type: "bootstrap.failed"; runId: string; sourceRef: string; error: string }
  // Discovery events (cross-rig, no rigId)
  | { type: "session.discovered"; discoveredId: string; tmuxSession: string; tmuxPane: string; runtimeHint: string; confidence: string }
  | { type: "session.vanished"; tmuxSession: string; tmuxPane: string }
  | { type: "node.claimed"; rigId: string; nodeId: string; logicalId: string; discoveredId: string }
  // OPR.0.3.4.3 — a live (hand-resumed) canonical session adopted back into its
  // persisted node WITHOUT launch/relaunch/input. Distinct from node.claimed so
  // the operator is never misled about which op happened.
  | { type: "node.reconciled"; rigId: string; nodeId: string; logicalId: string; sessionName: string }
  // Slice 16: a seat's live runtime switch committed; the seat now runs on `to` in a new conversation.
  | { type: "seat.runtime_changed"; rigId: string; nodeId: string; switchId: string; from: string; to: string; reason: string;
      requestedBy: string | null; generation: string; previousGeneration: string;
      settings: Record<string, { value: string | null; source: string }>; dropped: Array<{ setting: string; value: string }>;
      permissionSelection: string; claimsMoved: number }
  | { type: "seat.handover_first_input_passed"; rigId: string; nodeId: string; occupantGeneration: string | null;
      path: string; submission: "unconfirmed"; consumption: "unconfirmed"; launchCommand: "accepted" | "unconfirmed"; binding: "not_committed" }
  | { type: "seat.handover_completed"; rigId: string; nodeId: string; logicalId: string; previousOccupant: string; currentOccupant: string; source: string; reason: string; operator: string | null;
      /** OPR.0.5.5.5 (fix B2) — the executed source outcome, persisted so the DURABLE
       *  record (not just the command response) carries what primed the successor:
       *  fork provenance, or rebuild's exact primed set / gaps / empty-chain reason. */
      sourceOutcome?:
        | { mode: "fork"; forkedFrom: string; forkId?: "captured" | "pending" | "none"; limit?: string }
        | { mode: "rebuild"; primedArtifacts: Array<{ address: string; label: string; optional?: true }>; gaps: string[]; emptyChainReason?: string };
      /** #2456: the required startup files the successor started without (a start would have failed), and that successor's
       *  session. The seat list marks the seat while this session is its current one. */
      startedWithoutRequired?: string[]; successorSessionId?: string;
      /** #2985: the handover adopted the running successor of an earlier failed one (`rig seat handover --recover`). */
      recoveredFrom?: { attemptId: string; failedStep: string; failureCode: string; failedAt: string };
      /** #3218 item 6: the recovery recorded the conversation its launch named because the successor's current one could
       *  not be read (Claude's session file for its process); the warning the command printed, kept in the history. */
      conversationUnconfirmed?: string }
  // Bundle events (cross-rig)
  | { type: "bundle.created"; bundleName: string; bundleVersion: string; archiveHash: string }
  // Teardown events
  | { type: "rig.stopped"; rigId: string }
  // OPR.0.3.3.19 - rig archive affordance (soft, reversible; NOT a delete)
  | { type: "rig.archived"; rigId: string }
  | { type: "rig.unarchived"; rigId: string }
  // AgentSpec reboot events — pods + startup + continuity
  | { type: "pod.created"; rigId: string; podId: string; namespace: string; label: string }
  | { type: "pod.deleted"; rigId: string; podId: string }
  | { type: "node.startup_pending"; rigId: string; nodeId: string; startupProof?: StartupProofSelection }
  /** A resumed start typed its resume notice (resume-notice.ts); `resumedAfter` names the run it resumed after, so a retry
   *  of the same resume isn't told again. */
  | { type: "node.startup_resume_notice"; rigId: string; nodeId: string; sessionId: string; resumedAfter: string }
  | { type: "node.startup_first_input_passed"; rigId: string; nodeId: string; sessionId: string; path: string; submission: "unconfirmed" }
  | { type: "node.startup_model_passed"; rigId: string; nodeId: string; sessionId: string; model: string; resume: boolean }
  | { type: "node.startup_ready"; rigId: string; nodeId: string; previousStatus?: "failed" | "attention_required";
    /** Whether this startup typed anything into the seat (its first input, a contract file, a proof instruction, a held-message
     *  notice) or passed it at launch. False only when it positively typed nothing (an exact resume); absent when not known. */
    inputSent?: boolean; submission?: { status: "unverified" | "staged"; reasons: string[]; warning?: string; diagnostics?: StartupSubmissionDiagnostic[] } }
  | { type: "node.startup_failed"; rigId: string; nodeId: string; error: string; sessionId?: string; freshContextPending?: boolean; guidanceLaunchInstructions?: boolean; forkContextPending?: { parentToken: string; isRestore: boolean }; claudeSideload?: boolean; submissionDiagnostics?: StartupSubmissionDiagnostic[]; stage?: StartupFailureStage; hasPendingWork?: boolean; notContinuable?: string; requestedResumeToken?: string | null; requestedResumeType?: string | null; probe?: import("./native-resume-probe-evidence.js").NativeResumeProbeEvidence;
      /** A readiness failure's last readiness code; `returned_to_shell` means the harness left the pane as a proven idle shell. */
      readinessCode?: string;
      /** The exact fresh launch that can continue automatically once sign-in succeeds. */
      signinContinuation?: import("./startup-orchestrator.js").SigninContinuation }
  // OPR.0.4.3.06 — startup proof (challenge-verified orientation). Append-only.
  // `node.startup_challenged` freezes this launch's challenge ground truth
  // (challengeId + contractHash; the expected answer is recomputed, never
  // stored). `node.startup_proof_verified`/`_rejected` are the verified/rejected
  // evidence; `node.startup_proof_skipped` retires a previous challenge on a
  // lean launch. None route through updateStartupStatus; `ready` never means oriented.
  | { type: "node.startup_challenged"; rigId: string; nodeId: string; challengeId: string; contractHash: string }
  | { type: "node.startup_proof_skipped"; rigId: string; nodeId: string; reason: "not_selected" | "terminal" }
  | { type: "node.startup_proof_verified"; rigId: string; nodeId: string; sessionId: string; challengeId: string; contractHash: string }
  | { type: "node.startup_proof_rejected"; rigId: string; nodeId: string; challengeId: string | null; reason: "identity_unbound" | "identity_mismatch" | "challenge_stale" | "contract_mismatch" | "bare_ack" }
  | { type: "continuity.sync"; rigId: string; podId: string; nodeId: string }
  | { type: "continuity.degraded"; rigId: string; podId: string; nodeId: string; reason: string }
  // V0.3.1 slice 05 kernel-rig-as-default — forward-fix #3 architectural.
  // Emitted exactly once by KernelBootTracker when the kernel rig fails to
  // reach ready / partial_ready within the configurable degraded-timer
  // window (default 90s). Observability signal that healthz bound cleanly
  // but the kernel itself is stuck — operator triage with `rig ps --rig kernel`.
  | { type: "kernel.agent.degraded"; agents: Array<{ sessionName: string; runtime: string; startupStatus: string }>; firstUnreadySince: string | null; detail: string | null }
  // Chat events
  | { type: "chat.message"; rigId: string; messageId: string; sender: string; kind: string; body: string; topic?: string }
  // Expansion events
  | { type: "rig.expanded"; rigId: string; podId: string; podNamespace: string; nodes: Array<{ logicalId: string; status: string }>; status: string }
  // Coordination primitive (PL-004 Phase A) — stream / queue / inbox.
  // Host-scoped; rigId is left null because items reference seats by string
  // (`<member>@<rig>`) and can cross rigs.
  | { type: "stream.emitted"; streamItemId: string; sourceSession: string; hintDestination: string | null; hintType: string | null; hintUrgency: string | null; interrupt: boolean }
  // OPR.0.4.4.19 FR-1: every queue.* payload carries the qitem's summary
  // (null for legacy/omitted — always present, never absent, so consumers
  // can title feed cards without a second fetch).
  | { type: "queue.created"; qitemId: string; sourceSession: string; destinationSession: string; priority: string; tier: string | null; summary: string | null; project: string | null; mission: string | null; slice: string | null; missions: string[]; gates: string[] }
  // #3728: a queue write or send the daemon refused or could not settle, so it stays diagnosable when the caller loses
  // stderr. Three outcomes stay apart: these refusals (nothing stored), a send kept as a failed message in the sender's
  // outbox (queue outbox list, not an event), and a forwarded write whose result is unknown. Never carries the body.
  | { type: "queue.create_refused"; sourceSession: string | null; destinationSession: string | null; reason: string; status: number; hostId: string | null }
  | { type: "queue.create_remote_unknown"; qitemId: string | null; sourceSession: string | null; destinationSession: string | null; hostId: string; failureClass: string }
  | { type: "transport.send_refused"; senderSession: string | null; session: string | null; reason: string; status: number }
  | { type: "queue.handed_off"; qitemId: string; fromSession: string; toSession: string; closureReason: "handed_off_to"; summary: string | null }
  | { type: "queue.claimed"; qitemId: string; destinationSession: string; claimedAt: string; closureRequiredAt: string | null; summary: string | null }
  | { type: "queue.unclaimed"; qitemId: string; destinationSession: string; reason: string; summary: string | null }
  | { type: "qitem.fallback_routed"; qitemId: string; originalDestination: string; rerouteDestination: string; reason: string }
  | { type: "qitem.closure_overdue"; qitemId: string; destinationSession: string; closureRequiredAt: string; overdueSince: string }
  | { type: "inbox.absorbed"; inboxId: string; destinationSession: string; senderSession: string; promotedQitemId: string }
  | { type: "inbox.denied"; inboxId: string; destinationSession: string; senderSession: string; reason: string }
  // PL-004 Phase B R2: queue.updated emitted from QueueRepository.update()
  // for general state mutations (pending → blocked, in-progress → done,
  // closure transitions, etc.). Lets the view-event-bridge wake SSE
  // consumers on /api/views/:name/sse when ANY queue state mutation
  // changes a view result-set, not just create/handoff/claim/unclaim.
  | { type: "queue.updated"; qitemId: string; fromState: string; toState: string; closureReason: string | null; closureTarget: string | null; actorSession: string; summary: string | null; project?: string | null; mission?: string | null; slice?: string | null; missions?: string[]; filedFrom?: FiledFrom; gates?: string[];
      /** A filing correction (queue tag --remove): what it took away and added, so a log reader rebuilds the tags. */
      tagsRemoved?: string[]; tagsAdded?: string[] }
  // A person's clicked answer recorded on an ask with questions: `answered` of `questions` now have an answer, and
  // `complete` says whether that's all of them. A partial set is a change to the ask, not its answer: the ask stays open
  // until the set is complete and returned.
  | { type: "queue.answer_recorded"; qitemId: string; actorSession: string; questionId: string; answered: number; questions: number; complete: boolean; summary: string | null }
  // Historical persisted stop rows remain readable internally, but are excluded from the global event stream.
  | { type: "queue.answer_conversation_stopped"; conversationKey: string; summary: null }
  // Receipt, stop and erasure wakeups: publishTransient only, after the owning transaction commits.
  | { type: "queue.answer_conversation_changed"; conversationKey: string; summary: null }
  // Coordination primitive (PL-004 Phase B) — project (classifier) / view.
  // project.classified: emitted when a stream item is successfully projected.
  // classifier.lease_*: lifecycle of the daemon-enforced single-writer lease.
  // classifier.dead: heartbeat absence past TTL detected (deadness inference).
  // classifier.reclaimed: operator-verb reclaim took the lease.
  // view.changed: a view's projection result-set changed (SSE consumers see deltas).
  | { type: "project.classified"; projectId: string; streamItemId: string; classifierSession: string; classificationType: string | null; classificationDestination: string | null }
  | { type: "classifier.lease_acquired"; leaseId: string; classifierSession: string; acquiredAt: string; expiresAt: string }
  | { type: "classifier.lease_expired"; leaseId: string; classifierSession: string; expiredAt: string }
  | { type: "classifier.dead"; leaseId: string; classifierSession: string; lastHeartbeat: string; detectedAt: string }
  | { type: "classifier.reclaimed"; leaseId: string; previousClassifierSession: string; reclaimedBySession: string; reason: string; reclaimedAt: string }
  | { type: "view.changed"; viewName: string; cause: string }
  // settings.changed: an HTTP caller set or reset a setting that defines what this daemon may reach.
  // Stored, so a person asking later why the file surface changed has something to find.
  | { type: "settings.changed"; key: string; action: "set" | "reset" }
  // A turn-on is about to restart Studio to add this app (studio-enable-app.ts announceTurningOn); open Studio pages say so.
  | { type: "studio.app_turning_on"; id: string; name: string }
  // PL-004 Phase C: daemon-native Watchdog supervision tree events.
  // Three policies in scope (periodic-reminder, artifact-pool-ready,
  // edge-artifact-required); workflow-keepalive deferred to Phase D.
  // Pure `not_due` polls are NOT recorded in history and NOT emitted
  // as events; only meaningful evaluations + lifecycle transitions are.
  | { type: "watchdog.evaluation_fired"; jobId: string; policy: string; targetSession: string; deliveryStatus: string;
      /** With a queue-only status (queued_as_row, noted_on_queued_row): the queue row the reminder became or was noted on. */
      queuedQitemId?: string }
  | { type: "watchdog.evaluation_skipped"; jobId: string; policy: string; skipReason: string }
  | { type: "watchdog.evaluation_terminal"; jobId: string; policy: string; terminalReason: string }
  | { type: "watchdog.job_registered"; jobId: string; policy: string; targetSession: string; registeredBy: string }
  | { type: "watchdog.job_stopped"; jobId: string; reason: string }
  | { type: "watchdog.job_updated"; jobId: string; changed: string[] }
  // #5132: an operator paused a job, or a pause ended (by hand, or at its --until).
  | { type: "watchdog.job_paused"; jobId: string; pausedUntil: string | null; reason: string | null }
  | { type: "watchdog.job_resumed"; jobId: string; trigger: "operator" | "until"; nextDueAt: string | null }
  // PL-004 Phase D: daemon-native Workflow Runtime events. Step closure
  // and next-qitem projection are emitted within the SAME daemon
  // transaction (transactional-scribe contract). Subscribers see the
  // pair atomically.
  | { type: "workflow.revised"; instanceId: string; workflowName: string; operationKey: string; compiledInputDigest: string; revisedBy: string }
  | { type: "workflow.instantiated"; instanceId: string; workflowName: string; workflowVersion: string; createdBy: string }
  | { type: "workflow.step_closed"; instanceId: string; stepId: string; closureReason: string; actorSession: string; priorQitemId: string }
  | { type: "workflow.next_qitem_projected"; instanceId: string; nextQitemId: string; nextOwner: string; nextStepId: string }
  | { type: "workflow.completed"; instanceId: string; workflowName: string }
  | { type: "workflow.failed"; instanceId: string; workflowName: string; reason: string }
  | { type: "workflow.resumed"; instanceId: string; workflowName: string; stepId: string; occurrenceId?: string; resumedBy: string; decision: string | null; resumeCount: number; ownerSession?: string; ownerSource?: "named" | "resolved" }
  // OPR.0.4.6.WF3 FR-4 (arch R1): extended ADDITIVELY for the route
  // verb — the shipped {rigName, cause} consumers are untouched; route
  // emissions carry the re-route detail in the optional fields.
  | { type: "workflow.routing_table_changed"; rigName: string; cause: string; instanceId?: string; stepId?: string | null; from?: string; to?: string; actorSession?: string; reason?: string; oldPacketId?: string; newPacketId?: string }
  // Slice 11 (release-0.3.1 workflow-spec-folder-discovery): folder-scan
  // deletion path. Emitted once per workflow_specs cache row removed
  // because its source file disappeared from the scanned workflows folder.
  // Provides a traceable audit-log entry for OQ-4 ("Remove cache row when
  // file disappears + audit-log entry. Clean Library + traceable.").
  | { type: "workflow_spec.removed"; sourcePath: string; specId: string | null; specName: string | null; specVersion: string | null; reason: "file_disappeared" | "source_missing" | "unregistered" }
  // PL-005 Phase A: Mission Control / Queue Observability events.
  // Action audit + cross-CLI-version drift detection.
  | { type: "mission_control.action_executed"; actionId: string; actionVerb: string; qitemId: string | null; actorSession: string }
  | { type: "mission_control.cli_drift_detected"; rigName: string; missingField: string; observedAt: string }
  // PL-005 Phase B: notification dispatch events. Best-effort delivery;
  // failure does NOT interrupt the underlying action being notified about.
  | { type: "mission_control.notification_sent"; mechanism: string; target: string; qitemId: string | null; sentAt: string }
  | { type: "mission_control.notification_failed"; mechanism: string; target: string; qitemId: string | null; error: string; failedAt: string };

export type PersistedEvent = RigEvent & {
  seq: number;
  createdAt: string;
  /** Set on an event delivered only in memory (EventBus.publishTransient): never stored, never replayed. Its `seq` is
   *  the seq of the stored event that caused it, not a seq of its own. */
  transient?: true;
};

// -- Composite types --

export interface NodeWithBinding extends Node {
  binding: Binding | null;
}

export interface RigWithRelations {
  rig: Rig;
  nodes: NodeWithBinding[];
  edges: Edge[];
}

export interface PersistedProjectionEntry {
  category: string;
  effectiveId: string;
  sourceSpec: string;
  sourcePath: string;
  resourcePath: string;
  absolutePath: string;
  resourceType?: string;
  mergeStrategy?: string;
  target?: string;
  /** The file a subagent is written to when another selected subagent's source file has its name (#4352). */
  fileName?: string;
  /** A skill or supported runtime fragment whose resource follows today's source. */
  onRestore?: SkillOnRestore;
}

export interface NodeStartupSnapshot {
  projectionEntries: PersistedProjectionEntry[];
  resolvedStartupFiles: import("./runtime-adapter.js").ResolvedStartupFile[];
  startupActions: StartupAction[];
  runtime: string;
  /** #875: the guidance file this seat's launch chose and recorded. Absent (every older snapshot) means the rule's file. */
  guidanceFile?: string;
}

export interface SnapshotData {
  environmentBindingsByNode?: Record<string, { version: 1; bindingId: string; resourceId: string; generation: string | null; checkpointId: string | null; nativeType: string | null; nativeId: string | null; destinationCwd: string; nativeState: string }>;
  rig: Rig;
  nodes: NodeWithBinding[];
  edges: Edge[];
  sessions: Session[];
  /** OPR.0.5.7.1 D1 — the ACTIVE-OCCUPANT relation, captured explicitly at
   *  snapshot time: nodeId -> the session row id that was the node's live
   *  occupant, or null when no single occupant existed at capture (zero or
   *  several running rows). Restore consumes this directly; it never infers
   *  the occupant from row ordering. Absent on legacy snapshots — restore
   *  then falls back to the uniquely-running invariant, and ambiguity makes
   *  the seat unrecoverable-until-resolved, never newest-row-wins. */
  activeSessionIdByNode?: Record<string, string | null>;
  /** OPR.0.5.9.14 — explicit occupant truth. Unlike the legacy relation map,
   *  this never overloads null: zero candidates is absent, one live candidate
   *  is resolved, and multiple candidates retain their exact ids. */
  activeOccupantsByNode?: Record<string, SnapshotOccupantState>;
  /** Resume sources retained by a periodic capture for absent agents. These are
   * history, not running occupants; only an automatic, explicitly named launch
   * may select one without an additional history decision. */
  periodicResumeSourcesByNode?: Record<string, Session>;
  /** The immutable intended membership for this snapshot's restore attempt.
   *  Historical node records remain in `nodes` but are not in this roster. */
  topologyRoster?: SnapshotTopologyRoster;
  checkpoints: Record<string, Checkpoint | null>;
  pods?: Pod[];
  continuityStates?: ContinuityState[];
  nodeStartupContext?: Record<string, NodeStartupSnapshot | null>;
  envReceipt?: EnvReceipt | null;
  /** Each seat's latest operator-recorded runtime home at capture: the home, the original conversation and occupant it
   *  was recorded against, and its revision. A restore review shows it beside the seat's current record, so a later
   *  correction is a visible choice bound by the review's revision. Absent when no seat has one. */
  runtimeHomeRecordsByNode?: Record<string, RuntimeHomeRecordRef>;
}

export type SnapshotOccupantState =
  | { kind: "resolved"; sessionId: string }
  | { kind: "absent" }
  | { kind: "ambiguous"; candidateIds: string[] };

export interface SnapshotTopologyRoster {
  version: 1;
  source: "materialized_topology" | "operator_explicit" | "legacy_current_nodes";
  intendedNodeIds: string[];
}

export interface RestoreSnapshotSummary {
  snapshotId: string;
  kind: string;
  createdAt: string;
  ageMs: number;
}

export interface RestoreSnapshotSelection extends RestoreSnapshotSummary {
  mode: "explicit" | "automatic";
  rationale: string;
  newerUsableAlternative: RestoreSnapshotSummary | null;
}

export interface RestoreExcludedNode {
  nodeId: string;
  logicalId: string;
  /** Historical: no longer a node of the rig. Current: still a node of the rig (a seat claimed after the rig's topology was
   *  recorded), which this restore skipped. */
  reason: "historical_not_in_intended_roster" | "current_seat_not_in_intended_roster";
}

export interface Snapshot {
  id: string;
  rigId: string;
  kind: string;
  status: string;
  data: SnapshotData;
  createdAt: string;
}

export interface Checkpoint {
  id: string;
  nodeId: string;
  summary: string;
  currentTask: string | null;
  nextStep: string | null;
  blockedOn: string | null;
  keyArtifacts: string[];
  confidence: string | null;
  podId: string | null;
  continuitySource: string | null;
  continuityArtifactsJson: string | null;
  createdAt: string;
}

export interface RestoreResult {
  snapshotId: string;
  preRestoreSnapshotId: string | null;
  rigResult: RestoreRigResult;
  nodes: RestoreNodeResult[];
  warnings: string[];
  blockers?: RestoreValidationBlocker[];
  snapshotSelection?: RestoreSnapshotSelection;
  intendedRoster?: Array<{ nodeId: string; logicalId: string }>;
  excludedNodes?: RestoreExcludedNode[];
  /** The notice for seats this attempt left as bare shells: who was told, and the seats with no single destination. */
  harnessNotStarted?: import("./harness-not-started-notice.js").HarnessNotStartedReport;
  /** Seats this restore left stopped on purpose, outside `nodes` so they don't count in `rigResult`: a seat pool agent
   *  the pool drained (#3395) stays down until the pool brings it back. Present only when there is one. */
  keptDown?: RestoreKeptDownNode[];
  /** Seats whose session was confirmed live, left as they are: not launched, detached or stopped, and outside `nodes` so they
   *  don't count in `rigResult`. A live session isn't proof its agent runs, so they aren't counted as restored or running.
   *  Present only when there is one. */
  leftInPlace?: RestoreLeftInPlaceNode[];
  /** Seats this restore left down without starting, because they changed under their lease through its last lease choice
   *  (restore-orchestrator.ts, endedBeforeLease), outside `nodes`: each with why. Present only when there is one. */
  notStarted?: RestoreNotStartedNode[];
}

export interface RestoreNotStartedNode {
  nodeId: string;
  logicalId: string;
  /** `ended`: its session ended while the restore was starting. `probe_failed`: its liveness couldn't be checked.
   *  `guard_refused`: its liveness couldn't be checked and its delivery guard wouldn't let restore write to it. */
  reason: "ended" | "probe_failed" | "guard_refused";
}

export interface RestoreLeftInPlaceNode {
  nodeId: string;
  logicalId: string;
  /** The live tmux session left in place. */
  sessionName: string;
  reason: "its session is live, so restore left it as it is";
}

export interface RestoreKeptDownNode {
  nodeId: string;
  logicalId: string;
  reason: "drained pool agent, not started" | "stopped before its first start, not started" | "unclaimed, not started" | "deliberately stopped, not started";
  /** Explicit per-seat start for a current occupant a person deliberately stopped. */
  restoreCommand?: string;
}

export type RestoreRigResult = "fully_restored" | "partially_restored" | "failed" | "not_attempted";

export interface RestoreValidationBlocker {
  code: string;
  severity: "critical";
  nodeId?: string;
  logicalId?: string;
  target?: string;
  path?: string;
  message: string;
  remediation: string;
}

export interface RestoreNodeResult {
  /** Saved intended seat when this attempt launched a recreated node; nodeId names the registered current node. */
  intendedNodeId?: string;
  /** `harness_not_started`: restore left this seat's pane as a bare shell (no harness started), and marked it so.
   *  `harness_rolled_back`: no adapter was available, so its provisional session was rolled back.
   *  `resume_rolled_back`: its resume failed and the blank session it launched was rolled back, so no agent runs in it. */
  stage?: "harness_not_started" | "resume_rolled_back" | "harness_rolled_back";
  /** An in-place restore started a replacement shell; a later refusal cannot leave the predecessor untouched. */
  launchStarted?: true;
  /** An in-place restore failed before its takeover stopped anything. It says nothing about whether the seat's process runs. */
  nothingStopped?: true;
  nodeId: string;
  logicalId: string;
  /** Set by an explicit selected-history startup, and when an explicit relaunch followed the seat's current session
   *  (followedCurrentSession); these are runtime row IDs, not native tokens. */
  sourceSessionId?: string;
  resultSessionId?: string;
  /** An explicit relaunch launched the seat's current session's conversation instead of the selected snapshot's
   *  (followCurrentSeatSession): its runtime row and the native conversation id it resumes. `status` says how it went. */
  followedCurrentSession?: { sessionId: string; resumeType: string | null; nativeId: string | null };
  /** Set by an explicit selected-history startup, and by a keep_alive relaunch refused for a daemon shutdown (#2940):
   *  this launch was rolled back (every terminal it started was stopped, tmux confirmed it), and the seat's binding and
   *  sessions as they were before it were put back. */
  compensated?: true;
  /** Set by an explicit selected-history startup, and by a keep_alive relaunch refused for a daemon shutdown (#2940):
   *  this seat's restore returned before its launch, so no terminal was started, no session registered and no resume
   *  sent. */
  notStarted?: true;
  // L3: `attention_required` is set when the post-launch probe detects a
  // Claude resume-selection prompt. `operator_recovered` is the terminal
  // outcome after `restore.outcome_reconciled`; never produced directly by
  // the orchestrator's restore pipeline (only by reconcileNodeRuntimeTruth).
  //
  // OPR.0.3.4.2 — the ratified five-term restore vocabulary:
  // `resumed` (original session resumed) / `fresh-primed` (deliberate
  // blank-slate launch, policy- or --fresh-driven; replaces the old `fresh`
  // for launches) / `awaiting-decision` (original unresumable + no --fresh:
  // STOPPED with ZERO session running — operator must choose) /
  // `attention_required` (a LIVE session parked on a runtime prompt) /
  // `failed` (genuine harness error only). `awaiting-decision` is never
  // emitted while a session is live. (`fresh` is retained for the legacy
  // continuity-restoring skip path only; `rebuilt`/`operator_recovered` sit
  // outside the five-term split.) `left_attached`: a seat joined with `rig attach` as an external CLI, which
  // restore leaves as it is; nothing was launched, and OpenRig can't see whether that app still runs.
  status: "resumed" | "rebuilt" | "fresh" | "fresh-primed" | "awaiting-decision" | "failed" | "attention_required" | "operator_recovered" | "left_attached";
  error?: string;
  /** Pane evidence captured when status is `attention_required` (L3, optional). */
  attentionEvidence?: string | null;
  /** With `attention_required`: the resume was kept but couldn't be proven (no gate, no proof of another conversation). The
   *  seat's conversation is unverified, not lost. On the managed launch path a later proof settles it; the legacy direct
   *  restore path marks it but can't be settled later. */
  resumeUnproven?: true;
  /** Managed guidance block ids the seat's guidance file still lacks after restore. The seat keeps
   *  its own status (a resumed session is still running); this only discloses the gap. */
  guidanceGaps?: string[];
  /** #2456: managed guidance blocks the seat runs as they are although they differ from their source, each named with the
   *  reason (edited by hand since OpenRig wrote it, or no record of OpenRig writing it). Not a gap: the seat has guidance
   *  there, and the rig's result doesn't change. */
  guidanceNotes?: string[];
  /** Restore gaps that are not guidance: a resumed seat whose saved startup
   *  context lacked a selection the current specification still makes and
   *  whose re-apply was skipped, failed, or threw (e.g. the Claude
   *  activity-hook marker that could not be re-applied). Like guidanceGaps,
   *  this only discloses the gap; the rig rolls up partially_restored. A
   *  healed re-apply or an undeterminable selection is a warning, not a gap. */
  restoreGaps?: string[];
  /** An ordinary terminal seat (`isOrdinaryTerminalSeat`) has no conversation, so its fresh launch is its whole restore
   *  and doesn't leave the rig partially restored. */
  noConversation?: true;
  /** An `awaiting-decision` seat with no saved startup context: a fresh start (`rig seat launch --fresh`) reads that
   *  context and refuses without it, so the seat's reason offers none and callers shouldn't either. */
  noStartupContext?: true;
  /** #3253: the seat was launched without its requested process limit (the request stays stored; a fresh launch
   *  applies it). */
  processLimits?: import("../adapters/tmux.js").SeatProcessLimitsNotice;
  /** The model this launch was given for itself (`keepModel`) and selected for the seat, and the model it would otherwise
   *  have used: the seat's saved model, else the snapshot's (null: the runtime's default). Selected, not proof of dispatch:
   *  the seat's status says whether its agent started. The seat's saved model is unchanged. */
  keptModel?: KeptModel;
}

export interface KeptModel { model: string; insteadOf: string | null }

export type RestoreOutcome =
  | { ok: true; result: RestoreResult }
  | { ok: false; code: "snapshot_not_found"; message: string }
  | { ok: false; code: "snapshot_wrong_rig"; message: string }
  | { ok: false; code: "snapshot_unusable"; message: string }
  | { ok: false; code: "no_usable_snapshot"; message: string }
  | { ok: false; code: "rig_not_found"; message: string }
  | { ok: false; code: "rig_not_stopped"; message: string }
  | { ok: false; code: "restore_error"; message: string }
  | { ok: false; code: "restore_in_progress"; message: string }
  | { ok: false; code: "service_boot_failed"; message: string; result: RestoreResult }
  | { ok: false; code: "pre_restore_validation_failed"; message: string; result: RestoreResult };

// -- Node inventory projection (NS-T02) --

// L3 extends with `attention_required` (Claude resume-selection prompt proxy)
// and `operator_recovered` (terminal post-reconciliation outcome — never produced
// directly by restore, only emitted via `restore.outcome_reconciled`).
// OPR.0.3.4.2 - carries the five-term restore vocabulary into `rig ps`.
export type NodeRestoreOutcome = "resumed" | "rebuilt" | "fresh" | "fresh-primed" | "awaiting-decision" | "failed" | "attention_required" | "operator_recovered" | "n-a";

// OPR.0.4.3.06 — challenge-verified startup orientation, DISTINCT from
// startupStatus (`ready` = delivered/interactive only). `verified` = a proof
// answering this launch's challenge was accepted; `missing` = challenged, not
// yet proven; `rejected` = the latest proof for this challenge was rejected;
// `n-a` = never challenged (resumed restore / non-agent / skip-harness).
export type NodeOriented = "verified" | "missing" | "rejected" | "n-a";
export type OccupantLifecycle = "active" | "retiring" | "retired" | "context_walled" | "compacted" | "crashed" | "unknown";
export type ContinuityOutcome = "resumed" | "rebuilt" | "forked" | "fresh" | "failed";
export type HandoverResult = "complete" | "unchanged" | "partial" | "failed" | null;
export type AgentActivityState = "running" | "needs_input" | "idle" | "unknown";
export type AgentActivityEvidenceSource =
  /** Explicit pane liveness (including tmux pane_dead), not inferred input or activity. */
  | "pane_process"
  | "runtime_hook"
  | "pane_heuristic"
  /** ACTIVITY D1+D2 — tmux `#{window_activity}` motion (SeatActivityService). A fact about BYTES on
   *  the pane, so it is runtime-AGNOSTIC: it sees a generating Codex seat and a generating Claude
   *  seat identically, where a TUI-string matcher has to be re-taught on every provider reskin. The
   *  UI has called this source `terminal_activity` since slice 15 (activity-visuals.ts); the daemon
   *  reports under the SAME name rather than minting a second word for one signal. */
  | "terminal_activity"
  | "tmux_session"
  | "external_cli"
  | "session_registry";

export interface AgentActivity {
  /** The accepted event's sequence in the daemon event log, when read from stored hook activity. */
  eventSeq?: number;
  turnId?: string | null;
  /** Native Claude hook actor: null is the main session; absent means an older or unrecognized relay. */
  hookAgentId?: string | null;
  /** A Claude SessionStart(compact) only (#4219): the native session id the hook came from, and whether it was the seat's
   *  own session when recorded. "unknown" when either id was missing; never inferred later. Absent on older events. */
  hookSessionId?: string | null;
  sessionOwnership?: "own" | "foreign" | "unknown";
  /** Recorded on a hook for a session launched for a community runner (its launch fact, not the hook's claim). */
  communityRunner?: boolean;
  /** That runner is OpenRig's hosted Pi-protocol runner for a `protocol: pi-rpc` preset (its launch fact). */
  piRpc?: boolean;

  state: AgentActivityState;
  reason: string;
  evidenceSource: AgentActivityEvidenceSource;
  sampledAt: string;
  evidence: string | null;
  eventAt?: string | null;
  /** The emitter's own order for its posts (OpenRig's pi/omp runner), when it sent one. */
  sourceSequence?: number | null;
  /** How often the emitter promises to report while idle; an idle report older than two of these no longer holds. */
  livenessSeconds?: number | null;
  /** #99: when a Claude usage limit (StopFailure/rate_limit) says it resets, read by the relay from Claude's own
   *  message. Only the instant is kept, never the message. */
  resetsAt?: string | null;
  /** Claude Code's own permission_mode on this hook ("default" is Manual): the mode the seat runs in. */
  claudePermissionMode?: string;
  rawEvent?: string | null;
  rawSubtype?: string | null;
  runtime?: string | null;
  fallback?: boolean;
  stale?: boolean;
  /** W2a-1 — the occupant-tenure generation_uuid in force when this claim was recorded — the per-tenure
   *  occupant identity that CHANGES for a new occupant (a handover/swap to a different occupant mints a
   *  new generation) and persists only WITHIN a single tenure (a same-native-session relaunch is a
   *  continuation, same generation); null = UNKNOWN at record time. node_id, NOT this, is what is stable
   *  across handover — that is exactly why comparing generation detects a dead tenure. */
  generation?: string | null;
  /** W2a-1 — the read-side provenance verdict for the occupant generation (present only when the
   *  read resolved through an injected generation resolver): `resolved` = both the recorded and the
   *  live generation were known (equal here; a KNOWN mismatch returns state:"unknown" instead);
   *  `unresolved` = null on either side, so the claim is DELIVERED carrying this honest label rather
   *  than dropped or bare-attributed (pm ruling 2026-08-08, the P21 claimed-era pattern). Absent when
   *  no resolver is wired (legacy clock-only path). */
  generationProvenance?: "resolved" | "unresolved";
}

export interface NodeRecoveryGuidance {
  summary: string;
  commands: string[];
  notes: string[];
}

// Per-node lifecycle projection derived from session/restore state plus snapshot resume metadata.
// L2 cold-start truth model: distinguishes a recoverable detached node from a node that would
// fresh-launch, and surfaces "attention required" for the post-L3 Claude resume-prompt proxy.
/** `unknown`: a seat joined with `rig attach` as an external CLI runs in someone else's program, so OpenRig can't see
 *  whether it's running (see `NodeInventoryEntry.externalAttachment`). `not_answering`: the seat is recorded running,
 *  but its tmux server doesn't answer (a tmux call got no answer, and a 5 s check got none either), so nothing can be
 *  typed into it or read from it until it does; it isn't known to be stopped. */
export type NodeLifecycleState = "running" | "detached" | "recoverable" | "attention_required" | "unknown" | "not_answering";

/**
 * OPR.0.4.3.19 — the liveness identity verdict for a managed seat.
 *
 * A THIRD axis, orthogonal to slice-15's `terminalActive` (tmux output
 * recency) and `hasAssignedWork` (queue-derived). It answers: does the process
 * currently in the seat's registered tmux pane match the seat we are reporting?
 * Computed by the periodic SeatIdentityReconciler from the pane PID/command vs
 * the registered `bindings.tmux_pane`, NEVER from queue/classifier/hook
 * heartbeats. Only `mismatch` and `pane_missing` down-rank a `running`
 * projection; `verified`, `binding_absent`, and `tmux_unavailable` (and an
 * absent verdict) leave it unchanged.
 */
/** `unconfirmed`: the seat's pane is live, but nothing proves which session it runs (a community harness). */
export type SeatIdentityVerdictKind = "verified" | "unconfirmed" | "mismatch" | "pane_missing" | "binding_absent" | "tmux_unavailable";

export interface SeatIdentityVerdict {
  nodeId: string;
  verdict: SeatIdentityVerdictKind;
  /** Which observation axis produced the verdict. Null for `verified`. */
  evidenceSource: "pane_process" | "tmux_session" | null;
  /** The specific reason for a non-verified verdict. Null for `verified`. */
  reason:
    | "process_identity_mismatch"
    /** A mismatch whose foreground is a shell that also passed the two-sample idle-shell proof a launch uses
     *  (verifyPaneIdleShell): the agent exited into its shell, a crash say. */
    | "agent_exited_to_shell"
    | "process_identity_ambiguous"
    | "process_identity_unconfirmed"
    | "pane_ambiguous"
    | "pane_pid_gone"
    | "binding_pane_missing"
    | "session_missing"
    | "session_missing_tmux_unavailable"
    | "pane_exited"
    | "tmux_unavailable"
    | typeof TMUX_NOT_ANSWERING_REASON
    | null;
  evidence: {
    registeredPane: string | null;
    /** PID of the matched process (a native child for wrapper launches). */
    observedPid: number | null;
    /** Pane root observed in the same verdict; absent on legacy verdicts. */
    observedPanePid?: number | null;
    /** Start time (`ps lstart`) of `observedPid` when proven from the process table. */
    observedPidStartedAt?: string | null;
    /** Start time (`ps lstart`) of `observedPanePid` when proven from the process table. */
    observedPanePidStartedAt?: string | null;
    observedCommand: string | null;
    matchedLayer: number | null;
  };
  sessionName: string | null;
  observedAt: string;
}

/** Only a confirmed missing session proves the seat is no longer running. A later unreadable sample
 * retains that evidence and notes its uncertainty; it is not a new absence observation.
 * Callers must first gate the verdict to the current session and binding. */
export function identityVerdictConfirmsSessionMissing(verdict: SeatIdentityVerdict | null | undefined): boolean {
  return verdict?.reason === "session_missing" || verdict?.reason === "session_missing_tmux_unavailable";
}

/** Positive executor absence only. Unknown identity or an unreadable pane never proves an exit.
 * Callers must first gate the verdict to the current session, binding and occupant. */
export function identityVerdictConfirmsExecutorStopped(verdict: SeatIdentityVerdict | null | undefined): boolean {
  return identityVerdictConfirmsSessionMissing(verdict) || verdict?.reason === "pane_exited";
}

/** The `tmux_unavailable` reason the reconciler records when the seat's tmux server doesn't answer at all: its listing
 *  got no answer, and a 5 s check got none either. The seat then reads `not_answering`, not running. */
export const TMUX_NOT_ANSWERING_REASON = "tmux_not_answering";

/** The seat's tmux server didn't answer the reconciler (see TMUX_NOT_ANSWERING_REASON). Not evidence it stopped. */
export function identityVerdictNotAnswering(verdict: { reason?: string | null } | null | undefined): boolean {
  return verdict?.reason === TMUX_NOT_ANSWERING_REASON;
}

/**
 * OPR.0.4.3.19 — the two verdict kinds that down-rank a `running`/`active`
 * projection to a non-green state. `verified`, `tmux_unavailable`, and an
 * ABSENT verdict all leave the projection unchanged (fail-open on unknown).
 * A `tmux_unavailable` verdict whose reason is TMUX_NOT_ANSWERING_REASON reads
 * `not_answering` instead (deriveNodeLifecycleState): positive evidence that the
 * terminal doesn't answer, still not evidence that the seat stopped.
 */
export function identityVerdictDownranksRunning(
  verdict: SeatIdentityVerdictKind | null | undefined,
): boolean {
  return verdict === "mismatch" || verdict === "pane_missing";
}

// Per-rig lifecycle aggregate folded from per-node states.
//   running           — every node is running.
//   recoverable       — every node is non-running and at least one node has a usable snapshot token.
//   stopped           — every node is non-running and no node has a usable snapshot token.
//   degraded          — mixed running + non-running on the same rig.
//   attention_required — any node is attention_required (priority over above).
//   not_answering     — any other node's tmux server doesn't answer (priority over running/degraded/stopped).
export type RigLifecycleState = "running" | "recoverable" | "stopped" | "degraded" | "attention_required" | "not_answering";

export interface NodeInventoryEntry {
  /** Stable daemon node identity. Health scopes and other canonical records
   * key seats by this value; logicalId remains the human-facing address. */
  nodeId: string;
  rigId: string;
  rigName: string;
  logicalId: string;
  podId: string | null;
  podNamespace?: string | null;
  /**
   * OPR.0.4.6.FAC1: the seat's declared role (`nodes.role`, written by
   * the pod-member path). The workflow binding layer's role→seat
   * candidate filter reads exactly this. null = role-less.
   */
  role: string | null;
  canonicalSessionName: string | null;
  attachmentType?: "tmux" | "external_cli" | null;
  nodeKind: "agent" | "infrastructure";
  runtime: string | null;
  /** Configured Claude account label, not an observation of the active login. */
  configuredAccount?: string | null;
  /** Present only on a community harness's seat: its label, maintainer and declared limits. */
  communityHarness?: import("./community-harness-presets.js").CommunityHarnessLabel;
  /** Effective current status; confirmed session absence projects as detached. A seat joined with `rig attach` as an
   *  external CLI reads `attached`: OpenRig can't see its process, so a stored running or detached isn't its state. */
  sessionStatus: string | null;
  /** Persisted session status, retained for history and registry-based rollups. */
  storedSessionStatus?: string | null;
  /** Present only on a seat attached from an outside program (`rig attach`, an external CLI): OpenRig can't type into it
   *  or see its process, so its liveness is unknown. Its own newest queue action (a claim, note or handoff it wrote, live or
   *  archived) is the only sign OpenRig has that it's working; null when it has written none. `lastOwnQueueActionRead` is
   *  "unavailable" when that history couldn't be read, and then the null says nothing about it. */
  externalAttachment?: {
    liveness: "unknown";
    lastOwnQueueAction: { at: string; qitemId: string; state: string } | null;
    lastOwnQueueActionRead: "read" | "unavailable";
  };
  /** The latest session was explicitly stopped and has no replacement binding.
   * It remains non-running, but is not a missing member in the rig lifecycle. */
  intentionallyStopped?: boolean;
  /** The stop was recorded before the seat's first start (`intentionallyStopped` is true too). */
  stoppedBeforeFirstStart?: { reason: string; operator: string | null; recordedAt: string };
  standbyStopped?: true;
  /** The seat is on_demand (its launch recipe): it sleeps once its work is done, and new work wakes it into the same
   *  conversation. Asleep is `standbyStopped`; awake reads as any running seat. */
  onDemand?: true;
  /** Wake on a send, for a standby seat's current stop: `waking` while its wake runs, `wake_failed` when this stop's wake
   *  didn't bring it back (`wakeReason` says why; only this one is a problem to report). `waiting_for_capacity` is reserved:
   *  nothing reports it yet, as no limit on awake seats exists. Absent: no wake for this stop (asleep is `standbyStopped`). */
  wakeState?: "waking" | "waiting_for_capacity" | "wake_failed";
  wakeReason?: string;
  wakeStartedAt?: string;
  /** When a wake or cold start last brought the seat up. */
  lastWokeAt?: string;
  /** #2940: a supported stop was requested and is not confirmed yet; the seat is not reported as exited. */
  stopRequested?: boolean;
  /** #2940: the seat declares keep_alive, so the daemon relaunches it when it falls; absent = off. */
  keepAlive?: boolean;
  /** #2940: the keep_alive seat's current recovery incident, when it has one: the attempts spent, whether they ran out
   *  (the seat then waits for a person, as lifecycle `attention_required` while it isn't running), the last error and
   *  when the last attempt started. */
  keepAliveIncident?: { attempts: number; exhausted: boolean; lastError: string | null; lastAttemptAt: string | null };
  // Current projection: an applicable identity failure down-ranks a running
  // session to attention_required; the stored startup result stays unchanged.
  startupStatus: "pending" | "ready" | "attention_required" | "failed" | null;
  /** Persisted startup outcome, before current identity projection. */
  storedStartupStatus?: "pending" | "ready" | "attention_required" | "failed" | null;
  restoreOutcome: NodeRestoreOutcome;
  // OPR.0.4.3.06 — challenge-verified orientation, surfaced beside (never
  // folded into) startupStatus.
  oriented: NodeOriented;
  lifecycleState: NodeLifecycleState;
  occupantLifecycle: OccupantLifecycle;
  continuityOutcome: ContinuityOutcome | null;
  handoverResult: HandoverResult;
  previousOccupant: string | null;
  handoverAt: string | null;
  tmuxAttachCommand: string | null;
  /** Structured server identity for clients that attach without a shell. */
  tmuxServerArgs?: string[];
  /** Executable and prefix arguments for direct local attachment. */
  tmuxCommand?: string[];
  /** Effective mode; inherited non-default sockets also have server arguments. */
  tmuxServerMode?: "inherit" | "isolated";
  resumeCommand: string | null;
  /** Codex: label explaining whether the displayed resume flags match the seat's recorded current-generation launch,
   *  differ from it, or come from current settings because no launch record applies; null otherwise. */
  resumeCommandLabel?: string | null;
  recoveryGuidance: NodeRecoveryGuidance | null;
  latestError: string | null;
  /** The stage of this session's own startup failure, read only while startup needs attention (`harness_not_started`: no harness). */
  latestErrorStage?: string | null;
  /** This session's own startup failure's error, when that failure is the node's newest startup event and the start failed or
   *  needs attention; null otherwise. Unlike latestError, never an earlier session's. */
  startupError?: string | null;
  /** When the current session began (its session row, ISO UTC): a startup error from before it belongs to an earlier session. */
  sessionStartedAt?: string | null;
  /** Whether this session's owed startup can be continued (`rig seat continue`; POST /api/seat/continue/<seat>): the route's first
   *  check passes (a binding with a tmux session, and Core holding its startup context), and the session hasn't ended, which the
   *  route's live pane check would refuse. The route still checks the seat is ready (signed in) first. Null when no startup is owed. */
  startupContinuable?: boolean | null;
  /** Why not, when startupContinuable is false. */
  startupContinuableReason?: string;
  // Extended fields
  model: string | null;
  /** The effort a managed launch sends: the seat's explicit choice, else the authored value.
   *  null = no configured value (the runtime's own default). Never a guess at what the model ran. */
  effort: string | null;
  /** Where `effort` came from. `runtime_default` means no configured level is known. */
  effortSource: "seat_choice" | "authored" | "runtime_default";
  agentRef: string | null;
  profile: string | null;
  codexConfigProfile?: string | null;
  /** Optional argv prefix wrapping local built-in Pi, Codex and Claude Code launches; absent = none. */
  launchWrapper?: string[];
  /** OPR.0.4.8.3 Seam B: attached permission_policy REF, or null when none is attached. */
  permissionPolicy?: string | null;
  resolvedSpecName: string | null;
  resolvedSpecVersion: string | null;
  resolvedSpecHash: string | null;
  /** What the agent is for, for a person (its spec's summary, else its profile's), trimmed; any line breaks inside it are
   *  kept. Null when neither declares one or the seat predates it. */
  agentSummary: string | null;
  /** The node's stored readable name: its rig spec member's `label:`, stored when the node is created, or the display name
   *  `rig attach --display-name` gave a tmux attach, which replaces it. Null when it has none. */
  label: string | null;
  cwd: string | null;
  restorePolicy: string | null;
  resumeType: string | null;
  resumeToken: string | null;
  startupCompletedAt: string | null;
  /** The daemon's attention predicate, also used by the rig attention total. */
  needsAttention?: boolean;
  /** true = observed input; false = observed clear; null = no authoritative needs-input answer.
   * Absent only on inventory that has not been enriched. Never infer false from a zero count. */
  arbitratedNeedsInput?: boolean | null;
  needsInputEvidence?: import("./activity-taxonomy.js").ArbitratedSeatState["needsInputEvidence"];
  agentActivity?: AgentActivity;
  /** A Claude seat's live occupant's newest finished turn (a Stop hook) that no later sign-in or billing failure followed:
   *  evidence its sign-in works, kept while the seat idles. Null when there's none or it can't be read; absent for other
   *  runtimes and on inventory that wasn't enriched. */
  finishedTurnAt?: string | null;
  contextUsage?: ContextUsage;
  statusLineDecision?: StatusLineDecision;
  /** Health of the daemon-owned transcript capture for this seat. */
  transcriptIngest?: import("./transcript-store.js").TranscriptIngestHealth & {
    runtime: string | null;
  };
  /**
   * Slice 15 — `terminal-active` primitive (tmux byte-stream).
   *
   *   true  → seat is currently producing tmux output (window_activity
   *           timestamp within the silence window)
   *   false → seat is silent past the threshold
   *   null  → no signal (not tmux-bound, or transient read error).
   *           Distinct from `false`: consumers
   *           treat `null` as "no observation right now", not "definitely
   *           idle".
   *
   * MUST NOT be derived from `hasAssignedWork` or queue/assignment state.
   * The non-inference contract (slice 15 README + IMPL-PRD §2.3) is the
   * core correctness item: this field is computed independently from
   * `hasAssignedWork`.
   */
  terminalActive?: boolean | null;
  /** S19 — the arbitrated three-axis taxonomy state served from the ONE oracle
   *  (SeatActivityService ladder). `display` is computed server-side via the single
   *  deriveDisplayActivity bridge so no consumer re-derives vocabulary. Absent = old
   *  enrichment path; null = oracle has no state for this seat (honest). */
  activityState?: {
    activity: string;
    display: string;
    needsInput: { count: number; reason: string | null };
    decidedBy: string | null;
    seq: number;
    lastSwap: { generation: string; at: string } | null;
    /** A typed usage limit ended the last turn (the activity reads unknown): when it was seen and its stated reset. */
    usageLimit?: { rung: string; observedAt: string; resetsAt: string | null;
      /** Where the stated reset stands at this read: ahead (pending), passed with recovery unconfirmed until newer
       *  evidence (passed), or not stated (unknown). See heldUsageLimitOf. */
      reset: "pending" | "passed" | "unknown" };
  } | null;
  /**
   * ARCH RULING 3a947fb1 (FR-7 additive) — the seat's RAW `lastActivityAt`
   * fact (SeatActivity.lastActivityAt), projected per-seat alongside
   * `terminalActive`. ISO string when an observation exists; `null` when
   * the seat has no observation (never polled / non-tmux); `undefined`
   * when no SeatActivityService is wired — exactly the honest-absence
   * ladder `terminalActive` uses. NO `ageSeconds` sibling: age is a VIEW
   * derived at the renderer from this fact + a reader clock (C3).
   */
  lastActivityAt?: string | null;
  /**
   * Slice 15 — `has-work-to-do` primitive. Derived from queue/assignment
   * projection (pending, in-progress, or blocked qitems whose
   * `destination_session` matches this seat's canonical coordinate).
   *
   * MUST NOT be derived from `terminalActive` or tmux output. Two
   * orthogonal primitives, never one inferred from the other.
   */
  hasAssignedWork?: boolean;
  /** Total active qitems assigned to this seat (pending + in-progress + blocked). */
  assignedWorkCount?: number;
  /** Optional count of pending qitems assigned to this seat (cheap aggregate). */
  pendingWorkCount?: number;
  /** Optional count of claimed in-progress qitems assigned to this seat. */
  inProgressWorkCount?: number;
  /** Optional count of blocked qitems still assigned to this seat. */
  blockedWorkCount?: number;
  /**
   * OPR.0.4.3.19 — liveness identity verdict (the THIRD axis). Present when
   * the SeatIdentityReconciler has recorded a verdict for this node; absent
   * (undefined) when never polled. A `mismatch`/`pane_missing` verdict
   * down-ranks the node's `lifecycleState`/`occupantLifecycle` away from
   * running/active and carries the evidence. MUST NOT be derived from
   * `terminalActive`, `hasAssignedWork`, or any queue/classifier/hook
   * heartbeat — process identity only.
   */
  identityVerdict?: SeatIdentityVerdict | null;
  /** The agent behind a recorded-running agent seat, beside its lifecycle: present only when the current identity check (the
   *  verdict above) saw a shell as the pane's foreground command and didn't verify the seat's agent there, once its startup
   *  is no longer pending. It shows a stored shell observation; delivery checks the target again and applies its runtime's
   *  own policy. It isn't proof the agent stopped: it can run behind a wrapper. Absent otherwise, which claims nothing. Read
   *  from the stored verdict; nothing new is probed. */
  /** not_verified: a shell in the foreground, one sample. exited: that shell also passed the two-sample idle-shell proof
   *  (agent_exited_to_shell), so the agent exited into it; adopted when the seat's session was adopted (origin=claimed),
   *  which rig seat stop refuses. */
  agentLiveness?: { state: "not_verified"; reason: "shell_foreground"; command: string; observedAt: string }
    | { state: "exited"; reason: "agent_exited_to_shell"; command: string; observedAt: string; adopted?: true };
  /** #4443: a running Codex seat whose startup reads ready from its pane while the conversation it was asked to resume
   *  isn't proven. The current session's harness launch recorded that it couldn't prove the requested conversation
   *  (a later ready event without proof doesn't end that), and no proof of that conversation ordered after it followed:
   *  no strict reconcile of this occupant's restore recorded after it while the session holds that token, and no later
   *  `resumable` stamp for the requested conversation from a reader of live state (an operator's token write doesn't
   *  count; a node's historical continuity label isn't ordered against it). `startupStatus` then describes the runtime and pane only;
   *  this keeps the failure's text as the receipt (`since` is its UTC time). It is not attention: the session runs and
   *  takes work. Absent otherwise, which claims nothing. Read from records already kept; nothing new is probed. */
  conversationUnverified?: { since: string; detail: string };
  /** Present when a person acknowledged this occupant's current full-restore attention without proof of recovery:
   *  `restoreOutcome` and `continuityOutcome` are unchanged, and `unproven` says what the reconciler couldn't show. */
  restoreAcknowledgment?: { attemptId: number; reason: string; unproven: { code: string; detail: string } };
  /** A running agent seat's `rig` command against the daemon's own (seat-rig-cli.ts), from the first `rig` on its agent's
   *  PATH: a seat link its launch put there, or for a managed launch without one whatever the daemon's PATH found. `stale`
   *  when that is another OpenRig CLI than the daemon's (a seat launched before an upgrade keeps its rig), `broken` when
   *  its seat link or the CLI behind it is gone, `current` when it is the daemon's, and `unknown` (with `cause`) when
   *  OpenRig can't tell: its launch recorded no rig, which `rig doctor` reads live; its rig is a launcher OpenRig can't
   *  follow; or the daemon's own CLI can't be found. Read from the newest session's Claude launch record and file
   *  metadata only: the lookup the seat's launch made (a PATH `rig` it found is followed again, not looked up again;
   *  `rig doctor` reads such a seat's PATH live).
   *  Absent for a seat that isn't a running agent. Report only: nothing is refused or repointed. */
  seatRig?: import("./seat-rig-cli.js").SeatRigCliState;
  /** OPR.0.3.4.11 — held reason derived from the latest `node.held` event.
   *  Null when no held event, or superseded by a running session / later launch. */
  heldReason?: string | null;
  /** #2456: the required startup files this occupant started without, from the latest `seat.handover_completed` event while
   *  its successor session is the seat's current one. A later launch or handover starts a new session, which clears it. */
  startedWithoutRequired?: string[];
  /** What the seat's input holds while OpenRig's own paste there stands unsubmitted with its Enter withheld
   *  ("input holds OpenRig's unsubmitted message <id> since <T>"), from its delivery's receipt. Display only. */
  inputHolds?: string;
  /** PL-007: per-node workspace block when the rig declares a workspace.
   *  workspaceRoot mirrors RigSpec.workspace.workspaceRoot. activeRepo is
   *  the repo whose path contains the node's cwd, or RigSpec.workspace.
   *  defaultRepo when no containing repo is found. kind is the kind of
   *  the active repo, or `knowledge` when cwd is under knowledgeRoot.
   *  null when the rig does not declare a workspace. */
  workspace?: NodeWorkspaceInfo | null;
}

/**
 * Slice 15 — `terminal-active` observation for a single seat's pane.
 *
 * Sourced from tmux's `#{window_activity}` format (Unix-epoch-seconds
 * timestamp of the last output on the window). The producing service
 * polls the timestamp at a configurable cadence and compares it
 * against the silence window threshold; `isActiveWithinWindow` is true
 * when the most recent activity is within that window. The
 * The daemon no longer configures tmux's `monitor-silence` option at
 * launch (removed OPR.0.4.0.18); `window_activity` is the sole source.
 */
export interface SeatActivity {
  /** tmux pane id OR canonical session name — whatever the daemon binds. */
  paneId: string;
  /** True ⟺ pane has produced output within `silenceWindowSeconds`. */
  isActiveWithinWindow: boolean;
  /** Configured threshold at observation time. */
  silenceWindowSeconds: number;
  /** ISO timestamp of the most recent observation. */
  lastObservedAt: string;
  /**
   * ARCH RULING 3a947fb1 (FR-7 additive) — the RAW `window_activity`
   * timestamp (last output on the pane), as ISO. This is the input the
   * service already reads to derive active/idle; surfaced verbatim so
   * consumers can compute a fresh idle-age = f(fact, reader-clock).
   *
   * RAW FACT, never clamped: clock skew can put this slightly AHEAD of
   * `lastObservedAt` (the service reads negative age as active); the
   * value is stored as observed and renderers clamp for display only.
   * Distinct from `lastObservedAt` (when WE looked) — this is when the
   * pane last produced output. A record only exists when tmux returned a
   * signal, so this is always present on a record (absence = no record).
   */
  lastActivityAt: string;
}

export interface NodeWorkspaceInfo {
  workspaceRoot: string;
  activeRepo: string | null;
  kind: WorkspaceKind | null;
}

export interface NodeDetailPeer {
  logicalId: string;
  canonicalSessionName: string | null;
  attachmentType?: "tmux" | "external_cli" | null;
  runtime: string | null;
}

export interface NodeDetailEdge {
  kind: string;
  to?: { logicalId: string; sessionName: string | null };
  from?: { logicalId: string; sessionName: string | null };
}

export interface NodeDetailTranscript {
  enabled: boolean;
  path: string | null;
  tailCommand: string | null;
}

export interface NodeDetailCompactSpec {
  name: string | null;
  version: string | null;
  profile: string | null;
  skillCount: number;
  guidanceCount: number;
}

export interface NodeDetailEntry extends NodeInventoryEntry {
  /** Last recorded runtime hook before pane and motion enrichment. Check its freshness and occupant provenance before use. */
  latestHookActivity?: AgentActivity | null;
  /** W3 opt-in single-seat diagnostic; never populated on inventory lists. */
  permissionDrift?: import("./permission-drift.js").PermissionDriftDiagnostic | null;
  binding: Binding | null;
  startupFiles: Array<{ path: string; deliveryHint: string; required: boolean }>;
  startupActions: Array<{ type: string; value: string }>;
  /** `targetPath` is where a resource is known to be installed, or "" when that isn't shown. For guidance, it is the
   *  file the runtime merges into, and only while that file holds a complete block with this id; `declaredTarget` is the spec's `target`
   *  (parsed, never used to write), and `effectiveTarget` the file the runtime would merge into. */
  installedResources: Array<{ id: string; category: string; targetPath: string; declaredTarget?: string; effectiveTarget?: string }>;
  recentEvents: Array<{ type: string; createdAt: string; payload: Record<string, unknown> }>;
  infrastructureStartupCommand: string | null;
  peers: NodeDetailPeer[];
  edges: { outgoing: NodeDetailEdge[]; incoming: NodeDetailEdge[] };
  transcript: NodeDetailTranscript;
  compactSpec: NodeDetailCompactSpec;
}

// -- AgentSpec types (AgentSpec reboot) --

export interface ImportSpec {
  ref: string;
  version?: string;
}

/** #4314: the one stock spec a wrapper spec extends (`wraps:`), by the same kind of ref an import uses. */
export interface WrapsSpec {
  ref: string;
  version?: string;
}

export interface StartupFile {
  /** Explicit per-seat role orientation; never inferred from the filename. */
  orientation?: "role";
  /** Startup artifacts are files; context packs are composed separately. */
  kind?: "file";
  path: string;
  deliveryHint: "auto" | "guidance_merge" | "skill_install" | "send_text";
  required: boolean;
  appliesOn: ("fresh_start" | "restore")[];
}

export interface StartupProofSelection {
  mode: "authenticated" | "none";
  source: "authored" | "default";
  /** Index in the composed startup action sequence. */
  actionIndex?: number;
}

export interface StartupAction {
  type: "slash_command" | "send_text" | "startup_proof";
  value: string;
  phase: "after_files" | "after_ready";
  appliesOn: ("fresh_start" | "restore")[];
  idempotent: boolean;
  builtin?: "session_identity";
}

export interface StartupBlock {
  files: StartupFile[];
  actions: StartupAction[];
}

export type StartupFailureStage =
  /** Restore didn't start the harness at all (no startup context or no adapter): the pane holds only a shell. */
  | "harness_not_started"
  | "permission_selection"
  | "proof_selection"
  | "projection"
  | "pre_launch_files"
  | "persistence"
  | "harness_launch"
  | "readiness_check"
  | "initial_prompt"
  | "restore_preload"
  | "post_launch_files"
  | "after_files"
  | "after_ready"
  | "post_delivery_readiness"
  | "assisted_startup"
  | "identity_verification";

export interface LifecycleDefaults {
  executionMode: "interactive_resident";
  // OPR.0.5.6.20 B-3/B-4: optional so a lifecycle block that omits a field preserves
  // ABSENCE through normalization — a level that does not specify does not
  // participate in precedence. The defaults level materializes the defaults
  // (default-compaction per F-6; resume_if_possible for restore).
  compactionStrategy?: "default-compaction" | "managed-compaction" | "handover" | "apprentice-handover";
  /** Canonical seat@rig address that executes an apprentice cutover. No default: absence
   *  is a materialization-time refusal for apprentice-handover. */
  mechanic?: string;
  restorePolicy?: "resume_if_possible" | "relaunch_fresh" | "checkpoint_only";
  /** #2940: relaunch the seat when it falls while the daemon runs (not when it is stopped on purpose). Absent at every
   *  level = off; unlike the fields above, the defaults level doesn't materialize it. */
  keepAlive?: boolean;
}

/** What a restore that keeps a seat's conversation does with this skill's copy in the seat's storage: keep the saved
 *  copy (the default), or follow the source, taking today's bytes and today's selection. */
export type SkillOnRestore = "keep_saved" | "follow_source";
export interface SkillResource { id: string; path: string; onRestore?: SkillOnRestore; }
export interface GuidanceResource { id: string; path: string; target: string; merge: "managed_block" | "append"; }
export interface SubagentResource { id: string; path: string; }
export type ClaudeJsonFragmentType = "claude_mcp_fragment" | "claude_settings_fragment";
export function isClaudeJsonFragmentType(type: unknown): type is ClaudeJsonFragmentType {
  return type === "claude_mcp_fragment" || type === "claude_settings_fragment";
}
export interface RuntimeResource { id: string; path: string; runtime: string; type: string; onRestore?: SkillOnRestore; }

export type PluginSource =
  | { kind: "local"; path: string };

export interface PluginResource {
  id: string;
  source: PluginSource;
  pluginType?: "claude" | "codex" | "auto";
}

export interface AgentResources {
  skills: SkillResource[];
  guidance: GuidanceResource[];
  subagents: SubagentResource[];
  plugins: PluginResource[];
  runtimeResources: RuntimeResource[];
}

export interface ProfileSpec {
  summary?: string;
  preferences?: { runtime?: string; model?: string; effort?: string; advisor?: string };
  startup?: StartupBlock;
  lifecycle?: LifecycleDefaults;
  uses: {
    skills: string[];
    guidance: string[];
    subagents: string[];
    plugins: string[];
    runtimeResources: string[];
  };
  /** #4314: selections a wrapper spec adds to this profile of its base (`adds.uses`); they are resolved in the wrapper's scope,
   *  never merged into `uses`, so the base's own selections keep their meaning. */
  adds?: {
    skills: string[];
    guidance: string[];
    subagents: string[];
    plugins: string[];
    runtimeResources: string[];
  };
  /**
   * Per-seat activity-detection tuning. `silenceWindowSeconds` is the
   * threshold below which terminal output reads as "terminal-active".
   * Currently inert: the live SeatActivityService poller uses the global
   * 3s default and does not read per-seat windows. Retained for a future
   * per-seat-poller decision. Invalid values are dropped at normalize time.
   */
  activity?: {
    silenceWindowSeconds?: number;
  };
}

export interface AgentSpec {
  version: string;
  name: string;
  summary?: string;
  imports: ImportSpec[];
  /** #4314: present on a wrapper spec: the one stock spec it extends. */
  wraps?: WrapsSpec;
  defaults?: {
    runtime?: string;
    model?: string;
    effort?: string;
    advisor?: string;
    lifecycle?: LifecycleDefaults;
  };
  startup: StartupBlock;
  resources: AgentResources;
  profiles: Record<string, ProfileSpec>;
}

// -- Legacy RigSpec types (Phase 3, pre-reboot flat contract) --
// TODO: Remove when AS-T08b/AS-T12 migrate all consumers to pod-aware RigSpec

export interface LegacyRigSpec {
  schemaVersion: number;
  name: string;
  version: string;
  nodes: LegacyRigSpecNode[];
  edges: LegacyRigSpecEdge[];
}

export interface LegacyRigSpecNode {
  id: string;
  runtime: string;
  role?: string;
  model?: string;
  effort?: string;
  advisor?: string;
  claudePermissions?: import("./claude-permission-rules.js").ClaudePermissionRules;
  claudeAutoMode?: import("./claude-auto-mode.js").ClaudeAutoMode;
  claudeDenyInsteadOfPrompting?: boolean;
  claudeDeniedMcpServers?: import("./claude-denied-mcp-servers.js").ClaudeDeniedMcpServers;
  /** A Claude seat's own subscription token file, by reference (spec `claude_token`); read as Claude starts. */
  claudeTokenRef?: import("./claude-seat-token.js").ClaudeSeatTokenRef;
  claudeMcp?: import("./claude-mcp.js").ClaudeMcp;
  codexPermissions?: import("./codex-member-permissions.js").CodexMemberPermissions;
  /** Optional argv prefix wrapping local built-in Pi, Codex and Claude Code launches (`[]` explicitly clears). */
  launchWrapper?: string[];
  /** The seat's own process limits (`process_limits: { tasks_max?, memory_max? }`, #3253); `{}` explicitly clears. */
  processLimits?: import("./process-limits.js").SpecProcessLimits;
  /** #3416 (3): Claude members only, the status line throttle in seconds (`statusline_throttle`); 0 explicitly clears. */
  statuslineThrottle?: number;
  /** #3871: Claude members only, `remoteControlAtStartup` in the launch's --settings (`claude_remote_control`). */
  claudeRemoteControl?: boolean;
  cwd?: string;
  surfaceHint?: string;
  workspace?: string;
  restorePolicy?: string;
  packageRefs?: string[];
}

export interface LegacyRigSpecEdge {
  from: string;
  to: string;
  kind: string;
}

// -- RigSpec types (pod-aware, AgentSpec reboot) --

export interface ContinuityPolicySpec {
  enabled: boolean;
  syncTriggers?: string[];
  artifacts?: { sessionLog?: boolean; restoreBrief?: boolean; quiz?: boolean };
  restoreProtocol?: { peerDriven?: boolean; verifyViaQuiz?: boolean };
}

/**
 * Member-level launch input for declaring how a new managed seat should
 * derive its starting context. Discriminated union over `mode`:
 *
 * - `fork` — start from a prior native runtime conversation source
 *   (Claude `--fork-session` / Codex `fork`); persists a NEW post-fork
 *   token; identity-honest (parent token is NEVER persisted onto the
 *   new seat). v1 supports `ref.kind: "native_id"` only.
 *
 * - `rebuild` — fresh-launch a new seat seeded with operator-declared
 *   artifacts (CULTURE, role doc, handover packet, queue files, session
 *   logs). NO native-runtime resume or fork; NO `resumeToken` on the
 *   resulting seat; `continuityOutcome` is `"rebuilt"` (NEVER `"fresh"`,
 *   `"resumed"`, or `"forked"`). v1 supports `ref.kind: "artifact_set"`
 *   only, with `ref.value` as a non-empty array of file paths in
 *   operator-declared trust-precedence order.
 */
export type SessionSourceSpec =
  | SessionSourceForkSpec
  | SessionSourceRebuildSpec
  | SessionSourceAgentImageSpec;

export interface SessionSourceForkSpec {
  mode: "fork";
  ref: {
    kind: "native_id" | "artifact_path" | "name" | "last";
    value?: string;
  };
}

export interface SessionSourceRebuildSpec {
  mode: "rebuild";
  ref: {
    kind: "artifact_set";
    value: string[];
  };
}

/**
 * PL-016 Item 4 — agent_image session source.
 * The instantiator looks up the named image in the
 * AgentImageLibraryService, captures the runtime resume token from the
 * manifest, and dispatches the launch through the existing fork code
 * path (forkSource: { kind: "native_id", value: <resumeToken> }) so
 * `nativeResumeProbe` semantics are preserved.
 *
 * v0 supports `ref.kind: "image_name"` only; `image_id` and
 * `image_hash` are NAMED v1+ triggers per PRD § v0 Out.
 */
export interface SessionSourceAgentImageSpec {
  mode: "agent_image";
  ref: {
    kind: "image_name";
    value: string;
    /** Optional version selector; defaults to "1" at consumption
     *  time (matches the manifest convention). */
    version?: string;
  };
}

/**
 * Reference to a named agent-starter registry entry. Artifact-seeded
 * fresh-launch context: the starter's curated artifacts are added to the
 * member's startup-file chain at launch time. Composes additively with
 * `sessionSource` (independent semantics: starter_ref seeds context;
 * session_source declares the runtime-source mode). v0 schema constraint:
 * `starter_ref` MAY combine with `session_source.mode: "rebuild"` (both
 * apply on `fresh_start`) but MAY NOT combine with `session_source.mode:
 * "fork"` (the v1+ "Real native-fork-from-registered-thread-id starter
 * proof" trigger covers that composition).
 */
export interface StarterRefSpec {
  /** Registry key. Matches an entry at `<registryRoot>/<name>.yaml`. */
  name: string;
}

export interface RigSpecPodMember {
  id: string;
  label?: string;
  agentRef: string;
  profile: string;
  runtime: string;
  codexConfigProfile?: string;
  model?: string;
  effort?: string;
  advisor?: string;
  /**
   * OPR.0.4.6.FAC1: optional seat-side role declaration (writes the
   * existing `nodes.role` column via createMemberNode → addNode). The
   * workflow binding layer resolves workflow roles to seats by this
   * dimension. Opt-in: a role-less member is never role-resolved and
   * stays reachable only via explicit preferred_targets.
   */
  role?: string;
  /** OPR.0.4.8.3 Seam B: optional per-seat permission_policy REF (builtin:<name> or a spec-relative
   *  custom path). Absent = the floor. Overrides the rig-level ref. */
  permissionPolicy?: string;
  claudePermissions?: import("./claude-permission-rules.js").ClaudePermissionRules;
  claudeAutoMode?: import("./claude-auto-mode.js").ClaudeAutoMode;
  claudeDenyInsteadOfPrompting?: boolean;
  claudeDeniedMcpServers?: import("./claude-denied-mcp-servers.js").ClaudeDeniedMcpServers;
  /** A Claude seat's own subscription token file, by reference (spec `claude_token`); read as Claude starts. */
  claudeTokenRef?: import("./claude-seat-token.js").ClaudeSeatTokenRef;
  claudeMcp?: import("./claude-mcp.js").ClaudeMcp;
  /** A Codex member's own permission envelope; the seat's live record afterwards. */
  codexPermissions?: import("./codex-member-permissions.js").CodexMemberPermissions;
  /** Optional argv prefix wrapping local built-in Pi, Codex and Claude Code launches (`[]` explicitly clears). */
  launchWrapper?: string[];
  /** The seat's own process limits (`process_limits: { tasks_max?, memory_max? }`, #3253); `{}` explicitly clears. */
  processLimits?: import("./process-limits.js").SpecProcessLimits;
  /** #3416 (3): Claude members only, the status line throttle in seconds (`statusline_throttle`); 0 explicitly clears. */
  statuslineThrottle?: number;
  /** #3871: Claude members only, `remoteControlAtStartup` in the launch's --settings (`claude_remote_control`). */
  claudeRemoteControl?: boolean;
  /** #3395: the seat pool this member is the model of (`pool:`), stored on its node; `null` is `pool: {}`, which
   *  clears a stored block on re-apply; absent leaves it unchanged. */
  pool?: import("./seat-pool-spec.js").SeatPoolSpec | null;
  /** #3395: a `pool:` block that can't be used, as authored. It raised an advisory, is stored on the node as it is (it
   *  holds that pool rather than removing it) and is never serialized back into a spec. */
  unusablePool?: { raw: unknown };
  /** OPR.0.7.0.9 — Claude members only: their own agent file, appended system prompt file and plugin folders,
   *  as paths beside the spec. Copied into the seat's own storage at launch. */
  agentFile?: string;
  appendSystemPromptFile?: string;
  pluginDirs?: string[];
  /** #2044 — Claude members only: `plugin:<name>@<marketplace>` entries, passed as one `--channels` on every launch. */
  pluginChannels?: string[];
  /** Non-secret launch environment for this seat; overrides the rig-level `env`. */
  env?: Record<string, string>;
  cwd: string;
  restorePolicy?: string;
  /** #2940: spec `keep_alive`; overrides the agent spec's lifecycle.keep_alive (most-specific-wins). Absent = inherit. */
  keepAlive?: boolean;
  /** OPR.0.5.6.20 — per-member continuity override (most-specific-wins; canonical or
   *  deprecated-alias spelling, normalized at resolution). Absent = inherit. */
  compactionStrategy?: string;
  /** Per-member continuity mechanic override; resolves beside compactionStrategy. */
  mechanic?: string;
  startup?: StartupBlock;
  /**
   * Optional fork source declaration. v1 MVP: mode="fork" with
   * ref.kind="native_id". Validated by `rigspec-schema.ts` and translated
   * to the runtime adapter's `forkSource` opt at launch time.
   */
  sessionSource?: SessionSourceSpec;
  /**
   * Optional reference to a named starter registry entry.
   * See {@link StarterRefSpec}. Resolved by `AgentStarterResolver` at
   * launch time; resolved artifacts seed the STARTER layer of the
   * member's startup-file chain. Mutually exclusive with
   * `sessionSource.mode: "fork"` per v0 schema (validateStarterRef).
   */
  starterRef?: StarterRefSpec;
  /** #2829 slice 1 — opt-in queue-driven cold start: queued work targeting this
   * dormant seat of a running rig launches just this seat's runner. Default off. */
  coldStart?: boolean;
  /** On demand: once its work is done (no pending or in-progress row, idle at its prompt for the quiet window), the
   *  daemon puts the seat to sleep, keeping its conversation; new work wakes it into the same one. Default off. */
  onDemand?: boolean;
}

export interface RigSpecPodEdge {
  kind: string;
  from: string;
  to: string;
}

export interface RigSpecCrossPodEdge {
  kind: string;
  from: string;
  to: string;
}

export interface RigSpecPod {
  id: string;
  label: string;
  summary?: string;
  continuityPolicy?: ContinuityPolicySpec;
  startup?: StartupBlock;
  /** #2829 slice 1 — pod-level default for member `cold_start`; a member's own flag wins. */
  coldStart?: boolean;
  /** Pod-level default for member `on_demand`; a member's own flag wins. */
  onDemand?: boolean;
  members: RigSpecPodMember[];
  edges: RigSpecPodEdge[];
}

export interface RigSpecDoc {
  path: string;
}

/**
 * PL-007 Workspace Primitive — typed workspace kinds enum. Reserved set
 * at v0; adding a sixth kind is a v1+ amendment per the PL-007 product
 * spec. Each kind has folder shape + frontmatter contract + ownership
 * rules (see `frontmatter-validator.ts` for the per-kind required-field
 * map).
 */
export const WORKSPACE_KINDS = ["user", "project", "knowledge", "lab", "delivery"] as const;
export type WorkspaceKind = (typeof WORKSPACE_KINDS)[number];

/** PL-007 — RigSpec.workspace.repos[] entry (typed). */
export interface WorkspaceRepoSpec {
  name: string;
  /** Absolute path after normalization. Authors may declare a path relative to
   *  `workspaceRoot` in YAML; the codec resolves to absolute at parse time. */
  path: string;
  kind: WorkspaceKind;
}

/** PL-007 — Optional RigSpec.workspace block. Rigs without it stay valid;
 *  whoami / node-inventory return a null workspace block in that case. */
export interface WorkspaceSpec {
  workspaceRoot: string;
  repos: WorkspaceRepoSpec[];
  defaultRepo?: string;
  /** Optional knowledge-canon root (e.g., a shared docs repo path).
   *  Treated as kind=knowledge when surfaced through whoami / UI. */
  knowledgeRoot?: string;
}

/** #80: how a rig groups its seats' systemd scopes. `rig`: beneath the rig's own slice under openrigseats.slice. */
export type SeatSliceMode = "rig";

export interface RigSpec {
  /** Authored launch-warning choice; an explicit launch option takes precedence. */
  nonInterruptive?: boolean;
  /** #80: spec `seat_slice`; absent keeps today's launch paths. */
  seatSlice?: SeatSliceMode;
  version: string;
  name: string;
  summary?: string;
  cultureFile?: string;
  /** OPR.0.4.8.3 Seam B: optional rig-level permission_policy REF (builtin:<name> or a
   *  spec-relative custom path). Absent = the floor. A per-member ref overrides this. */
  permissionPolicy?: string;
  /** Non-secret launch environment for every seat in the rig; a member's `env` overrides it. */
  env?: Record<string, string>;
  /** #25: per-runtime managed-block destination. Absent = CLAUDE.md. */
  managedBlocks?: { "claude-code"?: import("./managed-blocks.js").ClaudeManagedBlockFile };
  /** Override the daemon's default onboarding pack setting for this rig. */
  defaultOnboardingPack?: boolean;
  docs?: RigSpecDoc[];
  startup?: StartupBlock;
  services?: RigServicesSpec;
  /** PL-007 Workspace Primitive — optional typed workspace declaration. */
  workspace?: WorkspaceSpec;
  /** #4398: recurring watchdog jobs the rig owns (spec `watchdogs:`); see rigspec-watchdogs.ts. */
  watchdogs?: RigSpecWatchdog[];
  pods: RigSpecPod[];
  edges: RigSpecCrossPodEdge[];
}

/** #4398: one entry of a rig's `watchdogs:` list. Only `periodic-reminder` can be declared in this version. */
export interface RigSpecWatchdog {
  /** Stable within the rig: the rig's name and this id are the job's identity across applies. */
  id: string;
  policy: "periodic-reminder";
  /** `pod.member` in the same rig. */
  target: string;
  intervalSeconds: number;
  message: string;
}

/** The validated source needed to recreate a fresh pod-aware seat. */
export interface NodeLaunchRecipe {
  version: 1;
  rigRoot: string;
  rigSpec: RigSpec;
  /** Seat-only substitutions for saved actions supplied by a shared source. */
  startupTextOverrides?: Array<{ before: StartupAction; value: string }>;
  /** Seat-specific edits to otherwise shared recipe layers, which a rig export cannot represent. */
  startupTextPrivateLayers?: Array<"rig" | "pod">;
}

export interface RigServicesWaitTarget {
  service?: string;
  condition?: "healthy";
  url?: string;
  tcp?: string;
}

export interface RigServicesSurfaceUrl {
  name: string;
  url: string;
}

export interface RigServicesSurfaceCommand {
  name: string;
  command: string;
}

export interface RigServicesSurface {
  urls?: RigServicesSurfaceUrl[];
  commands?: RigServicesSurfaceCommand[];
}

export interface RigServicesCheckpointHook {
  id: string;
  exportCommand: string;
  importCommand?: string;
}

export interface RigServicesSpec {
  kind: "compose";
  composeFile: string;
  projectName?: string;
  profiles?: string[];
  downPolicy?: "leave_running" | "down" | "down_and_volumes";
  waitFor?: RigServicesWaitTarget[];
  surfaces?: RigServicesSurface;
  checkpoints?: RigServicesCheckpointHook[];
}

export interface EnvReceipt {
  kind: "compose";
  composeFile: string;
  projectName: string;
  /** `kind` is set when Docker didn't say whether the container is a replica or a one-off of `docker compose run`. */
  services: Array<{ name: string; status: string; health?: string | null; kind?: "unknown" }>;
  waitFor: Array<{ target: RigServicesWaitTarget; status: "healthy" | "unhealthy" | "pending"; detail?: string | null }>;
  capturedAt: string;
}

export interface EnvCheckpoint {
  kind: "compose";
  capturedAt: string;
  artifactsJson: string;
}

export interface RigServicesRecordInput {
  kind: "compose";
  specJson: string;
  rigRoot: string;
  composeFile: string;
  projectName?: string;
  latestReceiptJson?: string | null;
}

export interface RigServicesRecord {
  rigId: string;
  kind: "compose";
  specJson: string;
  rigRoot: string;
  composeFile: string;
  projectName: string;
  latestReceiptJson: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
  /** OPR.0.5.3.3 — non-blocking advisories (e.g. alias-form model pins). Fail-open: advisories
   *  never affect `valid`. Absent/empty when there is nothing to advise. */
  advisories?: string[];
}

export interface PreflightResult {
  ready: boolean;
  warnings: string[];
  errors: string[];
}

export type InstantiateOutcome =
  | { ok: true; result: InstantiateResult }
  | { ok: false; code: "validation_failed"; errors: string[] }
  | { ok: false; code: "preflight_failed"; errors: string[]; warnings: string[] }
  | { ok: false; code: "instantiate_error"; message: string }
  | { ok: false; code: "cycle_error"; message: string }
  | { ok: false; code: "service_boot_failed" | "project_cwd_failed"; message: string }
  | { ok: false; code: "compose_project_conflict"; message: string }
  // S5b (OPR.0.5.4.11) — the running-name guard refusal: a same-name rig is
  // RUNNING, so instantiation refuses before any create/launch. The message
  // teaches the running rig's identity and the supported alternatives.
  // (Additive variant per orch-lead territory ruling on row r054-s5b-build.)
  | { ok: false; code: "rig_name_running"; message: string; runningRig: { id: string; name: string; runningSessionCount: number } }
  // #141: an unarchived same-name rig exists but could not be confirmed stopped, so the YAML import
  // neither archives it nor creates another same-name generation beside it.
  | { ok: false; code: "generation_unconfirmed"; message: string }
  // OPR.0.3.2.CT (conveyor-trust-minimal-fix):
  // When every launched node reaches a recoverable attention_required
  // state (e.g., workspace-trust prompt), do NOT tear the rig down.
  // The rig + sessions are preserved, listable, and approvable; the
  // operator's path is "approve trust → resume". `attentionNodes`
  // carries the actionable per-node detail for the route's 3-part
  // error response.
  | {
      ok: false;
      code: "attention_required";
      message: string;
      rigId: string;
      attentionNodes: AttentionNode[];
      /** #141: notices that must reach the user even though the import stopped for attention. */
      warnings?: string[];
    };

export interface AttentionNode {
  logicalId: string;
  sessionName: string;
  evidence?: string;
  reason: string;
}

export interface InstantiateResult {
  rigId: string;
  specName: string;
  specVersion: string;
  // Per-node startup status — `launched` and `failed` are the legacy
  // terminal states; `attention_required` (OPR.0.3.2.CT) marks a
  // recoverable parked node awaiting operator action (e.g., trust
  // approval). The session row's startup_status carries the same
  // signal so `rig ps` surfaces it.
  //
  // `sessionName` + `evidence` carry runtime detail needed by
  // BootstrapOrchestrator to construct AttentionNode[] for the mixed
  // launched+attention_required path (the route's 3-part error
  // response needs sessionName for the tmux-attach hint). Optional
  // because legacy callers don't supply them on terminal-only paths.
  nodes: {
    logicalId: string;
    status: "launched" | "failed" | "attention_required";
    error?: string;
    sessionName?: string;
    evidence?: string;
  }[];
  warnings?: string[];
}

// -- Expansion types --

export interface ExpansionPodFragment {
  id: string;
  label: string;
  summary?: string;
  /** The pod's on_demand, its members' default, as authored (the RigSpec validator checks it). */
  onDemand?: unknown;
  members: Array<{
    /** Canonical RigSpec member fields pass through unchanged; the schema validates them. */
    [field: string]: unknown;
    id: string;
    runtime: string;
    agentRef?: string;
    profile?: string;
    cwd?: string;
    model?: string;
    /** As written: the canonical RigSpec schema trims a text effort and ignores any other value with an advisory. */
    effort?: unknown;
    codexConfigProfile?: string;
    claudePermissions?: unknown;
    claudeAutoMode?: unknown;
    claudeDenyInsteadOfPrompting?: unknown;
    claudeDeniedMcpServers?: unknown;
    claudeToken?: unknown;
    claudeMcp?: unknown;
    codexPermissions?: unknown;
    /** OPR.0.4.8.3 Seam B: per-seat permission_policy REF — threaded through the
     *  expansion ingress exactly like role (never silently dropped). Typed UNKNOWN
     *  (R2 at 4ac243c3): the ingress preserves RAW presence — including null and other
     *  invalid shapes — so the ONE canonical RigSpec validator rejects present-invalid
     *  values; the normalizer must never erase presence into absence/floor. */
    permissionPolicy?: unknown;
    restorePolicy?: string;
    label?: string;
    /**
     * OPR.0.4.6.FAC1: optional seat-side role; threaded through
     * buildExpansionSpecObject → the pod-member schema → nodes.role
     * (a provided role is never silently dropped — the sibling-layer
     * rule).
     */
    role?: string;
    /** Optional session source declaration; threaded through to launch. */
    sessionSource?: SessionSourceSpec;
    /**
     * Optional reference to a named starter registry entry; threaded
     * through expansion → buildSyntheticSpec → daemon instantiation,
     * matching the pass-through shape of `sessionSource`.
     */
    starterRef?: StarterRefSpec;
  }>;
  edges: Array<{ from: string; to: string; kind: string }>;
}

export interface ExpansionRequest {
  rigId: string;
  pod: ExpansionPodFragment;
  crossPodEdges?: Array<{ from: string; to: string; kind: string }>;
  rigRoot?: string;
}

export interface ExpansionNodeOutcome {
  logicalId: string;
  nodeId: string;
  // OPR.0.3.2.CT — `attention_required` is a recoverable parked state
  // (e.g., workspace-trust prompt awaiting operator action). The
  // session row's startup_status carries the same signal so `rig ps`
  // surfaces it. Distinct from `failed` (terminal).
  status: "launched" | "failed" | "attention_required";
  error?: string;
  sessionName?: string;
}

export type ExpansionResult =
  | { ok: true; status: "ok" | "partial" | "failed"; podId: string; podNamespace: string; nodes: ExpansionNodeOutcome[]; warnings: string[]; retryTargets: string[] }
  | { ok: false; code: string; error: string };

// -- Context usage types --

export type ContextAvailability = "known" | "unknown";

export type ContextUnknownReason =
  | "unsupported_runtime"
  | "window_capacity_unknown"
  | "not_managed"
  | "missing_sidecar"
  | "parse_error"
  | "stale"
  | "session_mismatch"
  | "stale_generation"
  | "ownership_unknown"
  | "credential_unavailable"
  | "no_data";

/** Display-only configured budget. This is not an observed native compaction trigger. */
export interface ConfiguredContextBudget {
  tokens: number;
  usedPercentage: number | null;
  source: "CLAUDE_CODE_AUTO_COMPACT_WINDOW";
}

/** The outcome of composing the settings actually sent to Claude. */
export type StatusLineDecision = {
  decision: "kept_custom";
  layer?: "user" | "project" | "local" | "--settings";
  collectorAdded: false;
} | {
  decision: "collector_added";
  collectorAdded: true;
} | {
  decision: "unknown";
  reason: "settings_unreadable" | "private_staging_failed" | "collector_unavailable" | "settings_disabled";
  collectorAdded: false;
};

export interface ContextUsage {
  availability: ContextAvailability;
  reason: ContextUnknownReason | null;
  // "pi_usage_entries" is Pi's OWN persisted usage (fed by the runner's posted
  // entries) — kept distinct from "runner_reported" because the token
  // threshold's reader treats runner_reported rows as non-samples, and `rig ps`
  // renders the two labels differently.
  source: "claude_statusline_json" | "codex_token_count_jsonl" | "pi_usage_entries" | "runner_reported" | "omp_extension_json" | null;
  /** Set when a non-runner harness filed the reading through a context-report credential. */
  reporter?: "harness";
  /** Claude: of the model's full context window, on every Claude Code version; null when a 2.1.336+ sample lacks the
   *  token fields to derive it. */
  usedPercentage: number | null;
  remainingPercentage: number | null;
  contextWindowSize: number | null;
  totalInputTokens: number | null;
  totalOutputTokens: number | null;
  currentUsage: string | null;
  configuredBudget?: ConfiguredContextBudget | null;
  /** Claude Code 2.1.336+ only: Claude's own percentage of its auto-compact window (of the full window when
   *  auto-compact is off). Managed compaction and the warning / critical context states use it when present; the
   *  context-usage watchdog threshold and the displayed percentage use `usedPercentage`. */
  compactionUsedPercentage?: number | null;
  transcriptPath: string | null;
  sessionId: string | null;
  sessionName: string | null;
  sampledAt: string | null;
  fresh: boolean;
  /** Claude only: the statusline's cumulative client-side cost estimate for `sessionId` (USD); null when not reported. */
  clientCostEstimateUsd?: number | null;
  /** Claude only: the occupant generation the status-line collector recorded with this sample; null when none. */
  occupantGeneration?: string | null;
}
