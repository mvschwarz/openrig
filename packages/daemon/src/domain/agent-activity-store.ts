import { FRESHNESS_THRESHOLD_MS } from "./context-usage-store.js";
import { recordClaudeCompactionReading } from "./compaction-observations.js";
import { ActivityGrantStore, type ActivityGrant } from "./activity-grants.js";
import { usableCommunityNativeRef } from "./community-harness-launch-result.js";
import { isCommunityHarnessRuntime } from "./built-in-runtimes.js";
import { validateSessionFileFormat } from "./resume-token-validation.js";
import { parseSqliteUtcMs } from "./sqlite-time.js";
import { eventsRewriteCount } from "./event-rewrites.js";
import { AGENT_RUNNER_HOSTED_PI_RPC, SessionRegistry, physicalSessionName, recordedRunner, sessionCommunityRunnerSelect } from "./session-registry.js";
import { claudeProviderFailureReason, isClaudeRateLimitHook } from "./provider/claude-interruption.js";
import type Database from "better-sqlite3";
import type { EventBus } from "./event-bus.js";
import type { AgentActivity, PersistedEvent, RunnerObservation, RunnerObservations } from "./types.js";
import { ELICITATION_DESCRIPTOR, PermissionStopObservations, unavailablePermissionStop, type PermissionStopStatus } from "./permission-stop-observation.js";
import type { ActivityCondition, ExpectedActivity, ExpectedConversation } from "./expected-conversation.js";

export const AGENT_ACTIVITY_FRESHNESS_MS = 5 * 60 * 1000;

export interface HookActivityInput {
  turnId?: string | null;
  hookAgentId?: string | null;

  runtime: string | null;
  sessionName?: string | null;
  nodeId?: string | null;
  hookEvent: string;
  subtype?: string | null;
  occurredAt?: string | null;
  /** W2a-1 — the EMITTING occupant's generation, CARRIED source-bound on the hook (the producer/relay
   *  supplies it at fire time; the route ingests it). NOT inferred from record-time state — that
   *  inference mis-attributes a delayed prior-occupant hook to the live occupant. Absent on a legacy,
   *  excluded, or no-tenure emitting path ⇒ stamped null ⇒ unresolved at read (never false-fresh). */
  generation?: string | null;
  /** The emitter's own order for its posts (OpenRig's pi/omp runner), when it sends one. */
  sourceSequence?: number | null;
  /** How often the emitter promises to report while it stays idle (OpenRig's pi runner). */
  livenessSeconds?: number | null;
  /** #99: the reset instant a Claude usage limit stated; kept only on that typed failure. */
  resetsAt?: string | null;
  /** The provider's own session id the hook reports (Claude's session_id). A stated reset is kept only when this is
   *  the seat's own Claude session (its resume token), so a helper on another login can't park the seat's pool. */
  sessionId?: string | null;
  /** Claude Code's own permission_mode on the hook ("default" is Manual); kept only for a Claude seat's known modes. */
  permissionMode?: string | null;
  /** The relay's hash of a Codex tool call, on its PermissionRequest and PostToolUse (#896). */
  toolCallFingerprint?: string | null;
}

export type RecordHookActivityResult =
  | { ok: true; activity: AgentActivity; event: PersistedEvent }
  /** #896: a Codex PostToolUse that answers no pending permission request. It says nothing else OpenRig reads, so it
   *  isn't recorded, and it can't end another request's wait. */
  | { ok: true; ignored: "not_a_permission_answer" }
  | { ok: false; code: "missing_session_identity" | "session_not_found"; error: string };

export type RunnerObservationReceipt = Pick<RunnerObservation, "runId" | "family" | "sequence" | "receivedAt"> & { eventSeq: number };
export type RecordRunnerObservationResult = { ok: true; observation: RunnerObservationReceipt }
  | { ok: false; code: "invalid_runner_observation" | "runner_observation_conflict" | "runner_observation_unavailable"; error: string }
  | { ok: false; code: "runner_observation_unverified"; retryable: true; error: string };
export type RunnerObservationRead = { report: RunnerObservation | null;
  reason: null | "no_data" | "binding_changed" | "binding_unverified" | "stale" | "sample_time_invalid" | "session_mismatch" };

interface AgentActivityStoreDeps {
  db: Database.Database;
  eventBus: EventBus;
  now?: () => Date;
  freshnessMs?: number;
  /** W2a-1 — resolve the LIVE occupant generation for a node (the shipped occupant-tenure
   *  generation_uuid), or null when UNKNOWN. Injected (not self-constructed) so the store stays
   *  decoupled from SessionRegistry and unit-testable with a fake. When ABSENT the store applies no
   *  generation gate — legacy clock-only freshness — so the existing callers are unchanged until the
   *  producer wiring injects the real resolver. Resolution is SYNCHRONOUS (a better-sqlite3 read),
   *  which is why the gate lives inline in the sync read path with no signature churn to 9 callers. */
  resolveOccupantGeneration?: (nodeId: string) => string | null;
  /** Confirm that a carried generation is registered for this node. A side-effect-free reservation
   * that never committed must remain unresolvable, not become positive mismatch evidence. */
  isRegisteredOccupantGeneration?: (nodeId: string, generation: string) => boolean;
  /** Whether a registered generation was followed only by no-launch adoptions (reconcile, bind, self-attach). Adoption
   * registers the same live process again, so its hooks, still carrying the launch-time generation, are the current
   * occupant's, as the session-identity route already reads them (#2796). A launch after it makes it earlier. */
  isOccupantContinuedByAdoption?: (nodeId: string, generation: string) => boolean;
}

interface SessionLookupRow {
  rig_id: string;
  node_id: string;
  session_name: string;
  runtime: string | null;
  /** 1 when this session's community app was launched as a runner; 0 or NULL otherwise. */
  community_runner?: number | null;
}

interface EventPayloadRow {
  payload: string;
}

/** How many of a node's newest hook records a restart-restore orders by the emitter's own sequence. */
const SOURCE_ORDER_WINDOW = 200;
/** How far back an answered-wait read goes at most, in hook records from the newest, and one page of that read. A wait
 *  that started more records back than the cap counts as none, as an unreadable one. */
const PERSON_WAIT_READ_CAP = 10_000;
const PERSON_WAIT_PAGE = 500;

/** The identity of a node's window of newest hook records: how many there are and the seqs at its two ends, read from
 *  idx_events_node_type_seq alone (no payload is read), plus the count of event rewrites. A node's hook records are
 *  only appended (which moves the newest end) or rewritten and removed by queue erasure (which notes it). */
export const WINDOW_KEY_SQL = `SELECT count(*) AS n, min(seq) AS lo, max(seq) AS hi FROM (
    SELECT seq FROM events WHERE node_id = ? AND type = 'agent.activity' ORDER BY seq DESC LIMIT ${SOURCE_ORDER_WINDOW})`;
/** Past this many remembered window reads the memo starts over. There is one entry per node, session and read; a
 *  session entry holds at most SOURCE_ORDER_WINDOW payloads, so this also bounds the memory it can hold. */
const WINDOW_MEMO_MAX = 512;
/** The newest record of the window by the emitter's order, for one session when named. */
const LATEST_BY_SOURCE_ORDER_SQL = `
        SELECT payload, seq FROM (
          SELECT payload, seq FROM events
          WHERE node_id = ? AND type = 'agent.activity'
          ORDER BY seq DESC LIMIT ${SOURCE_ORDER_WINDOW})
        WHERE (? IS NULL OR json_extract(payload, '$.sessionName') = ?)
        ORDER BY json_extract(payload, '$.activity.eventAt') DESC,
          COALESCE(json_extract(payload, '$.activity.sourceSequence'), 0) DESC, seq DESC`;
/** One session's records of the window, newest first by the emitter's order. */
const SESSION_WINDOW_SQL = `
      SELECT payload FROM (
        SELECT payload, seq FROM events
        WHERE node_id = ? AND type = 'agent.activity'
        ORDER BY seq DESC LIMIT ${SOURCE_ORDER_WINDOW})
      WHERE json_extract(payload, '$.sessionName') = ?
      ORDER BY json_extract(payload, '$.activity.eventAt') DESC,
        COALESCE(json_extract(payload, '$.activity.sourceSequence'), 0) DESC, seq DESC`;

export class AgentActivityStore {
  private readonly permissionStops: PermissionStopObservations;
  private readonly elicitations: PermissionStopObservations;
  readonly db: Database.Database;
  private readonly eventBus: EventBus;
  private readonly now: () => Date;
  /** The window within which a stored hook counts as recent (read-only for diagnostics). */
  readonly freshnessMs: number;
  private readonly resolveOccupantGeneration?: (nodeId: string) => string | null;
  private readonly isRegisteredOccupantGeneration?: (nodeId: string, generation: string) => boolean;
  private readonly isOccupantContinuedByAdoption?: (nodeId: string, generation: string) => boolean;
  /** Rows of window reads by read and node, with the window key they were read under. Only rows are kept: occupant,
   *  freshness and time decisions are made from them on every call. */
  private readonly windowMemo = new Map<string, { key: string; rows: unknown[] }>();
  /** latestUnsupersededFinishedTurn's scan of one remembered window (by the rows' identity, so a changed window is scanned
   *  again): the Stop it found, before the occupant check, which is made on every call. A burst of node reads parses a
   *  seat's window once instead of once per read. */
  private readonly finishedTurnScans = new WeakMap<object, AgentActivity | null>();

  constructor(deps: AgentActivityStoreDeps) {
    this.db = deps.db;
    this.eventBus = deps.eventBus;
    this.now = deps.now ?? (() => new Date());
    this.permissionStops = new PermissionStopObservations(this.now);
    this.elicitations = new PermissionStopObservations(this.now, undefined, new Set([ELICITATION_DESCRIPTOR]));
    this.freshnessMs = deps.freshnessMs ?? AGENT_ACTIVITY_FRESHNESS_MS;
    this.resolveOccupantGeneration = deps.resolveOccupantGeneration;
    this.isRegisteredOccupantGeneration = deps.isRegisteredOccupantGeneration;
    this.isOccupantContinuedByAdoption = deps.isOccupantContinuedByAdoption;
  }

  /** Bound at ingress, then checked again here and at read. No event or oracle mutation. */
  observePermissionStop(input: { nodeId: string; sessionName: string; generation: string;
    actor: unknown; at: unknown; command?: unknown; ruleSuggestions?: unknown; completed: boolean }): void {
    try {
      const session = this._resolveSession({ nodeId: input.nodeId, sessionName: input.sessionName });
      if (!session || session.node_id !== input.nodeId || session.session_name !== input.sessionName || session.runtime !== "claude-code"
        || this.resolveOccupantGeneration?.(input.nodeId) !== input.generation
        || this.isRegisteredOccupantGeneration?.(input.nodeId, input.generation) !== true) return;
      this.permissionStops.observe(input);
    } catch { /* Optional diagnostic failure cannot change hook behavior. */ }
  }

  getPermissionStopForNode(nodeId: string, sessionName: string): PermissionStopStatus {
    try {
      const generation = this.currentClaudeOccupantGeneration(nodeId, sessionName);
      if (!generation) {
        this.permissionStops.forget(nodeId);
        return unavailablePermissionStop();
      }
      return this.permissionStops.read(nodeId, generation);
    } catch { return unavailablePermissionStop(); }
  }

  /** An MCP elicitation reaching the seat's Claude (`completed` for its result or a later tool batch). Only the actor
   *  and time are kept, with the same occupant checks as a permission request. No event, attention or activity. */
  observeElicitation(input: { nodeId: string; sessionName: string; generation: string; actor: unknown; at: unknown;
    completed: boolean }): void {
    try {
      if (this.currentClaudeOccupantGeneration(input.nodeId, input.sessionName) !== input.generation) return;
      this.elicitations.observe({ ...input, command: ELICITATION_DESCRIPTOR });
    } catch { /* Optional observation failure cannot change hook behavior. */ }
  }

  /** The newest permission or elicitation request from this occupant's main session that nothing settled yet, as an
   *  ISO time, else null. Evidence a request reached that path, never that a dialog is open; a subagent's request
   *  isn't tied to the main pane, so it doesn't count. */
  getUnsettledInputRequestForNode(nodeId: string, sessionName: string): string | null {
    try {
      const generation = this.currentClaudeOccupantGeneration(nodeId, sessionName);
      if (!generation) return null;
      const times = [this.permissionStops, this.elicitations]
        .map(observations => observations.unsettledRequestAt(nodeId, generation, null))
        .filter((at): at is number => at !== null);
      return times.length ? new Date(Math.max(...times)).toISOString() : null;
    } catch { return null; }
  }

  /** The current registered generation of a running, unretired Claude occupant bound to this session, else null. */
  private currentClaudeOccupantGeneration(nodeId: string, sessionName: string): string | null {
    const generation = this.resolveOccupantGeneration?.(nodeId);
    const session = this._resolveSession({ nodeId, sessionName });
    const status = this.db.prepare(`SELECT s.status, n.occupant_lifecycle FROM sessions s JOIN nodes n ON n.id = s.node_id
      WHERE s.node_id = ? ORDER BY s.id DESC LIMIT 1`).get(nodeId) as { status: string; occupant_lifecycle: string } | undefined;
    if (!generation || !session || session.node_id !== nodeId || session.session_name !== sessionName
      || session.runtime !== "claude-code" || status?.status !== "running" || status.occupant_lifecycle === "retired"
      || this.isRegisteredOccupantGeneration?.(nodeId, generation) !== true) return null;
    return generation;
  }

  /** #99: whether a hook's Claude session id is the seat's own Claude session (its current resume token). A helper
   *  Claude started from the seat's shell posts as the seat but runs its own session, possibly on another login. */
  private claudeSessionOwnership(nodeId: string, hookSessionId: string | null | undefined): "own" | "foreign" | "unknown" {
    const hook = typeof hookSessionId === "string" ? hookSessionId.trim() : "";
    if (!hook) return "unknown";
    const row = this.db.prepare("SELECT resume_type, resume_token FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1")
      .get(nodeId) as { resume_type: string | null; resume_token: string | null } | undefined;
    const own = row?.resume_type === "claude_id" ? row.resume_token?.trim() : "";
    return !own ? "unknown" : own === hook ? "own" : "foreign";
  }

  /** #4219: who a SessionStart(compact) report came from, by the session id the seat has stored. "own": the id is one of the
   *  seat's own Claude sessions (any row, so a late predecessor report still matches). "foreign": the id is another seat's
   *  recorded session, positive evidence of another session (checked even when this seat has no token yet). An id that matches no row of this seat is "unknown": the seat's
   *  own session may have been replaced in place, and a helper in the same directory can overwrite the stored id (a
   *  separate defect), so nothing is inferred. No id: "unknown". */
  private compactReportOwnership(nodeId: string, hookSessionId: string | null | undefined): "own" | "foreign" | "unknown" {
    const hook = typeof hookSessionId === "string" ? hookSessionId.trim() : "";
    if (!hook) return "unknown";
    const rows = this.db.prepare("SELECT resume_token FROM sessions WHERE node_id = ? AND resume_type = 'claude_id' AND resume_token IS NOT NULL AND resume_token <> ''")
      .all(nodeId) as Array<{ resume_token: string }>;
    if (rows.some((r) => r.resume_token.trim() === hook)) return "own";
    return this.db.prepare("SELECT 1 FROM sessions WHERE node_id <> ? AND resume_type = 'claude_id' AND resume_token = ? LIMIT 1").get(nodeId, hook) ? "foreign" : "unknown";
  }

  private isSeatOwnClaudeSession(nodeId: string, hookSessionId: string | null | undefined): boolean {
    return this.claudeSessionOwnership(nodeId, hookSessionId) === "own";
  }

  recordHookEvent(input: HookActivityInput): RecordHookActivityResult {
    if (!input.sessionName && !input.nodeId) {
      return {
        ok: false,
        code: "missing_session_identity",
        error: "Hook activity requires a managed sessionName or nodeId",
      };
    }

    const session = this._resolveSession(input);
    if (!session) {
      return {
        ok: false,
        code: "session_not_found",
        error: "Hook activity did not match a managed session. List seats with: rig ps --nodes",
      };
    }

    const sampledAt = this.now().toISOString();
    const eventAt = parseTimestamp(input.occurredAt) ?? sampledAt;
    // W2a-1 — SOURCE-BOUND stamp: the emitting occupant's generation is CARRIED on the hook (supplied
    // by the producer/relay at fire time, ingested by the route), NEVER inferred from record-time
    // state. A delayed prior-occupant hook recorded after a new tenure minted carries its OWN (prior)
    // generation, so the read detects a mismatch rather than crediting it to the live occupant — and
    // this is immune to boot_at precision / clock skew because nothing is timed. Absent on a legacy,
    // excluded, or no-tenure emitting path ⇒ null ⇒ unresolved at read (the P21 claimed-era pattern:
    // absence recorded as its own state, never false-fresh). No record-time
    // resolver call — the live-gen resolver is used only at READ, for the comparison.
    const generation = input.generation ?? null;
    const activity = normalizeHookActivity({
      // Stamp the emitter's claimed runtime (consumers such as the provider
      // tap filter on it); semantics that depend on the runtime use the seat's.
      runtime: input.runtime ?? session.runtime,
      seatRuntime: session.runtime,
      communityRunner: recordedRunner(session.community_runner),
      piRpc: session.community_runner === AGENT_RUNNER_HOSTED_PI_RPC,
      hookEvent: input.hookEvent,
      subtype: input.subtype ?? null,
      sampledAt,
      eventAt,
      generation,
    });
    activity.turnId = input.turnId ?? null;
    // #896: a Codex request keeps its tool call's fingerprint. A PostToolUse is recorded only when it answers the seat's
    // pending request: its tool ran, so nobody is being asked about it any more. Any other PostToolUse is left out.
    if (session.runtime === "codex" && (input.hookEvent === "PermissionRequest" || input.hookEvent === "PostToolUse")) {
      const fingerprint = typeof input.toolCallFingerprint === "string" && /^[0-9a-f]{32}$/.test(input.toolCallFingerprint)
        ? input.toolCallFingerprint : null;
      if (input.hookEvent === "PostToolUse") {
        if (!fingerprint || !this.answersCodexPermission(session.node_id, { generation, turnId: activity.turnId, fingerprint, eventAt })) {
          return { ok: true, ignored: "not_a_permission_answer" };
        }
        activity.reason = "permission_request_answered";
      }
      if (fingerprint) activity.toolCallFingerprint = fingerprint;
    }
    // A Claude seat at a permission prompt names what it asks about with the constant descriptor its PermissionRequest left
    // (#2562: "Bash: npm [arguments hidden]", "Bash: details withheld", "Tool: Write"), never the command itself, so a
    // prompt card can say more than "a prompt". Only an open request from this occupant counts.
    if (session.runtime === "claude-code" && activity.state === "needs_input"
      && ((input.hookEvent === "Notification" && input.subtype === "permission_prompt") || input.hookEvent === "PermissionPromptConfirmed")) {
      const stop = this.getPermissionStopForNode(session.node_id, session.session_name);
      if (stop.state === "request_observed") activity.evidence = stop.command;
    }
    if (input.hookAgentId !== undefined) activity.hookAgentId = input.hookAgentId;
    if (session.runtime === "claude-code" && typeof input.permissionMode === "string" && CLAUDE_PERMISSION_MODES.has(input.permissionMode)) {
      activity.claudePermissionMode = input.permissionMode;
    }
    if (input.sourceSequence) activity.sourceSequence = input.sourceSequence;
    if (input.livenessSeconds) activity.livenessSeconds = input.livenessSeconds;
    // #4219: a Claude SessionStart(compact) keeps the session it came from and whether that was the seat's own when it was
    // recorded, so the count can tell the agent, a helper and a predecessor apart without inferring it later.
    const compactReport = session.runtime === "claude-code" && input.hookEvent === "SessionStart" && input.subtype === "compact";
    const ownership = compactReport ? this.compactReportOwnership(session.node_id, input.sessionId) : null;
    if (compactReport && ownership) {
      activity.hookSessionId = typeof input.sessionId === "string" && input.sessionId.trim() ? input.sessionId.trim() : null;
      activity.sessionOwnership = ownership;
    }
    if (input.resetsAt && isClaudeRateLimitHook(activity.runtime, input.hookEvent, input.subtype)
      && this.isSeatOwnClaudeSession(session.node_id, input.sessionId)) {
      activity.resetsAt = input.resetsAt;
    }

    const event = this.eventBus.emit({
      type: "agent.activity",
      rigId: session.rig_id,
      nodeId: session.node_id,
      sessionName: session.session_name,
      runtime: activity.runtime ?? session.runtime,
      activity,
    });

    // #4219: the readings around a compaction the seat's session reported (the event is the record; the count is derived).
    // A report from a session known to be another seat's is not this seat's compaction.
    if (compactReport && ownership !== "foreign") {
      recordClaudeCompactionReading(this.db, { nodeId: session.node_id, eventSeq: event.seq, generation, observedAt: eventAt, hookSessionId: activity.hookSessionId }, sampledAt);
    }

    return { ok: true, activity, event };
  }

  /** #896: whether a Codex PostToolUse answers the seat's pending permission request, only where that is unambiguous. In
   *  this occupant's turn there must be exactly one request for the same tool call and no answer to it yet; every other
   *  request of the turn must already have its answer; the result must come after the request; and, in the emitter's
   *  own order, nothing must have happened after that request except the turn's requests and answers. Those checks read the
   *  occupant's whole retained hook history for the turn and for everything dated after the request, not a window by arrival,
   *  so records arriving late or replayed in any number can't hide a newer request. So a delayed or replayed result, two
   *  requests with the same input, a new turn, a Stop or another tool's result answers nothing, and a request still waiting
   *  keeps waiting. When it can't tell (no occupant generation, a request with no fingerprint, a request not among the
   *  newest SOURCE_ORDER_WINDOW records), nothing is answered. The pane check's own prompt records are left out of both
   *  reads. */
  private answersCodexPermission(nodeId: string,
    post: { generation: string | null; turnId: string | null; fingerprint: string; eventAt: string }): boolean {
    if (!post.turnId || !post.generation) return false;
    const parse = (rows: EventPayloadRow[]) => rows.map(row => parseActivityPayload(row.payload)?.activity)
      .filter((hook): hook is AgentActivity => !!hook && hook.generation === post.generation);
    const paneRecords = `json_extract(payload, '$.activity.rawEvent') NOT IN ('PermissionPromptConfirmed', 'PermissionPromptCleared')`;
    // A cheap first look, newest records by arrival: most results answer no request at all.
    const recent = parse(this.db.prepare(`SELECT payload FROM events WHERE node_id = ? AND type = 'agent.activity'
      AND ${paneRecords} ORDER BY seq DESC LIMIT ${SOURCE_ORDER_WINDOW}`).all(nodeId) as EventPayloadRow[]);
    const since = recent.filter(hook => hook.rawEvent === "PermissionRequest" && hook.turnId === post.turnId
      && hook.toolCallFingerprint === post.fingerprint).map(hook => hook.eventAt).filter(Boolean).sort()[0];
    if (!since) return false;
    // Then the occupant's whole retained history, through its index: every record of the turn, and every record the emitter
    // dated at or after the request, in whatever order they arrived. A window by arrival can't show that nothing is newer.
    const hooks = parse(this.db.prepare(`SELECT payload ${RUNTIME_HOOK_ROWS} AND ${RUNTIME_HOOK_GENERATION} = ? AND ${paneRecords}
      AND (json_extract(payload, '$.activity.turnId') = ? OR json_extract(payload, '$.activity.eventAt') >= ?)`)
      .all(nodeId, post.generation, post.turnId, since) as EventPayloadRow[]);
    const ofTurn = (hook: AgentActivity) => hook.evidenceSource === "runtime_hook" && hook.turnId === post.turnId
      && (hook.rawEvent === "PermissionRequest" || hook.rawEvent === "PostToolUse");
    const count = (event: string, fingerprint: string | undefined) =>
      hooks.filter(hook => ofTurn(hook) && hook.rawEvent === event && hook.toolCallFingerprint === fingerprint).length;
    // Unambiguous only: exactly one request for this tool call and no answer to it yet. Two requests with the same input,
    // a repeat or a replay leave it waiting.
    const requests = hooks.filter(hook => ofTurn(hook) && hook.rawEvent === "PermissionRequest");
    const matched = requests.filter(hook => hook.toolCallFingerprint === post.fingerprint);
    if (matched.length !== 1 || count("PostToolUse", post.fingerprint) !== 0) return false;
    const request = matched[0]!;
    // The result must be shown to come after the request. One dated in the same millisecond can't be (the relay sends no
    // sequence), and Codex's sandboxed first try of the same command, just before the request, can share it.
    if (!hookPrecedes(request, { eventAt: post.eventAt })) return false;
    // Every other request of the turn already answered, one answer each.
    if (requests.some(hook => !hook.toolCallFingerprint
      || (hook.toolCallFingerprint !== post.fingerprint
        && count("PostToolUse", hook.toolCallFingerprint) < count("PermissionRequest", hook.toolCallFingerprint)))) return false;
    // Anything else read must be demonstrably earlier than the request. An equal time with no sequence to order the two
    // (Codex's relay sends milliseconds and no sequence) can't be, so it answers nothing. The turn's own start isn't a rival.
    return !hooks.some(hook => !ofTurn(hook) && !(hook.rawEvent === "UserPromptSubmit" && hook.turnId === post.turnId)
      && !hookPrecedes(hook, request));
  }

  /** Observation-only ingress. The receipt and dedup decision share the existing event transaction;
   * no activity, model/context cache or independent identity verdict is invented here. */
  recordRunnerObservation(grant: ActivityGrant, input: Record<string, unknown>): RecordRunnerObservationResult {
    const invalid = (): RecordRunnerObservationResult => ({ ok: false, code: "invalid_runner_observation", error: "Invalid observation report." });
    const occurredAt = runnerTimestamp(input.occurredAt);
    const observations = normalizeRunnerObservations(input.observations, grant);
    if (!grant.runId || input.runId !== grant.runId || !Number.isSafeInteger(input.sequence) || (input.sequence as number) <= 0
      || !occurredAt || !observations || input.hookEvent !== undefined || input.eventFamily !== undefined
      || (input.runtime !== undefined && input.runtime !== grant.binding?.runtime)) return invalid();
    const sequence = input.sequence as number;
    const receipt = (report: RunnerObservation, eventSeq: number): RunnerObservationReceipt => ({ runId: report.runId,
      family: report.family, sequence: report.sequence, receivedAt: report.receivedAt, eventSeq });
    return this.eventBus.withNotifyEnvelope(register => {
      const grants = new ActivityGrantStore(this.db);
      let standing: ReturnType<ActivityGrantStore["standing"]> = "unverified";
      try { standing = grants.standing(grant.grantId); } catch { /* A failed standing read is uncertainty, not revocation. */ }
      if (standing === "unverified" || standing === "pending") return { ok: false, code: "runner_observation_unverified", retryable: true,
        error: "This runner observation's bound run couldn't be verified now; retry verification; nothing was recorded." };
      if (standing !== "current") return { ok: false, code: "runner_observation_unavailable", error: "The bound runner is unavailable." };
      const session = this.db.prepare(`SELECT s.id AS sessionId, n.rig_id AS rigId FROM sessions s JOIN nodes n ON n.id=s.node_id
        WHERE s.node_id=? ORDER BY s.id DESC LIMIT 1`).get(grant.nodeId) as { sessionId: string; rigId: string } | undefined;
      if (!session) return { ok: false, code: "runner_observation_unavailable", error: "The bound session is unavailable." };
      const previous = this.db.prepare(`SELECT seq, payload FROM events WHERE node_id=? AND type='agent.runner_observation'
        AND json_extract(payload,'$.runId')=? AND json_extract(payload,'$.family')='observation'
        AND json_extract(payload,'$.sequence')=? LIMIT 1`).get(grant.nodeId, grant.runId, sequence) as { seq: number; payload: string } | undefined;
      if (previous) {
        const report = JSON.parse(previous.payload) as RunnerObservation;
        if (report.occurredAt !== occurredAt || JSON.stringify(report.observations) !== JSON.stringify(observations)) {
          return { ok: false, code: "runner_observation_conflict", error: "This observation sequence already names a different report." };
        }
        return { ok: true, observation: receipt(report, previous.seq) };
      }
      const report: RunnerObservation = { nodeId: grant.nodeId, sessionRowId: session.sessionId, generation: grant.generation,
        runId: grant.runId!, grantId: grant.grantId, family: "observation", sequence, occurredAt,
        receivedAt: this.now().toISOString(), observations };
      const event = this.eventBus.persistWithinTransaction({ type: "agent.runner_observation", rigId: session.rigId, ...report });
      register(event);
      if (observations.session && this.getRunnerObservation(grant.nodeId, "session", { freshnessMs: FRESHNESS_THRESHOLD_MS }).report?.sequence === sequence) {
        const row = this.db.prepare("SELECT session_name,resume_token FROM sessions WHERE id=?").get(session.sessionId) as
          { session_name: string; resume_token: string | null };
        // Known Core references are never replaced or re-verified by a runner claim, including matching repeats.
        const runtime = grant.binding!.runtime;
        const sessionFile = runtime === "pi" || runtime === "omp" || grant.binding!.runner === AGENT_RUNNER_HOSTED_PI_RPC;
        // Reporting a path is not authority to persist a token the owning adapter cannot resume.
        if (!row.resume_token && (!sessionFile || validateSessionFileFormat(observations.session.nativeRef).ok)) {
          const resumeType = runtime === "pi" || runtime === "omp" ? `${runtime}_session_file` : `community:${runtime}`;
          new SessionRegistry(this.db).recordLauncherReportedToken(session.sessionId, resumeType, observations.session.nativeRef);
          register(this.eventBus.persistWithinTransaction({ type: "agent.session_identity", rigId: session.rigId,
            nodeId: grant.nodeId, sessionName: row.session_name, runtime, sessionId: observations.session.nativeRef, provenance: "launcher" }));
        }
      }
      return { ok: true, observation: receipt(report, event.seq) };
    });
  }

  /** Latest supplied component in the current authenticated run. A bad newest sample never selects an older one.
   * The reader supplies its existing freshness policy; rotation/adoption can retain facts, a new run cannot. */
  getRunnerObservation(nodeId: string, component: keyof RunnerObservations, policy: { freshnessMs: number; runtime?: string }): RunnerObservationRead {
    const unknown = (reason: RunnerObservationRead["reason"]): RunnerObservationRead => ({ report: null, reason });
    try {
      const grants = new ActivityGrantStore(this.db), active = grants.activeForNode(nodeId);
      if (!active?.runId) return unknown("no_data");
      if (policy.runtime !== undefined && active.binding?.runtime !== policy.runtime) return unknown("binding_changed");
      const standing = grants.standing(active.grantId);
      if (standing === "unverified") return unknown("binding_unverified");
      if (standing !== "current") return unknown("binding_changed");
      const latest = (key: keyof RunnerObservations): RunnerObservation | null => {
        const row = this.db.prepare(`SELECT payload FROM events WHERE node_id=? AND type='agent.runner_observation'
          AND json_extract(payload,'$.runId')=? AND json_extract(payload,'$.family')='observation'
          AND json_type(payload,?) IS NOT NULL ORDER BY json_extract(payload,'$.sequence') DESC, seq DESC LIMIT 1`)
          .get(nodeId, active.runId, `$.observations.${key}`) as { payload: string } | undefined;
        return row ? JSON.parse(row.payload) as RunnerObservation : null;
      };
      const report = latest(component);
      if (!report) return unknown("no_data");
      const source = grants.get(report.grantId);
      if (!source || source.nodeId !== nodeId || source.runId !== active.runId || report.generation !== active.generation
        || (["runtime", "runner", "pane", "panePid"] as const).some(key => source.binding?.[key] !== active.binding?.[key])) return unknown("binding_changed");
      const tenure = this.db.prepare("SELECT boot_at FROM occupant_tenures WHERE node_id=? AND generation_uuid=?")
        .get(nodeId, source.generation) as { boot_at: string } | undefined;
      const sample = Date.parse(report.occurredAt), received = Date.parse(report.receivedAt), now = this.now().getTime();
      const boot = tenure ? parseSqliteUtcMs(tenure.boot_at) : NaN;
      if (!Number.isFinite(sample) || !Number.isFinite(boot) || sample < boot || sample < Date.parse(source.issuedAt)
        || sample > received || sample > now) return unknown("sample_time_invalid");
      if (now - sample >= policy.freshnessMs) return unknown("stale");
      const session = this.db.prepare("SELECT resume_token FROM sessions WHERE node_id=? ORDER BY id DESC LIMIT 1")
        .get(nodeId) as { resume_token: string | null } | undefined;
      const nativeRefs = [report.observations.session?.nativeRef, latest("session")?.observations.session?.nativeRef];
      if (session?.resume_token && nativeRefs.some(ref => ref && session.resume_token !== ref)) return unknown("session_mismatch");
      return { report, reason: null };
    } catch { return unknown("binding_unverified"); }
  }

  /** #3389: the seat's own report of a compaction: the earliest SessionStart hook with source `compact` recorded for it
   *  at or after `sinceMs` that came from this occupant, read from the persisted events (a daemon that restarted between
   *  the hook and the read still finds it). "This occupant" is the asked generation, or one that only no-launch adoptions
   *  have followed: an adoption mints a new generation for the same live process, whose hooks keep the one it launched
   *  with (#2796, as the activity read and the session-identity route treat it). A report with no generation, or one
   *  from an occupant a later launch replaced, is stored as such and is never returned, so it cannot stand in front of
   *  a later report from this occupant. The generation it carried is returned.
   *
   *  The read is bounded at the write, not by how much the seat has recorded: a report is recorded after it is made, so
   *  one recorded before the second the write started cannot be the report asked for, and the scan starts after the
   *  newest such record. `events.created_at` has whole-second precision, so the bound is the second before the write's
   *  second. The hook's own `eventAt` is still checked on every row that is read. */
  findCompactSessionStart(input: { sessionName: string; sinceMs: number; generation: string }): { observedAt: number; generation: string } | null {
    if (!input.generation || !Number.isFinite(input.sinceMs)) return null;
    const nodeId = this._resolveSession({ sessionName: physicalSessionName(this.db, input.sessionName) })?.node_id;
    if (!nodeId) return null;
    const recordedBefore = new Date(Math.floor(input.sinceMs / 1000) * 1000 - 1000).toISOString().slice(0, 19).replace("T", " ");
    const rows = this.db.prepare(`
      SELECT payload FROM events
      WHERE node_id = ? AND type = 'agent.activity'
        AND seq > COALESCE((SELECT seq FROM events WHERE node_id = ? AND type = 'agent.activity' AND created_at < ?
                            ORDER BY seq DESC LIMIT 1), 0)
        AND json_extract(payload, '$.activity.rawEvent') = 'SessionStart'
        AND json_extract(payload, '$.activity.rawSubtype') = 'compact'
        AND json_extract(payload, '$.activity.generation') IS NOT NULL
        AND json_extract(payload, '$.activity.eventAt') >= ?
      ORDER BY seq DESC LIMIT 200`).all(nodeId, nodeId, recordedBefore, new Date(input.sinceMs).toISOString()) as EventPayloadRow[];
    const same = new Map<string, boolean>();
    const fromThisOccupant = (generation: string): boolean => {
      if (generation === input.generation) return true;
      let known = same.get(generation);
      if (known === undefined) {
        try {
          known = !!this.isRegisteredOccupantGeneration?.(nodeId, generation) && !!this.isOccupantContinuedByAdoption?.(nodeId, generation);
        } catch { known = false; }
        same.set(generation, known);
      }
      return known;
    };
    let earliest: { observedAt: number; generation: string } | null = null;
    for (const row of rows) {
      const activity = parseActivityPayload(row.payload)?.activity;
      const observedAt = activity?.eventAt ? Date.parse(activity.eventAt) : NaN;
      const generation = activity?.generation;
      if (!(observedAt >= input.sinceMs) || typeof generation !== "string" || !fromThisOccupant(generation)) continue;
      // A report from another seat's session is not this seat's compaction (the same attribution the count reads); unknown stays accepted.
      if (activity?.sessionOwnership === "foreign") continue;
      if (!earliest || observedAt < earliest.observedAt) earliest = { observedAt, generation };
    }
    return earliest;
  }

  /** When the permission prompt the seat waits at started, read from this occupant's unbroken run of permission hooks that
   *  ends at its latest hook: the nearest PermissionRequest in that run, or with none, the newest `permission_prompt`
   *  notification. Claude sends PermissionRequest when it asks and the notification about six seconds later, so every
   *  notification that follows a request in the run is that request's. A confirmation read from the
   *  pane joins the run without starting a prompt. Null when another hook, or another occupant's, ends the run before a
   *  prompt hook: then one prompt can't be told from the next. Read in the emitter's order, as the latest hook is. */
  findPermissionPromptStart(input: { sessionName: string; generation: string }): string | null {
    if (!input.generation) return null;
    const session = this._resolveSession({ sessionName: physicalSessionName(this.db, input.sessionName) });
    if (!session) return null;
    const nodeId = session.node_id;
    const rows = this.db.prepare(`
      SELECT payload FROM (
        SELECT payload, seq FROM events
        WHERE node_id = ? AND type = 'agent.activity'
        ORDER BY seq DESC LIMIT ${SOURCE_ORDER_WINDOW})
      ORDER BY json_extract(payload, '$.activity.eventAt') DESC,
        COALESCE(json_extract(payload, '$.activity.sourceSequence'), 0) DESC, seq DESC`).all(nodeId) as EventPayloadRow[];
    let start: AgentActivity | null = null;
    for (const row of rows) {
      const activity = parseActivityPayload(row.payload)?.activity;
      if (!activity || activity.generation !== input.generation || !permissionPromptHook(activity, session.runtime)) break;
      // A confirmation read from the pane joins the run without starting a prompt.
      if (activity.rawEvent === "PermissionPromptConfirmed") continue;
      // The nearest request owns every notification after it in the run, however many; with no request before the run's
      // boundary, the newest notification stands for the prompt, so notification-only prompts stay apart.
      if (activity.rawEvent === "PermissionRequest") { start = activity; break; }
      start ??= activity;
    }
    return start?.eventAt ?? null;
  }

  /** How long the seat waited at permission prompts the person has since answered, counting only the part inside
   *  [sinceMs, untilMs], and when the latest of those waits ended. A wait starts at a hook that shows the seat at a
   *  permission prompt (permissionPromptHook, as the ladder's "blocked" reads it) and ends at the same occupant's next hook
   *  that shows it running or idle, or that ends the prompt (permissionPromptEnded: a cleared prompt, or a Codex request's
   *  answer). A wait still open, one another occupant's hook ends, and a
   *  request no prompt hook confirmed aren't counted: not knowing isn't an answer. The read covers the whole range, however
   *  many hooks followed the wait, up to PERSON_WAIT_READ_CAP records back. Null when no answered wait falls inside it. */
  endedPersonWaits(input: { sessionName: string; sinceMs: number; untilMs: number }): { waitedMs: number; lastEndedAt: string } | null {
    if (!(input.untilMs > input.sinceMs)) return null;
    const session = this._resolveSession({ sessionName: physicalSessionName(this.db, input.sessionName) });
    if (!session) return null;
    // The waits are reused while the node's window is unchanged (windowRows): a claim that reads stalled is read on every
    // view. Each call counts them up to its own end.
    const waits = this.windowRows(`answered-waits:${input.sinceMs}`, session.node_id, null,
      () => this.answeredWaits(session.node_id, session.runtime, input.sinceMs));
    let waitedMs = 0;
    let lastEndedAt: string | null = null;
    for (const wait of waits) {
      const counted = Math.min(wait.endMs, input.untilMs) - Math.max(wait.startMs, input.sinceMs);
      if (counted > 0) { waitedMs += counted; lastEndedAt = wait.endedAt; }
    }
    return waitedMs > 0 && lastEndedAt ? { waitedMs, lastEndedAt } : null;
  }

  /** The node's answered waits that end after sinceMs, in the emitter's order (endedPersonWaits). Read back from the newest
   *  record past sinceMs, then SOURCE_ORDER_WINDOW records more: a prompt already open there, and records that arrived out
   *  of order. Not a fixed count of recent records: a claim's anchor stays put while later hooks arrive, and a count would
   *  let them push an answered wait out of the read. */
  private answeredWaits(nodeId: string, runtime: string | null, sinceMs: number): Array<{ startMs: number; endMs: number; endedAt: string }> {
    const page = this.db.prepare(`SELECT seq, payload FROM events WHERE node_id = ? AND type = 'agent.activity' AND seq < ?
      ORDER BY seq DESC LIMIT ${PERSON_WAIT_PAGE}`);
    const hooks: Array<{ activity: AgentActivity; generation: string; at: number; order: number; seq: number }> = [];
    let before = 0, read = 0, cursor = Number.MAX_SAFE_INTEGER;
    while (before < SOURCE_ORDER_WINDOW && read < PERSON_WAIT_READ_CAP) {
      const rows = page.all(nodeId, cursor) as Array<{ seq: number; payload: string }>;
      if (!rows.length) break;
      for (const row of rows) {
        cursor = row.seq;
        read++;
        const activity = parseActivityPayload(row.payload)?.activity;
        // As the prompt start reads it: a stored hook with the generation it carried. A record without one can't be tied
        // to an occupant, so it neither starts nor ends a wait.
        if (!activity || typeof activity.generation !== "string" || !activity.generation || !activity.eventAt) continue;
        const at = Date.parse(activity.eventAt);
        if (!Number.isFinite(at)) continue;
        if (at < sinceMs) before++;
        const order = Number(activity.sourceSequence ?? 0);
        hooks.push({ activity, generation: activity.generation, at, order: Number.isFinite(order) ? order : 0, seq: row.seq });
      }
    }
    // In the emitter's order: its time, then its own sequence, then arrival.
    hooks.sort((a, b) => a.at - b.at || a.order - b.order || a.seq - b.seq);
    const waits: Array<{ startMs: number; endMs: number; endedAt: string }> = [];
    // An open wait: the segments the pane showed, and the one still accruing (`since`, null while the pane can't be read).
    // It's an answered wait only once the same occupant's clear, running or idle hook ends it; that hook is when it was answered.
    let open: { generation: string; segments: Array<[number, number]>; since: number | null } | null = null;
    for (const { activity, generation, at } of hooks) {
      const state = hookEventState(activity.rawEvent, activity.rawSubtype, runtime, activity.communityRunner === true, activity.piRpc === true);
      // A Codex request confirmed only because its pane couldn't be read (subtype "unverified") still reads "blocked" to the
      // ladder, which holds input on unknown. For credit, unknown counts as no wait: it never opens one, and in an open one it
      // stops the credit without answering it (the seen part counts, the unknown part doesn't). A later shown confirmation
      // resumes the credit in the same wait.
      const unverified = activity.rawEvent === "PermissionPromptConfirmed" && activity.rawSubtype === "unverified";
      if (state === "needs_input" && permissionPromptHook(activity, runtime) === "prompt" && !unverified) {
        if (!open || open.generation !== generation) open = { generation, segments: [], since: at };
        else if (open.since === null) open.since = at;
        continue;
      }
      if (!open) continue;
      if (generation !== open.generation) { open = null; continue; }
      if (unverified) {
        if (open.since !== null) { open.segments.push([open.since, at]); open.since = null; }
        continue;
      }
      // A Codex PostToolUse is recorded only as the answer to the seat's request (#896), so it ends the wait at its own time.
      if (!permissionPromptEnded(activity, runtime) && state !== "running" && state !== "idle") continue;
      if (open.since !== null) open.segments.push([open.since, at]);
      if (at > sinceMs) {
        for (const [startMs, endMs] of open.segments) if (endMs > startMs) waits.push({ startMs, endMs, endedAt: activity.eventAt! });
      }
      open = null;
    }
    return waits;
  }

  getLatestForNode(input: {
    nodeId?: string | null;
    sessionName?: string | null;
    now?: Date;
    /** "source": the newest by the emitter's own order (time, then its sequence) among recent records, not by
     *  arrival. A runner's posts aren't awaited, so an older boundary can arrive after a newer one. */
    order?: "arrival" | "source";
  }): AgentActivity | null {
    if (input.sessionName) input = { ...input, sessionName: physicalSessionName(this.db, input.sessionName) };
    const nodeId = input.nodeId ?? (input.sessionName ? this._resolveSession({ sessionName: input.sessionName })?.node_id : null);
    if (!nodeId) return null;

    const record = input.order === "source" ? this.latestBySourceOrder(nodeId, input.sessionName ?? null) : (() => {
      const row = this.db.prepare(
        "SELECT payload, seq FROM events WHERE node_id = ? AND type = 'agent.activity' ORDER BY seq DESC LIMIT 1"
      ).get(nodeId) as (EventPayloadRow & { seq: number }) | undefined;
      return row ? { seq: row.seq, payload: parseActivityPayload(row.payload) } : null;
    })();
    if (!record?.payload?.activity) return null;
    const payload = record.payload;
    const activity = { ...record.payload.activity, eventSeq: record.seq };
    if (input.sessionName && payload.sessionName !== input.sessionName) return null;

    const referenceTime = input.now ?? this.now();

    // W2a-1 — compare-at-read against the shipped occupant-tenure generation_uuid (pm ruling
    // 2026-08-08, the fully-specified Variant C):
    //  (1) the carried generation is REGISTERED FOR THIS NODE and differs from live ⇒ MISMATCH:
    //      positive evidence the claim belongs to a prior, dead tenure ⇒ unknown +
    //      `generation_mismatch`, stale:true, provenance RESOLVED. An unregistered prelaunch
    //      reservation is absence of evidence and stays UNRESOLVABLE, never mismatch. A generation followed
    //      only by no-launch adoptions isn't a prior tenure: adoption re-registered the same live process,
    //      so it reads as (2) (#2796, as the session-identity route reads it).
    //  (2) both known and EQUAL (incl. a same-native-session relaunch — the ledger treats it as a
    //      continuation with no new generation) ⇒ provenance RESOLVED, deliver normally (fresh).
    //  (3) null on EITHER side ⇒ UNRESOLVABLE: ABSENCE of evidence, not a dead-tenure finding. State
    //      UNKNOWN + its distinct reason, stale:true — NEVER fresh (fresh is a positive liveness claim
    //      the seat has not earned; marking null-tenure fresh is bare-attribution one field over). The
    //      STORE delivers the row carrying generationProvenance='unresolved' at the ACTIVITY layer. The
    //      tap's discard-condition change that turns this label into a still-flowing consumer row is a
    //      FOLLOW-ON (verify-demotion) — NOT this fold; in the INTERIM
    //      the unchanged tap still discards it (a bounded regression whose exposure is the mint-race
    //      transient; the other machine is unaffected — its daemon carries no occupant_tenures table until 0.5.1).
    //      Ignorance and evidence get DIFFERENT verdicts; the two paths must not collapse.
    // Gate runs only when a resolver is injected (else legacy clock-only, no label).
    const verdict = this.occupantVerdict(nodeId, activity, referenceTime);
    if ("demoted" in verdict) return verdict.demoted;
    const generationProvenance = verdict.provenance;

    const eventTime = activity.eventAt ? Date.parse(activity.eventAt) : NaN;
    if (Number.isFinite(eventTime) && referenceTime.getTime() - eventTime > this.freshnessMs) {
      return {
        ...activity,
        state: "unknown",
        reason: "stale_runtime_hook",
        evidenceSource: "runtime_hook",
        sampledAt: referenceTime.toISOString(),
        fallback: false,
        stale: true,
        generationProvenance,
      };
    }

    return {
      ...activity,
      sampledAt: referenceTime.toISOString(),
      fallback: false,
      stale: false,
      generationProvenance,
    };
  }

  /** Compare accepted event identities for the occupant already verified by the conditional send. */
  compareExpectedActivity(identity: ExpectedConversation, generation: string, expected: ExpectedActivity,
    now = this.now()): ActivityCondition | "occupant_changed" {
    const sessionName = physicalSessionName(this.db, identity.sessionName);
    const original = this.db.prepare("SELECT payload FROM events WHERE seq = ? AND node_id = ? AND type = 'agent.activity'")
      .get(expected.eventSeq, identity.nodeId) as EventPayloadRow | undefined;
    const usable = (payload: ReturnType<typeof parseActivityPayload>, occupant: string) => {
      const activity = payload?.activity;
      if (payload?.sessionName !== sessionName || !activity || activity.generation !== occupant
        || activity.runtime !== identity.runtime || activity.hookAgentId != null || typeof activity.eventAt !== "string"
        || typeof activity.rawEvent !== "string" || !activity.rawEvent) return;
      const at = Date.parse(activity.eventAt);
      if (Number.isFinite(at) && now.getTime() - at <= this.freshnessMs) return { at, sequence: activity.sourceSequence ?? 0 };
    };
    const named = original && usable(parseActivityPayload(original.payload), expected.occupantGeneration);
    if (!named) return "unchecked";
    if (expected.occupantGeneration !== generation) return "occupant_changed";
    const latest = this.latestBySourceOrder(identity.nodeId, sessionName);
    if (!latest) return "unchecked";
    const latestOrder = usable(latest.payload, generation);
    if (latestOrder && latest.seq === expected.eventSeq) return "matched";
    // An unrelated hook can obscure the latest main-session activity without disproving it.
    const newestUsable = !latestOrder && this.latestBySourceOrder(identity.nodeId, sessionName,
      payload => usable(payload, generation) !== undefined);
    const current = latestOrder || (newestUsable && usable(newestUsable.payload, generation));
    if (!current) return "unchecked";
    // Emitter order can differ from acceptance order. An order tie alone cannot prove a different event came later.
    return current.at > named.at || (current.at === named.at && current.sequence > named.sequence)
      ? "superseded" : "unchecked";
  }

  /** The typed usage limit (Claude's StopFailure/rate_limit, Codex's at_limit) this occupant still held when the daemon
   *  stopped, read once per seat on a restart, or null. Walks the session's recent records newest first by the emitter's
   *  order: a newer turn of this occupant (a running record) or Codex's usage_limit_cleared ends the limit first. Each
   *  record is judged by the occupant rules getLatestForNode uses (`occupantOf`, #2796): a record of another occupant is
   *  skipped, never deciding this one's hold. Throws when the store can't be read, or when a limit may still be in force
   *  but a record that would decide it can't be shown to be this occupant's; the caller reads the seat as unknown then. */
  latestHeldUsageLimit(input: { nodeId: string; sessionName: string; runtime: string }): AgentActivity | null {
    const rows = this.sessionWindow(input.nodeId, input.sessionName);
    let live: string | null = null;
    try { live = this.resolveOccupantGeneration?.(input.nodeId) ?? null; } catch { /* unknown: no record can be shown to be this occupant's */ }
    let uncertain = false;
    // A clear ends a limit only when it's strictly later, as live: a limit recorded at the clear's own instant still holds,
    // whichever of the two the emitter's sequence or the arrival put first.
    let clearedAt: number | null = null;
    for (const row of rows) {
      const activity = parseActivityPayload(row.payload)?.activity;
      if (!activity) continue;
      const clears = activity.state === "running" || (activity.rawEvent === "Notification" && activity.rawSubtype === "usage_limit_cleared");
      const typed = input.runtime === "codex" ? activity.rawEvent === "at_limit"
        : isClaudeRateLimitHook(input.runtime, activity.rawEvent, activity.rawSubtype);
      if (!clears && !typed) continue;
      if (clearedAt !== null && Date.parse(activity.eventAt ?? "") !== clearedAt) return null;
      const occupant = this.occupantOf(input.nodeId, activity.generation, live);
      if (occupant === "foreign") continue;
      // A clear whose occupant can't be shown may or may not have ended this occupant's limit: keep looking, and if a
      // limit of this occupant is found below it, say unknown rather than claim either way.
      if (occupant === "unknown") { if (typed) throw new Error("usage limit of an unresolved occupant"); uncertain = true; continue; }
      if (clears) {
        const at = Date.parse(activity.eventAt ?? "");
        if (!Number.isFinite(at)) return null;
        clearedAt ??= at;
        continue;
      }
      if (uncertain) throw new Error("usage limit behind a clear of an unresolved occupant");
      return activity;
    }
    return null;
  }

  /** latestHeldUsageLimit for a session name alone (the Codex banner sweep's input), resolved to its node as hook records are. */
  heldUsageLimitForSession(sessionName: string, runtime: string): AgentActivity | null {
    const session = this._resolveSession({ sessionName });
    return session ? this.latestHeldUsageLimit({ nodeId: session.node_id, sessionName: session.session_name, runtime }) : null;
  }

  /** Which occupant a recorded generation belongs to, by getLatestForNode's rules: "current" for the live generation or one
   *  continued only by no-launch adoptions (#2796), "foreign" for a registered tenure a launch replaced, and "unknown"
   *  when either side can't be read or the recorded one isn't registered. */
  private occupantOf(nodeId: string, recorded: string | null | undefined, live: string | null): "current" | "foreign" | "unknown" {
    if (live === null || !recorded) return "unknown";
    try {
      if (this.isRegisteredOccupantGeneration && !this.isRegisteredOccupantGeneration(nodeId, recorded)) return "unknown";
      if (recorded === live) return "current";
      return this.isOccupantContinuedByAdoption?.(nodeId, recorded) === true ? "current" : "foreign";
    } catch {
      return "unknown";
    }
  }

  /** The newest of a node's hook records by the emitter's order (time, then its sequence), for one session when named.
   *  Not by arrival: a runner's posts aren't awaited, so older ones can land after a newer one. Only the node's newest
   *  SOURCE_ORDER_WINDOW records to arrive are ordered, and the session is chosen from those: a runner's heartbeat grows
   *  the history without bound, and a late post can't be behind more than the few still in flight. Filtering the session
   *  before the window would make SQLite walk a new session's whole earlier history. Read once per seat on a restart. */
  private latestBySourceOrder(nodeId: string, sessionName: string | null,
    accept?: (payload: ReturnType<typeof parseActivityPayload>) => boolean): { seq: number; payload: ReturnType<typeof parseActivityPayload> } | null {
    try {
      const rows = accept
        ? this.db.prepare(LATEST_BY_SOURCE_ORDER_SQL).iterate(nodeId, sessionName, sessionName) as IterableIterator<EventPayloadRow & { seq: number }>
        : this.windowRows("latest", nodeId, sessionName, () =>
          this.db.prepare(`${LATEST_BY_SOURCE_ORDER_SQL} LIMIT 1`).all(nodeId, sessionName, sessionName) as Array<EventPayloadRow & { seq: number }>);
      for (const row of rows) {
        const payload = parseActivityPayload(row.payload);
        if (!accept || accept(payload)) return { seq: row.seq, payload };
      }
      return null;
    } catch { return null; } // An unreadable window cannot prove which activity is current.
  }

  /** One session's records of a node's window, newest first by the emitter's order (SESSION_WINDOW_SQL), remembered
   *  while the window is unchanged. */
  private sessionWindow(nodeId: string, sessionName: string): EventPayloadRow[] {
    return this.windowRows("session", nodeId, sessionName, () =>
      this.db.prepare(SESSION_WINDOW_SQL).all(nodeId, sessionName) as EventPayloadRow[]);
  }

  /** The rows `read` returns for a node's window, reused while the window key (WINDOW_KEY_SQL) is unchanged. The key is
   *  one bounded read of the seq index; the window read it saves reads and orders up to SOURCE_ORDER_WINDOW payloads. */
  private windowRows<T>(read: string, nodeId: string, sessionName: string | null, load: () => T[]): T[] {
    // Inside an open transaction a read can see rows a rollback takes back, and a later insert can reuse their seqs.
    if (this.db.inTransaction) return load();
    let k: { n: number; lo: number | null; hi: number | null };
    // A key that can't be read proves nothing about a remembered window: read the window itself, and keep nothing.
    try { k = this.db.prepare(WINDOW_KEY_SQL).get(nodeId) as typeof k; } catch { return load(); }
    const key = `${k.n}:${k.lo}:${k.hi}:${eventsRewriteCount()}`;
    // No session filter and an empty one read differently, so they keep different slots.
    const slot = `${read}\u0000${nodeId}\u0000${sessionName === null ? "*" : `=${sessionName}`}`;
    const memo = this.windowMemo.get(slot);
    if (memo && memo.key === key) return memo.rows as T[];
    const rows = load();
    if (this.windowMemo.size >= WINDOW_MEMO_MAX) this.windowMemo.clear();
    this.windowMemo.set(slot, { key, rows });
    return rows;
  }

  /** The occupant verdict getLatestForNode gives a record (W2a-1, above): a demoted row when the record isn't the
   *  live occupant's or that can't be told, else the provenance it is delivered with. */
  private occupantVerdict(nodeId: string, activity: AgentActivity, referenceTime: Date):
    { demoted: AgentActivity } | { provenance: "resolved" | "unresolved" | undefined } {
    if (this.resolveOccupantGeneration) {
      let liveGeneration: string | null;
      try {
        liveGeneration = this.resolveOccupantGeneration(nodeId);
      } catch {
        // Resolver EXCEPTION (e.g. a transient ledger/db fault) ⇒ DEGRADE to a distinct unknown
        // branch: never crash the read, never render fresh. Distinct from a clean null (unresolvable).
        return { demoted: this.generationDegraded(activity, referenceTime) };
      }
      const recordedGeneration = activity.generation ?? null;
      if (liveGeneration !== null && recordedGeneration !== null) {
        if (this.isRegisteredOccupantGeneration) {
          let registered: boolean;
          try {
            registered = this.isRegisteredOccupantGeneration(nodeId, recordedGeneration);
          } catch {
            return { demoted: this.generationDegraded(activity, referenceTime) };
          }
          if (!registered) {
            return { demoted: this.generationUnresolved(activity, referenceTime, "generation_unresolvable") };
          }
        }
        if (recordedGeneration !== liveGeneration) {
          // A generation followed only by no-launch adoptions is still the live process's (#2796); a launch after it
          // is what makes it a prior tenure.
          let continued: boolean;
          try {
            continued = this.isOccupantContinuedByAdoption?.(nodeId, recordedGeneration) === true;
          } catch {
            return { demoted: this.generationDegraded(activity, referenceTime) };
          }
          if (!continued) return { demoted: this.generationMismatch(activity, referenceTime) };
        }
        return { provenance: "resolved" };
      } else {
        return { demoted: this.generationUnresolved(
          activity,
          referenceTime,
          liveGeneration === null ? "generation_unresolvable" : "generation_unverifiable",
        ) };
      }
    }
    return { provenance: undefined };
  }

  /** #3571: the current occupant's last typed Claude authentication or billing failure that no newer turn has
   *  superseded, or null. Walks the session's recent records newest first by the emitter's order, as getLatestForNode
   *  orders them. Any record that shows a newer turn ends it: a running record, a question to a person (asked only
   *  inside a turn), a Stop or PostToolBatch, or another StopFailure (Claude sends StopFailure instead of Stop, so each
   *  ends its own turn). An idle notification, a compaction or session-start record, or another occupant's record that
   *  shows no turn doesn't. The failure keeps its original event time, typed reason and raw value, and must be the live
   *  occupant's by getLatestForNode's generation rules: an unknown, unresolvable or replaced occupant reads null. Only
   *  the node's newest SOURCE_ORDER_WINDOW records are read. It isn't aged by the freshness window: it reports that the
   *  last failure hasn't been superseded, not a fresh check of the account. */
  latestUnsupersededProviderFailure(input: { nodeId?: string | null; sessionName: string; now?: Date }): AgentActivity | null {
    const sessionName = physicalSessionName(this.db, input.sessionName);
    const nodeId = input.nodeId ?? this._resolveSession({ sessionName })?.node_id;
    if (!nodeId) return null;
    const rows = this.sessionWindow(nodeId, sessionName);
    for (const row of rows) {
      const activity = parseActivityPayload(row.payload)?.activity;
      if (!activity) continue;
      if (activity.state === "running" || activity.state === "needs_input"
        || activity.rawEvent === "Stop" || activity.rawEvent === "PostToolBatch") return null;
      if (activity.rawEvent !== "StopFailure") continue;
      const reason = claudeProviderFailureReason(activity.runtime, activity.rawEvent, activity.rawSubtype);
      if ((reason !== "provider_auth_error" && reason !== "provider_billing_error") || activity.reason !== reason) return null;
      const referenceTime = input.now ?? this.now();
      const verdict = this.occupantVerdict(nodeId, activity, referenceTime);
      if ("demoted" in verdict) return null;
      return { ...activity, sampledAt: referenceTime.toISOString(), fallback: false, stale: false,
        generationProvenance: verdict.provenance };
    }
    return null;
  }

  /** #5275: the current occupant's newest finished Claude turn (a Stop hook) that no later sign-in or billing failure
   *  followed, or null. Claude sends StopFailure instead of Stop when a turn ends on an API error, so such a Stop is evidence
   *  the seat's sign-in works. Walks the same records as latestUnsupersededProviderFailure, newest first by the emitter's
   *  order: a typed authentication or billing StopFailure ends it, and the Stop must be the live occupant's by
   *  getLatestForNode's generation rules (an unknown, unresolvable or replaced occupant reads null). Only the node's newest
   *  SOURCE_ORDER_WINDOW records are read. It isn't aged by the freshness window, so it holds while the seat idles. */
  latestUnsupersededFinishedTurn(input: { nodeId?: string | null; sessionName: string; now?: Date }): AgentActivity | null {
    const sessionName = physicalSessionName(this.db, input.sessionName);
    const nodeId = input.nodeId ?? this._resolveSession({ sessionName })?.node_id;
    if (!nodeId) return null;
    const rows = this.sessionWindow(nodeId, sessionName);
    let found = this.finishedTurnScans.get(rows);
    if (found === undefined) {
      found = null;
      for (const row of rows) {
        const activity = parseActivityPayload(row.payload)?.activity;
        if (!activity) continue;
        if (activity.rawEvent === "StopFailure") {
          const reason = claudeProviderFailureReason(activity.runtime, activity.rawEvent, activity.rawSubtype);
          if (reason === "provider_auth_error" || reason === "provider_billing_error") break;
          continue;
        }
        if (activity.rawEvent === "Stop" && activity.runtime === "claude-code" && activity.evidenceSource === "runtime_hook") { found = activity; break; }
      }
      this.finishedTurnScans.set(rows, found);
    }
    if (!found) return null;
    return "demoted" in this.occupantVerdict(nodeId, found, input.now ?? this.now()) ? null : found;
  }

  /** W2a-1 — the dead-tenure verdict: the claim's occupant generation is REGISTERED FOR THIS NODE and
   *  DIFFERENT from the live generation. The membership gate runs before this helper, so an uncommitted
   *  reservation can never manufacture a positive dead-tenure finding.
   *  It must not be honored as the live seat. Returns unknown + `generation_mismatch`,
   *  stale:true (detection fires), provenance `resolved` (both generations WERE resolved — they simply
   *  differ). This is the ONLY generation case that abstains; a null on either side is UNRESOLVED
   *  provenance and is DELIVERED labelled, never routed here. */
  private generationMismatch(activity: AgentActivity, referenceTime: Date): AgentActivity {
    return {
      ...activity,
      state: "unknown",
      reason: "generation_mismatch",
      generationProvenance: "resolved",
      evidenceSource: "runtime_hook",
      sampledAt: referenceTime.toISOString(),
      fallback: false,
      stale: true,
    };
  }

  /** W2a-1 — the UNRESOLVABLE-provenance verdict (ABSENCE of evidence, not a dead-tenure finding).
   *  State UNKNOWN + a distinct reason + stale:true so no consumer reads it as verified-live (fresh is
   *  a positive liveness claim). The STORE delivers the row carrying generationProvenance:"unresolved"
   *  at the ACTIVITY layer; turning that label into a still-flowing CONSUMER row is the tap FOLLOW-ON
   *  (verify-demotion) — the unchanged tap still discards it in the
   *  INTERIM (a bounded regression, mint-race-transient exposure; the other machine has no occupant_tenures table
   *  until 0.5.1). Kept DISTINCT from generationMismatch: ignorance and evidence get different verdicts,
   *  and the paths must not collapse — at the store now, and at the tap when the follow-on lands. */
  private generationUnresolved(
    activity: AgentActivity,
    referenceTime: Date,
    reason: "generation_unresolvable" | "generation_unverifiable",
  ): AgentActivity {
    return {
      ...activity,
      state: "unknown",
      reason,
      generationProvenance: "unresolved",
      evidenceSource: "runtime_hook",
      sampledAt: referenceTime.toISOString(),
      fallback: false,
      stale: true,
    };
  }

  /** W2a-1 — the resolver-EXCEPTION verdict: the live-generation resolver threw (a transient ledger/db
   *  fault). DEGRADE to unknown + a DISTINCT reason (`generation_resolver_error`) + stale:true, so the
   *  read never crashes and the claim is never rendered fresh; provenance `unresolved`. Kept separate
   *  from a clean null (unresolvable) so a resolver FAULT is distinguishable from an honest ABSENCE. */
  private generationDegraded(activity: AgentActivity, referenceTime: Date): AgentActivity {
    return {
      ...activity,
      state: "unknown",
      reason: "generation_resolver_error",
      generationProvenance: "unresolved",
      evidenceSource: "runtime_hook",
      sampledAt: referenceTime.toISOString(),
      fallback: false,
      stale: true,
    };
  }

  resolveSession(input: { sessionName?: string | null; nodeId?: string | null; runtime?: string | null }): { sessionId: string; rigId: string; nodeId: string; sessionName: string; runtime: string | null } | null {
    const row = this._resolveSession(input);
    if (!row) return null;
    // OMP identity is node-scoped so a reused session name on another node can
    // never receive this seat's resume token. Other runtimes keep main's lookup.
    const sessionRow = ((row.runtime === "omp" || row.runtime === "omp-tui")
      ? this.db.prepare("SELECT id FROM sessions WHERE session_name = ? AND node_id = ? ORDER BY id DESC LIMIT 1").get(row.session_name, row.node_id)
      : this.db.prepare("SELECT id FROM sessions WHERE session_name = ? ORDER BY id DESC LIMIT 1").get(row.session_name)) as { id: string } | undefined;
    if (!sessionRow) return null;
    return { sessionId: sessionRow.id, rigId: row.rig_id, nodeId: row.node_id, sessionName: row.session_name, runtime: row.runtime };
  }

  private _resolveSession(input: { sessionName?: string | null; nodeId?: string | null }): SessionLookupRow | null {
    if (input.nodeId) {
      const row = this.db.prepare(`
        SELECT n.rig_id, n.id AS node_id, s.session_name, n.runtime, ${sessionCommunityRunnerSelect(this.db)} AS community_runner
        FROM nodes n
        LEFT JOIN sessions s ON s.node_id = n.id
          AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1)
        WHERE n.id = ?
        LIMIT 1
      `).get(input.nodeId) as SessionLookupRow | undefined;
      if (row?.session_name) return row;
    }

    if (!input.sessionName) return null;
    const sessionName = physicalSessionName(this.db, input.sessionName);
    const row = this.db.prepare(`
      SELECT n.rig_id, n.id AS node_id, s.session_name, n.runtime, ${sessionCommunityRunnerSelect(this.db)} AS community_runner
      FROM sessions s
      JOIN nodes n ON n.id = s.node_id
      WHERE s.session_name = ?
      ORDER BY s.id DESC
      LIMIT 1
    `).get(sessionName) as SessionLookupRow | undefined;
    return row ?? null;
  }
}

/** Claude Code's permission modes as its hooks name them; "default" is the mode Claude labels Manual. */
export const CLAUDE_PERMISSION_MODES: ReadonlySet<string> = new Set(["default", "plan", "acceptEdits", "auto", "dontAsk", "bypassPermissions"]);

/** The permission mode a Claude seat's own hooks last reported, from its current occupant only: what Claude actually
 *  runs in, where the launch plan can only say what was asked for. Null when that occupant hasn't reported one. */
export function latestClaudePermissionMode(db: Database.Database, nodeId: string): { mode: string; observedAt: string | null } | null {
  try {
    const live = (db.prepare("SELECT generation_uuid AS generation FROM occupant_tenures WHERE node_id = ? ORDER BY generation_ordinal DESC LIMIT 1")
      .get(nodeId) as { generation: string } | undefined)?.generation;
    if (!live) return null;
    const row = db.prepare(`SELECT json_extract(payload, '$.activity.claudePermissionMode') AS mode, json_extract(payload, '$.activity.eventAt') AS observedAt
      FROM events WHERE node_id = ? AND type = 'agent.activity' AND json_valid(payload)
        AND json_extract(payload, '$.activity.generation') = ? AND json_type(payload, '$.activity.claudePermissionMode') = 'text'
      ORDER BY seq DESC LIMIT 1`).get(nodeId, live) as { mode: string; observedAt: string | null } | undefined;
    return row && CLAUDE_PERMISSION_MODES.has(row.mode) ? row : null;
  } catch {
    return null;
  }
}

/** Whether this occupant's runtime hooks have already reported, read from the node's retained activity. Only a hook
 *  stamped with a generation `fromThisOccupant` accepts counts: an unstamped one can't be told from a previous
 *  occupant's. The source-ordering window doesn't apply: later historical hooks must not hide this occupant's report.
 *
 *  Each distinct text generation the node's runtime hooks reported is offered to `fromThisOccupant`, in generation
 *  order, until one is accepted. idx_events_runtime_hook_generation (migration 222) holds exactly those rows keyed by
 *  generation, so each step is one index seek: a node with a long history and no accepted generation costs a few
 *  seeks rather than a walk of every activity row it ever recorded. */
export function occupantRuntimeHookRecorded(db: Database.Database, nodeId: string, fromThisOccupant: (generation: string) => boolean): boolean {
  const first = db.prepare(RUNTIME_HOOK_FIRST_GENERATION_SQL);
  const next = db.prepare(RUNTIME_HOOK_NEXT_GENERATION_SQL);
  for (let row = first.get(nodeId) as { generation: string | null } | undefined; row?.generation != null;
    row = next.get(nodeId, row.generation) as { generation: string | null } | undefined) {
    if (fromThisOccupant(row.generation)) return true;
  }
  return false;
}

// The WHERE terms repeat the index's own, so SQLite can use the partial index; INDEXED BY holds it there, since the
// planner otherwise prefers the node/type/seq index's two equality terms.
const RUNTIME_HOOK_GENERATION = `json_extract(payload, '$.activity.generation')`;
const RUNTIME_HOOK_ROWS = `FROM events INDEXED BY idx_events_runtime_hook_generation
  WHERE node_id = ? AND type = 'agent.activity' AND json_valid(payload)
    AND json_extract(payload, '$.activity.evidenceSource') = 'runtime_hook'
    AND json_type(payload, '$.activity.generation') = 'text'`;
const RUNTIME_HOOK_FIRST_GENERATION_SQL = `SELECT MIN(${RUNTIME_HOOK_GENERATION}) AS generation ${RUNTIME_HOOK_ROWS}`;
const RUNTIME_HOOK_NEXT_GENERATION_SQL = `SELECT MIN(${RUNTIME_HOOK_GENERATION}) AS generation ${RUNTIME_HOOK_ROWS}
    AND ${RUNTIME_HOOK_GENERATION} > ?`;

/** What a hook says about a permission prompt: the one reading behind the wake ladder's "blocked", the prompt's start and
 *  the person's answered waits, so the three can't drift apart. "prompt": the hook shows the seat at a permission prompt
 *  (a `permission_prompt` notification, a prompt confirmed from the pane, or Claude Code's PermissionRequest, which is
 *  its prompt). "request": another runtime's PermissionRequest, such as Codex's, which is a prompt only once the pane
 *  confirms it, and which starts the prompt that confirmation joins. Null: not a permission-prompt hook. */
export function permissionPromptHook(hook: { rawEvent?: string | null; rawSubtype?: string | null } | null | undefined,
  runtime: string | null | undefined): "prompt" | "request" | null {
  if (hook?.rawSubtype === "permission_prompt" || hook?.rawEvent === "PermissionPromptConfirmed") return "prompt";
  if (hook?.rawEvent === "PermissionRequest") return runtime === "claude-code" ? "prompt" : "request";
  return null;
}

/** A hook that ends a permission prompt: OpenRig's own "prompt cleared" record, or a Codex PostToolUse, which is recorded
 *  only when it answers the seat's pending request (#896). */
export function permissionPromptEnded(hook: { rawEvent?: string | null } | null | undefined, runtime: string | null | undefined): boolean {
  return hook?.rawEvent === "PermissionPromptCleared" || (runtime === "codex" && hook?.rawEvent === "PostToolUse");
}

/** The activity a runtime hook event means, before freshness or generation checks. The one mapping behind
 *  ingest, the send gate and the wake ladder. `seatRuntime` is the managed seat's runtime: runtime_error is
 *  an OMP runner signal, and a hook claiming OMP on another runtime's seat must not escalate it. OpenRig's hosted
 *  Pi-protocol runner raises it too for a `protocol: pi-rpc` fork (`piRpc`, its launch record), when the fork reports
 *  no session file; a preset's own runner (`runner: true`) only records it (harness-runner-contract). */
export function hookEventState(rawEvent: string | null | undefined, rawSubtype: string | null | undefined, seatRuntime: string | null, communityRunner = false, piRpc = false): AgentActivity["state"] {
  if (rawEvent === "UserPromptSubmit" || rawEvent === "PreToolUse" || rawEvent === "active") return "running";
  // A community preset's own hook script posts PostToolUse as a working beat (`activity_hooks`). On a built-in runtime it
  // isn't work: Codex's is recorded only as the answer to a pending permission request (#896), which says nothing about
  // whether the turn goes on.
  if (rawEvent === "PostToolUse") return isCommunityHarnessRuntime(seatRuntime) ? "running" : "unknown";
  if (rawEvent === "PermissionRequest") return seatRuntime === "codex" ? "unknown" : "needs_input";
  if (rawEvent === "PermissionPromptConfirmed") return "needs_input";
  if (rawEvent === "Notification") {
    if (rawSubtype === "permission_prompt" || rawSubtype === "elicitation_dialog" || ((seatRuntime === "omp" || seatRuntime === "omp-tui" || piRpc) && rawSubtype === "runtime_error")) return "needs_input";
    return rawSubtype === "idle_prompt" ? "idle" : "unknown";
  }
  // The runner posts Stop when its child process exits: nothing is at a prompt, so it isn't idle.
  if (rawEvent === "Stop" && isRunnerExit(rawSubtype, seatRuntime, communityRunner)) return "unknown";
  if (rawEvent === "Stop" || rawEvent === "SessionEnd" || rawEvent === "stop" || rawEvent === "idle") return "idle";
  return "unknown";
}

/** Whether hook `a` comes before hook `b` in the emitter's own order: event time, then the emitter's sequence. Records
 *  without a sequence are ordered by time alone; equal times without both sequences aren't ordered. */
export function hookPrecedes(a: { eventAt?: string | null; sourceSequence?: number | null }, b: { eventAt?: string | null; sourceSequence?: number | null }): boolean {
  const at = a.eventAt ? Date.parse(a.eventAt) : NaN;
  const bt = b.eventAt ? Date.parse(b.eventAt) : NaN;
  if (!Number.isFinite(at) || !Number.isFinite(bt)) return false;
  if (at !== bt) return at < bt;
  return !!a.sourceSequence && !!b.sourceSequence && a.sourceSequence < b.sourceSequence;
}

/** The runner's Stop for its child's process exit (`pi_exited`, `omp_exited`), on that runtime's seat. A community app's
 *  `<runtime>_exited` means the same only on a session recorded as launched for a runner; any other seat keeps its
 *  existing reading. */
export function isRunnerExit(rawSubtype: string | null | undefined, seatRuntime: string | null, communityRunner = false): boolean {
  return (seatRuntime === "pi" || seatRuntime === "omp" || seatRuntime === "omp-tui" || (communityRunner && !!seatRuntime))
    && rawSubtype === `${seatRuntime}_exited`;
}

/** A runtime hook that leaves the agent waiting on a person: an approval, a picker or an elicitation. */
export function hookMeansNeedsInput(rawEvent: string | null | undefined, rawSubtype: string | null | undefined, seatRuntime: string | null): boolean {
  return hookEventState(rawEvent, rawSubtype, seatRuntime) === "needs_input";
}

/** What the store's latest hook for a seat says: its current state, or, past the freshness window, what its
 *  retained raw event means. Generation-mismatched or unresolvable evidence says nothing ("unknown"). */
export function latestHookState(activity: AgentActivity | null | undefined, seatRuntime: string | null): AgentActivity["state"] {
  if (activity?.evidenceSource !== "runtime_hook") return "unknown";
  if (activity.stale !== true) return activity.state;
  return activity.reason === "stale_runtime_hook"
    ? hookEventState(activity.rawEvent, activity.rawSubtype, seatRuntime, activity.communityRunner === true, activity.piRpc === true) : "unknown";
}

/** The store's latest hook still says the seat waits on a person. Nothing newer was recorded, so nothing
 *  answered it. Shared by the send gate and the wake ladder. */
export function latestHookWaitsOnPerson(activity: AgentActivity | null | undefined, seatRuntime: string | null): boolean {
  return latestHookState(activity, seatRuntime) === "needs_input";
}

/** The seat's live occupant ended its latest turn on a sign-in failure (provider_auth_error) that nothing newer superseded:
 *  it can't act on work until someone signs it in. False when that can't be read: not knowing delivers and reports as
 *  before. Shared by the stuck sweep and the parked-owner reminder, so neither hands work to a seat that can only fail. */
export function seatSignedOut(store: Pick<AgentActivityStore, "latestUnsupersededProviderFailure"> | null | undefined, sessionName: string): boolean {
  try { return store?.latestUnsupersededProviderFailure({ sessionName })?.reason === "provider_auth_error"; } catch { return false; }
}

export function latestHookPermissionPending(activity: AgentActivity | null | undefined, seatRuntime: string | null): boolean {
  return seatRuntime === "codex" && activity?.evidenceSource === "runtime_hook" && (
    (activity.reason === "permission_request_pending" && activity.stale !== true) ||
    (activity.reason === "stale_runtime_hook" && activity.rawEvent === "PermissionRequest")
  );
}

/** The store's latest hook shows the seat moved on after `since`: observed after it, generation-valid, and
 *  meaning work started or the turn ended. Older, absent, mismatched or unknown evidence does not. */
export function latestHookMovedOn(activity: AgentActivity | null | undefined, since: string, seatRuntime: string | null): boolean {
  const observedAt = activity?.eventAt ? Date.parse(activity.eventAt) : NaN;
  if (!(observedAt > Date.parse(since))) return false;
  const state = latestHookState(activity, seatRuntime);
  return state === "running" || state === "idle";
}

function normalizeHookActivity(input: {
  runtime: string | null;
  /** The managed seat's runtime, never a hook's claim. */
  seatRuntime: string | null;
  /** The session was recorded as launched for a community runner (its own launch fact, never a hook's claim). */
  communityRunner?: boolean;
  /** That runner is OpenRig's hosted Pi-protocol runner for a `protocol: pi-rpc` preset (its launch record). */
  piRpc?: boolean;
  hookEvent: string;
  subtype: string | null;
  sampledAt: string;
  eventAt: string;
  generation?: string | null;
}): AgentActivity {
  const rawEvent = input.hookEvent;
  const rawSubtype = input.subtype;
  const reason = normalizeReason(rawSubtype ?? rawEvent);
  const runtime = input.runtime;
  const state = hookEventState(rawEvent, rawSubtype, input.seatRuntime, input.communityRunner === true, input.piRpc === true);
  let normalizedReason = reason;
  // Claude's other StopFailure errors keep a typed reason (#3571), on the seat's own runtime as rate_limit does.
  const providerFailure = runtime === input.seatRuntime ? claudeProviderFailureReason(runtime, rawEvent, rawSubtype) : null;
  if (rawEvent === "PermissionRequest") {
    normalizedReason = input.seatRuntime === "codex" ? "permission_request_pending" : "permission_request";
  } else if (rawEvent === "PermissionPromptConfirmed") {
    normalizedReason = "permission_prompt";
  } else if (rawEvent === "PermissionPromptCleared") {
    normalizedReason = "permission_prompt_cleared";
  } else if (rawEvent === "at_limit"
    || (runtime === input.seatRuntime && isClaudeRateLimitHook(runtime, rawEvent, rawSubtype))) {
    normalizedReason = "usage_limit";
  } else if (providerFailure) {
    normalizedReason = providerFailure;
  } else if (rawEvent === "Notification") {
    if (state === "unknown") normalizedReason = rawSubtype ? reason : "notification";
  } else if (rawEvent === "SessionStart") {
    normalizedReason = "session_start_observed";
  } else if (state === "unknown") {
    normalizedReason = "unmapped_runtime_hook";
  }

  return {
    state,
    reason: normalizedReason,
    evidenceSource: "runtime_hook",
    sampledAt: input.sampledAt,
    evidence: rawSubtype ?? rawEvent,
    eventAt: input.eventAt,
    rawEvent,
    rawSubtype,
    runtime,
    fallback: false,
    stale: false,
    generation: input.generation ?? null,
    ...(input.communityRunner ? { communityRunner: true } : {}),
    ...(input.piRpc ? { piRpc: true } : {}),
  };
}

function normalizeReason(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

/** RFC3339 calendar/time validation for new reports; legacy hook timestamp behavior is unchanged. */
function runnerTimestamp(raw: unknown): string | null {
  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(raw)) return null;
  const date = Date.parse(`${raw.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(date) || new Date(date).toISOString().slice(0, 10) !== raw.slice(0, 10)) return null;
  return parseTimestamp(raw);
}

function normalizeRunnerObservations(raw: unknown, grant: ActivityGrant): RunnerObservations | null {
  const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
  const only = (value: Record<string, unknown>, keys: string[]): boolean => Object.keys(value).every(key => keys.includes(key));
  if (!object(raw) || !Object.keys(raw).length || !only(raw, ["session", "model", "context"])) return null;
  const out: RunnerObservations = {};
  if (raw.session !== undefined) {
    if (!object(raw.session) || !only(raw.session, ["nativeRef"])) return null;
    const ref = raw.session.nativeRef;
    if (grant.binding?.runtime === "pi" || grant.binding?.runtime === "omp" || grant.binding?.runner === AGENT_RUNNER_HOSTED_PI_RPC) {
      const valid = validateSessionFileFormat(ref, grant.binding?.runtime, { allowFormatCharacters: true });
      if (!valid.ok) return null;
      out.session = { nativeRef: valid.token };
    } else {
      if (!usableCommunityNativeRef(ref)) return null;
      out.session = { nativeRef: ref };
    }
  }
  if (raw.model !== undefined) {
    if (!object(raw.model) || !only(raw.model, ["id"]) || !usableCommunityNativeRef(raw.model.id)) return null;
    out.model = { id: raw.model.id };
  }
  if (raw.context !== undefined) {
    const keys = ["usedTokens", "windowTokens", "usedPercentage", "inputTokens", "outputTokens"];
    if (!object(raw.context) || !Object.keys(raw.context).length || !only(raw.context, keys)) return null;
    const context: NonNullable<RunnerObservations["context"]> = {};
    for (const key of keys as Array<keyof typeof context>) {
      const value = raw.context[key];
      if (value === undefined) continue;
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0
        || (key === "windowTokens" && value === 0) || (key === "usedPercentage" && value > 100)) return null;
      context[key] = value;
    }
    if (!Object.keys(context).length) return null;
    if (context.usedTokens !== undefined && context.windowTokens !== undefined) {
      const derived = context.usedTokens / context.windowTokens * 100;
      if (derived > 100 || (context.usedPercentage !== undefined && Math.abs(derived - context.usedPercentage) > Number.EPSILON * 100)) return null;
    }
    out.context = context;
  }
  return Object.keys(out).length ? out : null;
}

function parseTimestamp(value: string | null | undefined): string | null {
  if (!value) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function parseActivityPayload(payload: string): { sessionName?: string; activity?: AgentActivity } | null {
  try {
    return JSON.parse(payload) as { sessionName?: string; activity?: AgentActivity };
  } catch {
    return null;
  }
}
