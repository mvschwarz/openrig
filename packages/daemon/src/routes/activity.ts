import { reportNativeContinuation } from "../domain/native-continuation-notice.js";
import { parseTurnResult, recordTurnResult } from "../domain/recent-turn-results.js";
import { reconcilePendingTurnFailureNotices } from "../domain/turn-failure-notice.js";
import { recordPiCompactions } from "../domain/compaction-observations.js";
import type { RunnerReceipt } from "../domain/outbox-handler.js";
import { RunnerChannel, RunnerChannelError } from "../domain/runner-channel.js";
import { runtimeSwitchActivityRole } from "./runtime-switch-custody.js";
import { constantTimeEqual } from "../middleware/auth-bearer-token.js";
import { AGENT_RUNNER_HOSTED_PI_RPC, SessionRegistry, physicalSessionName, recordedActivityHooks, recordedRunner, sessionActivityHooksSelect,
  sessionCommunityHarnessSelect, sessionCommunityRunnerSelect } from "../domain/session-registry.js";
import { existsSync } from "node:fs";
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import type { AgentActivityStore } from "../domain/agent-activity-store.js";
import { hookEventState, isRunnerExit } from "../domain/agent-activity-store.js";
import { RemoteControlObservationStore, parseRemoteControlReport } from "../domain/remote-control-observations.js";
import { WorkingLivenessGate, isWorkingLivenessBeat, workingLivenessSeconds, type WorkingLivenessIgnored } from "../domain/working-liveness.js";
import type { EventBus } from "../domain/event-bus.js";
import type { StreamStore } from "../domain/stream-store.js";
import { verifyStartupProof } from "../domain/startup-proof.js";
import { ActivityGrantStore, grantGeneration, type ActivityGrant, type ActivityGrantScope } from "../domain/activity-grants.js";
import { RunnerPermissions, parseRunnerPermissionRequest, stagedSuccessorGeneration, type RunnerPermissionSeat } from "../domain/runner-permissions.js";
import { RUNNER_PERMISSION_POLICY_ENV } from "../domain/runner-permission-policy.js";
import { daemonStopping } from "../daemon-shutdown.js";
import { RigRepository } from "../domain/rig-repository.js";
import type { QueueRepository } from "../domain/queue-repository.js";
import type { ActivityEvidence, EvidenceRoute } from "../domain/activity-taxonomy.js";
import type { AgentActivity } from "../domain/types.js";
import * as parkedQuery from "../domain/parked-query.js";
import { nodeExecutorConfirmedStopped } from "../domain/node-inventory.js";
import { runtimeRungInventory } from "../domain/activity-taxonomy.js";
import { validateResumeToken, validateSessionFileFormat } from "../domain/resume-token-validation.js";
import { loadCommunityHarnessPreset } from "../domain/community-harness-presets.js";
import { claudeHookFromLaunchedProcess, codexHookFromResumedProcess, hookOutsidePane, listNativeProcesses, type ClaudeLaunchedProcess, type NativeProcessLister } from "../domain/native-process-lineage.js";
import { hookPidOf, launchFenceVerdict, observeHookClaude, type HookClaude } from "../domain/claude-launch-fence.js";
import type { ClaudeLaunchFence } from "../domain/session-registry.js";
import { transportSenderSession } from "./require-sender-identity.js";
import { isClaudeRateLimitHook } from "../domain/provider/claude-interruption.js";
import {
  PiUsageEntriesStore, hasPiUsageChargesTable, hasPiUsageEntriesTable, validPiProviderCharge, validPiUsageFact,
} from "../domain/pi-usage-entries-store.js";

// ── S19 A4 — the ingest half of the adapter seam: hook events reach the ONE oracle ──
// (SeatActivityService) through this translation, so AgentActivityStore is reduced to a
// raw-event consumer/recorder and arbitration happens in exactly one place. The store's
// ALREADY-NORMALIZED state is the input (one event-name parser, no twin).

/** Translate a recorded hook activity into oracle evidence. Returns null for states the
 *  oracle should not consume (unknown = noise, never evidence), except a typed usage limit. needs_input becomes
 *  COUNT+reason on the hooks rung — never an activity value (the taxonomy's binding
 *  exclusion); the turn's working/idle stays whatever other evidence says. */
export function evidenceFromHookActivity(input: {
  seatNodeId: string;
  /** A counted working beat: how long it counts as working, in place of the hook window. */
  workingLivenessSeconds?: number;
  sessionName: string;
  runtime: string | null;
  activity: AgentActivity;
  seq: number;
  route?: EvidenceRoute;
}): ActivityEvidence | null {
  const base = {
    seatNodeId: input.seatNodeId,
    sessionName: input.sessionName,
    rung: "lifecycle-hooks" as const,
    sourceId: `${input.runtime ?? "unknown-runtime"}:hooks`,
    seq: input.seq,
    observedAt: input.activity.eventAt ?? input.activity.sampledAt,
    ...(input.activity.sourceSequence ? { sourceSequence: input.activity.sourceSequence } : {}),
    ...(input.activity.livenessSeconds ? { livenessSeconds: input.activity.livenessSeconds } : {}),
    ...(input.workingLivenessSeconds ? { workingLivenessSeconds: input.workingLivenessSeconds } : {}),
    ...(input.route ? { route: input.route } : {}),
  };
  if (input.activity.reason === "permission_request_pending") {
    return { ...base, permissionRequest: { id: input.activity.turnId ?? "uncorrelated" } };
  }
  if (input.runtime === "claude-code" && input.activity.rawEvent === "Notification"
      && input.activity.reason === "permission_prompt") {
    const hookAgentId = input.activity.hookAgentId;
    return { ...base, permissionRequest: {
      id: hookAgentId ? `claude-permission-prompt:${hookAgentId}` : "claude-permission-prompt",
      ...(hookAgentId !== undefined ? { hookAgentId } : {}),
    }, needsInput: { count: 1, reason: "permission_prompt" } };
  }
  // An exit report clears what the last turn said: the seat is no longer at a prompt or mid-turn.
  if (input.activity.rawEvent === "Stop" && isRunnerExit(input.activity.rawSubtype, input.runtime, input.activity.communityRunner === true)) {
    return { ...base, activity: "unknown", needsInput: { count: 0, reason: null } };
  }
  // A typed usage limit (#2917, #99) is evidence, not noise: it ends the turn, and it never counts as waiting on a person.
  // The oracle holds it until a newer turn starts, so an older working report can't outlast it.
  if (isClaudeRateLimitHook(input.runtime, input.activity.rawEvent, input.activity.rawSubtype)) {
    return { ...base, activity: "unknown", needsInput: { count: 0, reason: null },
      usageLimit: { resetsAt: input.activity.resetsAt ?? null } };
  }
  switch (input.activity.state) {
    case "running":
      return { ...base, activity: "working", needsInput: { count: 0, reason: null },
        ...(input.runtime === "claude-code" && input.activity.rawEvent === "UserPromptSubmit" ? { permissionResolved: true } : {}) };
    case "idle":
      return { ...base, activity: "idle-at-prompt", needsInput: { count: 0, reason: null } };
    case "needs_input":
      return { ...base, needsInput: { count: 1, reason: input.activity.reason || "needs input" } };
    default:
      return null; // unknown = noise, never evidence
  }
}

/** A runner seat's last recorded hook as oracle evidence, for restoring after a daemon restart. Only the store's own
 *  checks pass it: the seat's current session, and an occupant generation resolved as the live one. Past the store's
 *  freshness window it means what its retained raw event means, as for the wake ladder: a runner's boundary holds. */
export function restoredRunnerHookEvidence(
  store: Pick<AgentActivityStore, "getLatestForNode">,
  seat: { seatNodeId: string; sessionName: string },
  runtime: string,
): ActivityEvidence | null {
  const latest = store.getLatestForNode({ nodeId: seat.seatNodeId, sessionName: seat.sessionName, order: "source" });
  if (!latest || latest.evidenceSource !== "runtime_hook" || latest.generationProvenance !== "resolved") return null;
  const state = !latest.stale ? latest.state
    : latest.reason === "stale_runtime_hook"
      ? hookEventState(latest.rawEvent, latest.rawSubtype, runtime, latest.communityRunner === true, latest.piRpc === true) : "unknown";
  // A working beat keeps the lifetime it was admitted with, as when it was posted.
  return evidenceFromHookActivity({ seatNodeId: seat.seatNodeId, sessionName: seat.sessionName, runtime,
    ...(isWorkingLivenessBeat(latest.rawEvent, latest.rawSubtype)
      ? { workingLivenessSeconds: workingLivenessSeconds(latest.livenessSeconds) } : {}),
    activity: { ...latest, state }, seq: 0 });
}

/** The typed usage limit a seat still held when the daemon stopped, as the oracle evidence its live report was, for
 *  restoring after a restart: Claude's is its hook evidence again, and Codex's banner is held on the sampling rung that
 *  read it from the pane. Null when none is in force; the store's own read throws when it can't be read, or when a limit
 *  may be in force but its occupant can't be shown. */
export function restoredUsageLimitEvidence(
  store: Pick<AgentActivityStore, "latestHeldUsageLimit">,
  seat: { seatNodeId: string; sessionName: string },
  runtime: string,
): ActivityEvidence | null {
  const held = store.latestHeldUsageLimit({ nodeId: seat.seatNodeId, sessionName: seat.sessionName, runtime });
  if (!held) return null;
  if (runtime === "codex") {
    return { seatNodeId: seat.seatNodeId, sessionName: seat.sessionName, rung: "window-sampling", sourceId: "codex:limit-banner",
      seq: 0, observedAt: held.eventAt ?? held.sampledAt, usageLimit: { resetsAt: null } };
  }
  return evidenceFromHookActivity({ seatNodeId: seat.seatNodeId, sessionName: seat.sessionName, runtime, activity: held, seq: 0 });
}

/** The relay route a hook post names: "plugin" or "managed". An untagged post (an older relay) stays untagged; any
 *  other value is "unrecognised", so a poster can't add promotion keys of its own. */
export function hookRelayRoute(value: unknown): EvidenceRoute | undefined {
  if (value === undefined || value === null) return undefined;
  return value === "plugin" || value === "managed" ? value : "unrecognised";
}

// Per-source monotonic seq for ingested hook evidence (the relay does not mint one).
const hookEvidenceSeq = new Map<string, number>();
// What each seat's runner has said about its turns, for deciding whether a working beat counts (the runner contract §4).
const workingLiveness = new WorkingLivenessGate();
/** #99: the reset instant the relay read from a Claude usage limit, as a canonical ISO timestamp, or null. The store
 *  keeps it only on the typed StopFailure/rate_limit row; the provider lane decides whether it is still ahead. */
function limitResetsAt(body: Record<string, unknown>): string | null {
  if (typeof body.resetsAt !== "string" || body.resetsAt.length > 40) return null;
  const ms = Date.parse(body.resetsAt);
  // The relay's eight-day horizon, enforced at ingress too: no sender can park a pool for longer than the relay could.
  return Number.isFinite(ms) && ms <= Date.now() + LIMIT_RESET_MAX_MS ? new Date(ms).toISOString() : null;
}
const LIMIT_RESET_MAX_MS = 8 * 24 * 3600 * 1000;

function sourceSequence(body: Record<string, unknown>): number | null {
  return typeof body.sequence === "number" && Number.isSafeInteger(body.sequence) && body.sequence > 0 ? body.sequence : null;
}
/** The seat's current occupant generation, as a runner's permission request checks it; null when none resolves. */
function liveOccupantGeneration(c: Context, store: AgentActivityStore, nodeId: string): string | null {
  const registry = (c.get("sessionRegistry" as never) as SessionRegistry | undefined) ?? new SessionRegistry(store.db);
  try {
    return registry.currentOccupantTenure(nodeId)?.generationUuid ?? null;
  } catch {
    return null;
  }
}
/** #3513: whether `generation` is still the seat's occupant: the current one, or one followed only by no-launch
 *  adoptions (reconcile, bind, self-attach), whose hooks keep their launch generation. The identity gate's own rule
 *  (SessionRegistry.isOccupantContinuedByAdoption); an unreadable ledger is no evidence, so nothing is recorded. */
function continuesCurrentOccupant(c: Context, store: AgentActivityStore, nodeId: string): (generation: string) => boolean {
  const registry = (c.get("sessionRegistry" as never) as SessionRegistry | undefined) ?? new SessionRegistry(store.db);
  return (generation) => {
    try {
      return registry.isOccupantContinuedByAdoption(nodeId, generation);
    } catch {
      return false;
    }
  };
}
function nextHookSeq(key: string): number {
  const next = (hookEvidenceSeq.get(key) ?? 0) + 1;
  hookEvidenceSeq.set(key, next);
  return next;
}

// A Claude identity report can wait on a process read before its write (the launched process, and on a fenced seat the
// hook's nearest Claude), so an older report can finish after a newer one from the same seat. Each report takes the next
// number here when it arrives, before any wait; the newest accepted write per session row is kept, per database's
// registry. A report older than that writes nothing. The relay sends each report once and never again.
let claudeIdentityReports = 0;
const acceptedClaudeIdentity = new WeakMap<SessionRegistry, Map<string, number>>();

export const activityRoutes = new Hono();

function channelService(c: Context): RunnerChannel {
  const channel = c.get("runnerChannel" as never) as RunnerChannel | undefined;
  if (!channel) throw new RunnerChannelError("runner_channel_unavailable", "Runner channel unavailable.", 503);
  return channel;
}
function channelToken(c: Context): string | undefined {
  const auth = c.req.header("Authorization");
  return auth?.startsWith("Bearer ") ? auth.slice(7) : c.req.header("x-openrig-activity-token");
}
function channelFailure(c: Context, error: unknown): Response {
  return error instanceof RunnerChannelError ? c.json({ error: error.message, code: error.code,
    ...(error.retryable || error.code === "runner_grant_unverified" ? { retryable: true } : {}) }, error.status)
    : c.json({ error: "Runner channel unavailable.", code: "runner_channel_unavailable" }, 503);
}
activityRoutes.post("/runner-channel", async c => {
  try {
    const channel = channelService(c), token = channelToken(c);
    channel.authenticate(token);
    const body = await c.req.json().catch(() => null);
    if (body && typeof body === "object" && (body as Record<string, unknown>).type === "cancel-prepare") {
      const ctx = permissionContext(c, false);
      if ("refused" in ctx) return ctx.refused;
      return c.json(channel.prepareCancellation(token, body as Record<string, unknown>, (grant, target) => ctx.permissions.withdrawTurn(
        { nodeId: grant.nodeId, sessionName: ctx.store.resolveSession({ nodeId: grant.nodeId })?.sessionName ?? "", generation: grant.generation }, target)));
    }
    const result = channel.post(token, body);
    const receipt = result.receipt as RunnerReceipt | undefined;
    const continuation = receipt?.kind === "cancel" && (body as Record<string, unknown>)?.type === "result"
      ? await reportNativeContinuation(channel.outbox, c.get("queueRepo" as never) as QueueRepository | undefined, receipt) : undefined;
    return c.json({ ...result, ...(continuation ? { continuation } : {}) });
  } catch (error) { return channelFailure(c, error); }
});
/** How often an idle runner-channel stream carries a comment, well inside the runner's 300-second body timeout. */
export const RUNNER_STREAM_KEEPALIVE_MS = 30_000;

activityRoutes.get("/runner-channel", c => {
  try {
    const channel = channelService(c), token = channelToken(c);
    channel.authenticate(token);
    const raw = c.req.header("Last-Event-ID");
    if (raw !== undefined && !/^(0|[1-9][0-9]*)$/.test(raw)) throw new RunnerChannelError("invalid_runner_cursor", "Invalid run-local cursor.", 400);
    const cursor = raw === undefined ? 0 : Number(raw);
    channel.frames(token, cursor); // Validate before sending HTTP headers; offered custody is retained if writing fails.
    return streamSSE(c, async stream => {
      const disconnect = channel.connect(token);
      const written = new Set<number>();
      let finish!: () => void, closed = false, draining = false, again = false;
      const ended = new Promise<void>(resolve => { finish = resolve; });
      const close = () => { if (!closed) { closed = true; finish(); } };
      const drain = async () => {
        if (draining) { again = true; return; }
        draining = true;
        try {
          do {
            again = false;
            for (const frame of channel.frames(token, cursor)) {
              if (written.has(frame.sequence)) continue;
              const data = JSON.stringify(frame);
              channel.authenticate(token); // Recheck immediately before each run-local write.
              await stream.write(`: runner-frame-chars=${data.length}\n`);
              channel.authenticate(token); // The comment write yielded; recheck before exposing the receipt.
              await stream.writeSSE({ id: String(frame.sequence), event: "request", data });
              written.add(frame.sequence);
            }
          } while (again && !closed);
        } catch { close(); }
        finally { draining = false; }
      };
      // Subscribe before the retained read. Notifications are hints; the outbox is authority.
      const unsubscribe = channel.subscribe(() => { void drain(); });
      const timer = setInterval(() => { void drain(); }, 250);
      // An idle stream sends no bytes, so the runner's fetch would end it at its 300-second body timeout, and streams that
      // opened together would all reconnect together. A comment keeps it open. It's written only between drains, so it
      // never lands between a frame's size line and the frame.
      // A write to a stream the client just dropped can reject before onAbort runs; the keepalive is best effort.
      const keepalive = setInterval(() => { if (!draining && !closed) void stream.write(": keepalive\n\n").catch(() => {}); }, RUNNER_STREAM_KEEPALIVE_MS);
      stream.onAbort(close);
      try { await drain(); await ended; }
      finally { clearInterval(timer); clearInterval(keepalive); unsubscribe(); disconnect(); await stream.close(); }
    });
  } catch (error) { return channelFailure(c, error); }
});

/** A seat activity grant's post, bound to the grant. A post that names another seat, or claims a generation the grant
 *  wasn't issued for, is refused; so is a grant whose occupant was replaced (stale) or hasn't registered yet (pending).
 *  A refusal records nothing, so a missing event stays unknown. Otherwise the seat and generation come from the grant. */
export function bindToGrant(c: Context, store: AgentActivityStore, grant: ActivityGrant, body: Record<string, unknown>, permissionRoute = false, pendingRetry?: { retryAfterMs: number; onPending?: () => void }):
  { body: Record<string, unknown> } | { refused: Response } {
  const refuse = (status: 401 | 403 | 409 | 503, code: string, error: string) => ({ refused: c.json({ ok: false, code, error }, status) });
  // Read the grant again: it may have been revoked or reissued while the body arrived. Nothing is awaited from here to the
  // write, so this is the grant's state when the post takes effect.
  const revoked = new ActivityGrantStore(store.db).get(grant.grantId)?.revokedAt !== null;
  if (revoked && !permissionRoute) {
    return refuse(401, "activity_grant_revoked", "This activity grant was revoked; nothing was recorded.");
  }
  if (grant.runId && body.runId !== undefined && body.runId !== grant.runId) {
    return refuse(409, "activity_grant_stale", "This post names another run; nothing was recorded.");
  }
  const claimedRuntime = stringOrNull(body.runtime);
  if (grant.binding && ((claimedRuntime && claimedRuntime !== grant.binding.runtime)
    || (body.eventFamily === "session_identity" && !claimedRuntime))) {
    return refuse(403, "activity_grant_runtime_mismatch", "This runner grant speaks only for its bound runtime; nothing was recorded.");
  }
  const claimedNode = stringOrNull(body.nodeId);
  const claimedSession = stringOrNull(body.sessionName);
  if ((claimedNode && claimedNode !== grant.nodeId)
    || (claimedSession && store.resolveSession({ sessionName: claimedSession })?.nodeId !== grant.nodeId)) {
    return refuse(403, "activity_grant_wrong_seat", "This activity grant speaks only for its own seat; nothing was recorded.");
  }
  const claimedGeneration = stringOrNull(body.generation);
  if (claimedGeneration && claimedGeneration !== grant.generation) {
    return refuse(409, "activity_grant_stale", "This post claims a launch generation its grant wasn't issued for; nothing was recorded.");
  }
  const standing = grantStandingRefusal(c, store, grant, "nothing was recorded.", revoked, pendingRetry);
  if (standing) return { refused: standing };
  const sessionName = claimedSession ?? store.resolveSession({ nodeId: grant.nodeId })?.sessionName ?? null;
  return { body: { ...body, nodeId: grant.nodeId, generation: grant.generation, ...(sessionName ? { sessionName } : {}) } };
}

/** A grant speaks only while its launch generation occupies the seat: refused when its occupant was replaced (stale) or
 *  hasn't registered yet (pending). A `revoked` grant whose occupant wasn't replaced reads revoked: it was reissued for
 *  the same launch. `outcome` says what the refusal left undone. */
function grantStandingRefusal(c: Context, store: AgentActivityStore, grant: ActivityGrant, outcome: string, revoked = false, pendingRetry?: { retryAfterMs: number; onPending?: () => void }): Response | null {
  if (grant.runId) {
    let standing: ReturnType<ActivityGrantStore["standing"]> = "unverified";
    try { standing = new ActivityGrantStore(store.db).standing(grant.grantId); } catch { /* Unreadable authority is not a revoked run. */ }
    if (standing === "current") return null;
    if (standing === "unverified") {
      return c.json({ ok: false, code: "activity_grant_unverified", retryable: true,
        error: `This runner grant couldn't be verified now; retry verification; ${outcome}` }, 409);
    }
    return c.json({ ok: false, code: `activity_grant_${standing}`, error: `This runner grant is ${standing}; ${outcome}` }, standing === "revoked" ? 401 : 409);
  }
  const registry = (c.get("sessionRegistry" as never) as SessionRegistry | undefined) ?? new SessionRegistry(store.db);
  let standing: ReturnType<typeof grantGeneration>;
  try {
    standing = grantGeneration(grant, {
      current: (nodeId) => registry.currentOccupantTenure(nodeId)?.generationUuid ?? null,
      registered: (nodeId, generation) => registry.isOccupantGenerationRegistered(nodeId, generation),
    });
  } catch {
    return c.json({ ok: false, code: "generation_resolver_error", error: "Occupant generation is unavailable." }, 503);
  }
  // A registered occupant while the current generation is unknown: not known to be replaced, so not stale.
  if (standing === "unknown") {
    return c.json({ ok: false, code: "generation_resolver_error", error: `Occupant generation is unavailable; ${outcome}` }, 503);
  }
  if (standing === "stale") {
    return c.json({ ok: false, code: "activity_grant_stale", error: `This activity grant's launch generation no longer occupies the seat; ${outcome}` }, 409);
  }
  // Revoked, while its own generation still occupies the seat or hasn't registered yet: reissued after a lost response.
  if (revoked) return c.json({ ok: false, code: "activity_grant_revoked", error: `This activity grant was revoked; ${outcome}` }, 401);
  if (standing === "pending") {
    pendingRetry?.onPending?.();
    return c.json({ ok: false, code: "activity_grant_pending", ...(pendingRetry ? { retryAfterMs: pendingRetry.retryAfterMs } : {}), error: `This activity grant's launch hasn't registered its occupant yet; ${outcome}` }, 409);
  }
  return null;
}

/** Tries the bearer token first, falling through to the header token only when the bearer token names
 *  no grant at all (matching the prior `??` precedence): a scope-refused bearer token is not retried
 *  against the header. */
function authenticateBearerOrHeader(grants: ActivityGrantStore, bearerToken: string | null, headerToken: string | null,
  accept: readonly ActivityGrantScope[]): ReturnType<ActivityGrantStore["authenticate"]> {
  return grants.authenticate(bearerToken, accept) ?? grants.authenticate(headerToken, accept);
}

/** The shared front of the Pi usage routes: configuration, the local hook token, a JSON object body, and the
 *  managed Pi seat it names. Returns the response to send on any failure. */
async function piUsageRequest(c: Context, what: string, needs: (db: SessionRegistry["db"]) => boolean):
  Promise<{ error: Response } | { body: Record<string, unknown>; db: SessionRegistry["db"]; seat: { sessionName: string; nodeId: string }; piSessionId: string }> {
  const store = c.get("agentActivityStore" as never) as AgentActivityStore | undefined;
  const expectedToken = c.get("activityHookToken" as never) as string | undefined;
  const sessionRegistry = c.get("sessionRegistry" as never) as SessionRegistry | undefined;
  if (!store || !expectedToken || !sessionRegistry || !needs(sessionRegistry.db)) {
    return { error: c.json({ ok: false, code: "pi_usage_unconfigured", error: `${what} aren't accepted by this daemon.` }, 503) };
  }
  const authHeader = c.req.header("authorization");
  const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice("Bearer ".length).trim() : null;
  const headerToken = c.req.header("x-openrig-activity-token") ?? null;
  const grantStore = new ActivityGrantStore(sessionRegistry.db);
  const result = authenticateBearerOrHeader(grantStore, bearerToken, headerToken, ["runner"]);
  if (result && "scopeRefused" in result) {
    return { error: c.json({ ok: false, code: "grant_scope_insufficient", error: `${what} require a runner credential.` }, 403) };
  }
  const grant = result && "grant" in result ? result.grant : null;
  if (!constantTimeEqual(bearerToken ?? "", expectedToken) && !constantTimeEqual(headerToken ?? "", expectedToken) && !grant?.runId) {
    return { error: c.json({ ok: false, code: "activity_hook_unauthorized", error: `${what} require the configured local hook token.` }, 401) };
  }
  let body: Record<string, unknown>;
  try {
    body = await c.req.json() as Record<string, unknown>;
  } catch {
    return { error: c.json({ ok: false, code: "invalid_json", error: "Request body must be JSON." }, 400) };
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { error: c.json({ ok: false, code: "invalid_pi_usage", error: `${what} require a JSON object` }, 400) };
  }
  if (grant?.runId) {
    const bound = bindToGrant(c, store, grant, body);
    if ("refused" in bound) return { error: bound.refused };
    if (grant.binding?.runtime !== "pi") return { error: c.json({ ok: false, code: "activity_grant_wrong_seat", error: "Pi usage requires a Pi run." }, 403) };
    body = bound.body;
  }
  const sessionName = stringOrNull(body.sessionName);
  const piSessionId = stringOrNull(body.piSessionId);
  if (!sessionName || !piSessionId) {
    return { error: c.json({ ok: false, code: "invalid_pi_usage", error: `${what} require sessionName and piSessionId` }, 400) };
  }
  const resolved = store.resolveSession({ sessionName, nodeId: stringOrNull(body.nodeId), runtime: "pi" });
  if (!resolved || resolved.runtime !== "pi") {
    return { error: c.json({ ok: false, code: "session_not_found", error: `No managed Pi seat named ${sessionName}` }, 404) };
  }
  return { body, db: sessionRegistry.db, seat: resolved, piSessionId };
}

// OPR.0.7.0.2 (cost reporting, Pi atom): a Pi runner started with --usage-facts (usage.pi_cost_facts on) posts the
// usage facts of entries Pi has persisted. Same local hook token as /hooks. Each (Pi session, entry) is stored
// once; facts for a seat that isn't a managed Pi seat are refused, never stored under another name. The reply
// also names the posted entries that already have an OpenRouter charge, so a restarted runner doesn't look
// them up again.
activityRoutes.post("/pi-usage", async (c) => {
  const req = await piUsageRequest(c, "Pi usage facts", hasPiUsageEntriesTable);
  if ("error" in req) return req.error;
  if (!Array.isArray(req.body.facts)) {
    return c.json({ ok: false, code: "invalid_pi_usage", error: "pi-usage requires sessionName, piSessionId and facts[]" }, 400);
  }
  const facts = (req.body.facts as unknown[]).map(validPiUsageFact);
  const valid = facts.filter((fact): fact is NonNullable<typeof fact> => fact !== null);
  const store = new PiUsageEntriesStore(req.db);
  const result = store.record({
    seatSession: req.seat.sessionName, nodeId: req.seat.nodeId, generation: stringOrNull(req.body.generation), piSessionId: req.piSessionId, facts: valid,
  }, new Date().toISOString());
  // #4219: the readings around each own compaction entry just posted (its usage row is the record; a runner that says the
  // entry didn't finish is left uncounted). An inherited entry belongs to the parent session.
  recordPiCompactions(req.db, { nodeId: req.seat.nodeId, piSessionId: req.piSessionId,
    compactions: valid.filter((fact) => fact.kind === "compaction" && fact.origin === "own")
      .map((fact) => ({ entryId: fact.entryId, entryTimestamp: fact.entryTimestamp, tokensBefore: fact.tokensBefore ?? null, completed: fact.completed ?? null })) }, new Date().toISOString());
  // Usage-only failures have no live turn report to carry their notice; the same reconciliation
  // the live-report path and the queue sweep run records them here from the merged projection.
  const queue = c.get("queueRepo" as never) as QueueRepository | undefined;
  if (queue) {
    try {
      await reconcilePendingTurnFailureNotices(queue, req.seat);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      console.warn(`[turn-results] could not record failure notice for ${req.seat.nodeId}`);
    }
  }
  return c.json({ ok: true, ...result, rejected: facts.length - valid.length,
    // Only for a runner that looks up charges; otherwise the reply is unchanged.
    ...(req.body.wantCharged === true ? { charged: store.chargedEntryIds(req.piSessionId, valid.map((fact) => fact.entryId)) } : {}) });
});

// OPR.0.7.0.2 (cost reporting, K4): with usage.pi_openrouter_charge on, the runner posts OpenRouter's charge (or
// why it is unavailable) for entries it already posted here. Same token and seat checks. A charge for an entry
// not stored for this seat, or for a different generation than the entry recorded, is refused.
activityRoutes.post("/pi-usage-charges", async (c) => {
  const req = await piUsageRequest(c, "Pi provider charges", hasPiUsageChargesTable);
  if ("error" in req) return req.error;
  if (!Array.isArray(req.body.charges)) {
    return c.json({ ok: false, code: "invalid_pi_usage", error: "pi-usage-charges requires sessionName, piSessionId and charges[]" }, 400);
  }
  const charges = (req.body.charges as unknown[]).map(validPiProviderCharge);
  const valid = charges.filter((charge): charge is NonNullable<typeof charge> => charge !== null);
  const result = new PiUsageEntriesStore(req.db).recordCharges(
    { seatSession: req.seat.sessionName, piSessionId: req.piSessionId, charges: valid }, new Date().toISOString());
  return c.json({ ok: true, ...result, rejected: charges.length - valid.length });
});

/** Who is posting, before anything the request claims is read. The install-wide token speaks for every seat (`grant`
 *  null); a seat activity grant speaks only for its own seat and launch generation, which bindToGrant checks once the
 *  body has arrived. Without `expectedToken` (the guest router), only a grant is accepted. */
export function activityPrincipal(c: Context, store: AgentActivityStore, expectedToken: string | undefined,
  opts: { permissionRoute?: boolean; acceptContextReport?: boolean } = {}): { grant: ActivityGrant | null } | { refused: Response } {
  const authHeader = c.req.header("authorization");
  const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice("Bearer ".length).trim() : null;
  const headerToken = c.req.header("x-openrig-activity-token") ?? null;
  if (expectedToken && (constantTimeEqual(bearerToken ?? "", expectedToken) || constantTimeEqual(headerToken ?? "", expectedToken))) return { grant: null };
  const grants = new ActivityGrantStore(store.db);
  const accept: ActivityGrantScope[] = opts.acceptContextReport ? ["runner", "context_report"] : ["runner"];
  const result = authenticateBearerOrHeader(grants, bearerToken, headerToken, accept);
  if (!result) {
    return { refused: c.json({
      ok: false,
      code: "activity_hook_unauthorized",
      error: "Agent activity hook ingestion requires the configured local hook token.",
    }, 401) };
  }
  if ("scopeRefused" in result) {
    // The permission routes ask a revoked grant's generation first (grantStandingRefusal): a new launch's
    // grant revokes the last one, so a replaced occupant's grant must read stale, not revoked. A scope
    // refusal must not move ahead of that ordering on a non-permission route.
    if (result.scopeRefused.revokedAt && !opts.permissionRoute) {
      return { refused: c.json({ ok: false, code: "activity_grant_revoked", error: "This activity grant was revoked; nothing was recorded." }, 401) };
    }
    return { refused: c.json({ ok: false, code: "grant_scope_insufficient", error: "This credential can only file context observations." }, 403) };
  }
  const grant = result.grant;
  if (grant.revokedAt && !opts.permissionRoute) {
    return { refused: c.json({ ok: false, code: "activity_grant_revoked", error: "This activity grant was revoked; nothing was recorded." }, 401) };
  }
  return { grant };
}

/** The hook ingress. The main routes accept the install-wide token or a seat activity grant; the guest router accepts a
 *  grant only (`installTokenAccepted` false), so a guest-only listener never takes the token that speaks for every seat. */
async function postHook(c: Context, installTokenAccepted: boolean): Promise<Response> {
  const store = c.get("agentActivityStore" as never) as AgentActivityStore | undefined;
  const expectedToken = installTokenAccepted ? c.get("activityHookToken" as never) as string | undefined : undefined;

  if (!store || (installTokenAccepted && !expectedToken)) {
    return c.json({
      ok: false,
      code: "activity_hook_unconfigured",
      error: "Agent activity hook ingestion is not configured for this daemon.",
    }, 503);
  }

  const principal = activityPrincipal(c, store, expectedToken, { acceptContextReport: true });
  if ("refused" in principal) return principal.refused;
  const grant = principal.grant;

  let body: Record<string, unknown>;
  try {
    body = await c.req.json() as Record<string, unknown>;
  } catch {
    return c.json({ ok: false, code: "invalid_json", error: "Request body must be JSON." }, 400);
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ ok: false, code: "invalid_json", error: "Request body must be a JSON object." }, 400);
  }

  if (Object.hasOwn(body, "runId") && !grant?.runId) {
    return c.json({ ok: false, code: "run_grant_required", error: "Actual-run reports require their run-bound credential." }, 403);
  }
  if (typeof body.sessionName === "string") body = { ...body, sessionName: physicalSessionName(store.db, body.sessionName) };
  if (grant) {
    const bound = bindToGrant(c, store, grant, body);
    if ("refused" in bound) return bound.refused;
    body = bound.body;
  }

  if (grant?.scope === "context_report") {
    const allowed = new Set(["runId", "sequence", "occurredAt", "observations", "runtime", "nodeId", "generation", "sessionName"]);
    const observations = body.observations;
    if (Object.keys(body).some(key => !allowed.has(key))
      || !observations || typeof observations !== "object" || Array.isArray(observations)
      || Object.keys(observations).some(key => key !== "context")) {
      return c.json({ ok: false, code: "grant_scope_insufficient",
        error: "This credential can only file a context observation." }, 403);
    }
  }

  if (Object.hasOwn(body, "observations")) {
    if (!grant?.runId) return c.json({ ok: false, code: "run_grant_required", error: "Observation reports require their run-bound credential." }, 403);
    const result = store.recordRunnerObservation(grant, body);
    if (!result.ok) return c.json(result, result.code === "runner_observation_conflict" ? 409
      : result.code === "runner_observation_unavailable" || result.code === "runner_observation_unverified" ? 409 : 400);
    return c.json(result);
  }

  const permissionDiagnostic = ["permissionStopDescriptor", "permissionRuleSuggestions", "permission_suggestions"]
    .some(key => Object.hasOwn(body, key));
  if (permissionDiagnostic && (body.runtime !== "claude-code" || body.hookEvent !== "PermissionRequest"
    || body.eventFamily !== undefined)) return c.json({ ok: true });

  // Slice 16: a runtime switch's staged successor (before commit) and retired predecessor (after) don't speak for the
  // seat. The staged successor's native identity is kept on the switch record, which the commit applies; a helper of
  // another runtime the successor starts before then shares its generation, and its id isn't kept (#2702).
  const switchRole = runtimeSwitchActivityRole(store.db, stringOrNull(body.sessionName), stringOrNull(body.generation));
  if (switchRole) {
    if (switchRole.role === "staged_successor" && body.eventFamily === "session_identity" && typeof body.sessionId === "string"
      && !reportedByAnotherRuntime(body)) {
      const runtime = stringOrNull(body.runtime);
      let token = body.sessionId;
      let type = runtime;
      if (switchRole.targetRuntime === "omp" || switchRole.targetRuntime === "omp-tui" || runtime === "omp" || runtime === "omp-tui") {
        if (runtime !== switchRole.targetRuntime) return c.json({ ok: true, ignored: switchRole.role, tokenPersisted: false });
        const validation = validateResumeToken(runtime, stringOrNull(body.sessionFile));
        const adapters = c.get("runtimeAdapters" as never) as Record<string, {
          readSessionFile?(session: string, stagedGeneration?: string): { ok: boolean; sessionFile?: string };
        }> | undefined;
        const own = runtime === "omp-tui" ? adapters?.[runtime]?.readSessionFile?.(switchRole.stagingSession, body.generation as string)
          : adapters?.[runtime!]?.readSessionFile?.(body.sessionName as string, body.generation as string);
        if (!validation.ok || !own?.ok || own.sessionFile !== validation.token || !existsSync(validation.token)) {
          return c.json({ ok: true, ignored: switchRole.role, tokenPersisted: false });
        }
        type = validation.resumeType;
        token = validation.token;
      }
      store.db.prepare(`UPDATE seat_runtime_switches SET successor_resume_type = ?, successor_resume_token = ?,
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND committed_at IS NULL`)
        .run(type, token, switchRole.id);
    }
    return c.json({ ok: true, ignored: switchRole.role, switchId: switchRole.id, tokenPersisted: false });
  }

  if (body.eventFamily === "session_identity") {
    const sessionId = typeof body.sessionId === "string" ? body.sessionId : null;
    const sessionName = stringOrNull(body.sessionName);
    const runtime = stringOrNull(body.runtime);
    if (!sessionId || !sessionName) {
      return c.json({ ok: false, code: "missing_session_identity", error: "session_identity requires sessionId and sessionName" }, 400);
    }

    const sessionRegistry = c.get("sessionRegistry" as never) as SessionRegistry | undefined;
    const eventBus = c.get("eventBus" as never) as EventBus | undefined;
    if (!sessionRegistry || !eventBus) {
      return c.json({ ok: false, code: "identity_hook_unconfigured", error: "Session registry not available" }, 503);
    }

    const nodeId = stringOrNull(body.nodeId);
    const resolved = store.resolveSession({ sessionName, nodeId, runtime });
    if (!resolved) {
      return c.json({ ok: false, code: "session_not_found", error: `No session found for ${sessionName}` }, 404);
    }
    // OMP session identity (hook or seat) is strict: the exact seat name, the
    // seat's own runtime, the current occupant generation, and a materialized
    // session file that matches the seat's runner sidecar. Every refusal
    // reports tokenPersisted: false so the OMP runner keeps re-announcing.
    // Pi, Claude, Codex and terminal seats keep the paths below unchanged.
    if (runtime === "omp" || runtime === "omp-tui" || resolved.runtime === "omp" || resolved.runtime === "omp-tui") {
      if (sessionName !== resolved.sessionName) {
        return c.json({ ok: false, code: "session_not_found", tokenPersisted: false, error: "Session identity does not match the managed seat." }, 404);
      }
      if (runtime !== resolved.runtime) {
        return c.json({ ok: false, code: "runtime_mismatch", tokenPersisted: false, error: "Session identity runtime does not match the managed seat." }, 409);
      }
      // Same occupant-generation gate as Pi below, before any file eligibility.
      const generation = stringOrNull(body.generation);
      let reason: string | null = null;
      let adoptedGeneration: string | undefined;
      try {
        const current = sessionRegistry.currentOccupantTenure(resolved.nodeId);
        if (current && current.generationUuid !== generation) adoptedGeneration = current.generationUuid;
        if (!generation) reason = "generation_unverifiable";
        else if (!current || !sessionRegistry.isOccupantGenerationRegistered(resolved.nodeId, generation)) {
          reason = "generation_unresolvable";
        } else if (adoptedGeneration && (runtime !== "omp-tui" || !sessionRegistry.isOccupantContinuedByAdoption(resolved.nodeId, generation))) reason = "generation_mismatch";
      } catch {
        return c.json({
          ok: false, code: "generation_resolver_error", tokenPersisted: false,
          error: "OMP session identity ignored: occupant generation is unavailable.",
        }, 503);
      }
      if (reason) {
        return c.json({
          ok: false, code: reason, tokenPersisted: false,
          error: "OMP session identity ignored: emitter is not the registered current occupant.",
        }, 409);
      }
      const validation = validateResumeToken(runtime!, stringOrNull(body.sessionFile));
      // OMP reports a path before its first turn is written. Persist only
      // materialized history; the runner can re-announce identity later.
      const adapters = c.get("runtimeAdapters" as never) as Record<string, unknown> | undefined;
      type FileRead = { ok: true; sessionFile: string } | { ok: false; reason: string };
      const omp = adapters?.[runtime!] as { readSessionFile?: (session: string, generation?: string) => FileRead;
        readLiveSessionFile?: (session: string, generation?: string, targetPane?: string) => Promise<FileRead> } | undefined;
      const persist = (ownFile: FileRead | undefined): boolean =>
        validation.ok && ownFile?.ok === true && ownFile.sessionFile === validation.token && existsSync(validation.token)
        && (sessionRegistry.updateResumeToken(resolved.sessionId, validation.resumeType, validation.token, "hook")
          || sessionRegistry.resumeTokenMatches(resolved.sessionId, validation.resumeType, validation.token));
      let tokenPersisted: boolean | null;
      if (adoptedGeneration) {
        const binding = sessionRegistry.getBindingForNode(resolved.nodeId);
        if (binding?.attachmentType === "external_cli" || binding?.tmuxSession !== sessionName || !binding.tmuxPane) {
          return c.json({ ok: false, code: "binding_mismatch", tokenPersisted: false }, 409);
        }
        const ownFile = await omp?.readLiveSessionFile?.(resolved.sessionName, generation!, binding.tmuxPane);
        // Another no-launch adoption can retain this writer while replacing the row that owns its token.
        // Let the writer retry against that destination with fresh pane evidence.
        tokenPersisted = store.db.transaction(() => {
          const current = store.resolveSession({ sessionName, nodeId, runtime });
          const currentBinding = sessionRegistry.getBindingForNode(resolved.nodeId);
          if (current?.sessionId !== resolved.sessionId || current.runtime !== runtime || current.sessionName !== sessionName
            || sessionRegistry.currentOccupantTenure(resolved.nodeId)?.generationUuid !== adoptedGeneration
            || currentBinding?.id !== binding.id || currentBinding.attachmentType !== binding.attachmentType
            || currentBinding.tmuxSession !== binding.tmuxSession || currentBinding.tmuxPane !== binding.tmuxPane) return null;
          return persist(ownFile);
        }).immediate();
        if (tokenPersisted === null) {
          return c.json({ ok: false, code: "identity_destination_changed", tokenPersisted: false }, 409);
        }
      } else {
        tokenPersisted = persist(omp?.readSessionFile?.(resolved.sessionName, runtime === "omp-tui" ? generation! : undefined));
      }
      eventBus.emit({
        type: "agent.session_identity",
        rigId: resolved.rigId,
        nodeId: resolved.nodeId,
        sessionName: resolved.sessionName,
        runtime: runtime!,
        sessionId,
        provenance: runtime === "omp-tui" ? "hook" : "rpc",
      });
      return c.json({ ok: true, sessionId, provenance: runtime === "omp-tui" ? "hook" : "rpc", tokenPersisted });
    }

/** The seat speaks Pi's RPC protocol through OpenRig's hosted runner: its launch recorded the protocol (agent_runner 2),
 *  or, only while no launch record exists (an identity post can arrive first), its installed preset declares
 *  `protocol: pi-rpc`. Any other recorded value never qualifies: a plain launch (0) or a preset's own runner (`runner: true`,
 *  1) keeps its own identity path, so a later preset edit can't move a launched seat onto this one. */
function isPiRpcHarness(db: import("better-sqlite3").Database, sessionId: string, runtime: string): boolean {
  if (runtime === "pi" || runtime === "omp" || runtime === "claude-code" || runtime === "codex" || runtime === "terminal") {
    return false;
  }
  if (sessionCommunityRunnerSelect(db) !== "NULL") {
    const row = db.prepare(`SELECT ${sessionCommunityRunnerSelect(db, "s")} AS runner FROM sessions s WHERE s.id = ?`).get(sessionId) as { runner?: number | null } | undefined;
    if (row?.runner !== null && row?.runner !== undefined) return row.runner === AGENT_RUNNER_HOSTED_PI_RPC;
  }
  const found = loadCommunityHarnessPreset(runtime);
  return found.ok && found.preset.protocol === "pi-rpc";
}

    // OPR.0.4.6.PI1 FR-5 — Pi session identity arrives from the pi-runner's
    // RPC get_state (provenance "rpc" on the bus, never scrape). The resume
    // TOKEN for Pi is the session FILE (body.sessionFile), not the session id;
    // it is format-validated before the persist and never echoed on failure.
    // Pi-RPC community harnesses share this protocol, but persist community:<name>.
    const isPi = runtime === "pi" && resolved.runtime === "pi";
    const isCommunityPi = !isPi && (resolved.runtime !== null && resolved.runtime !== "omp" && isPiRpcHarness(store.db, resolved.sessionId, resolved.runtime));
    // A current generation isn't a runtime binding: a process started inside the seat (a Pi helper, say) carries the
    // seat's generation. Only the seat's own runtime reports its identity; any other keeps the saved token and publishes
    // nothing for the seat, as OMP's runtime check does above.
    if (isCommunityPi && runtime !== resolved.runtime) {
      return c.json({ ok: true, ignored: "runtime_mismatch", tokenPersisted: false });
    }
    if (isPi || isCommunityPi) {
      // A delayed get_state from a retired runner must not replace the successor's
      // resume token or publish a current identity. Keep resolution, this check
      // and both effects synchronous so renewal cannot interleave at an await.
      const generation = stringOrNull(body.generation);
      let reason: string | null = null;
      try {
        const current = sessionRegistry.currentOccupantTenure(resolved.nodeId);
        if (!generation) reason = "generation_unverifiable";
        else if (!current || !sessionRegistry.isOccupantGenerationRegistered(resolved.nodeId, generation)) {
          reason = "generation_unresolvable";
        } else if (current.generationUuid !== generation && !(grant?.runId && grant.generation === generation)) reason = "generation_mismatch";
      } catch {
        return c.json({
          ok: false, code: "generation_resolver_error", tokenPersisted: false,
          error: `${isPi ? "Pi" : resolved.runtime} session identity ignored: occupant generation is unavailable.`,
        }, 503);
      }
      if (reason) {
        return c.json({
          ok: false, code: reason, tokenPersisted: false,
          error: `${isPi ? "Pi" : resolved.runtime} session identity ignored: emitter is not the registered current occupant.`,
        }, 409);
      }
      const sessionFile = stringOrNull(body.sessionFile);
      const validation = isPi ? validateResumeToken("pi", sessionFile) : validateSessionFileFormat(sessionFile, resolved.runtime ?? "community");
      const resumeType = isPi ? "pi_session_file" : `community:${resolved.runtime}`;
      // Pi reports its session file's path before it writes the file at the first user message. As for OMP above,
      // persist only materialized history and answer with the stored state, so the runner re-announces until it's kept.
      // A pi-rpc community harness keeps its format-checked write: its write timing isn't checked.
      let tokenPersisted: boolean = validation.ok;
      if (validation.ok && isPi) {
        tokenPersisted = existsSync(validation.token)
          && (sessionRegistry.updateResumeToken(resolved.sessionId, resumeType, validation.token, "hook")
            || sessionRegistry.resumeTokenMatches(resolved.sessionId, resumeType, validation.token));
      } else if (validation.ok) {
        sessionRegistry.updateResumeToken(resolved.sessionId, resumeType, validation.token, "hook");
      }
      eventBus.emit({
        type: "agent.session_identity",
        rigId: resolved.rigId,
        nodeId: resolved.nodeId,
        sessionName: resolved.sessionName,
        runtime: resolved.runtime ?? "pi",
        sessionId,
        provenance: "rpc",
      });
      return c.json({ ok: true, sessionId, provenance: "rpc", tokenPersisted });
    }

    // The resume-type label derives from the RUNTIME, never a fixed default: this line used to stamp
    // "codex_id" for every non-pi runtime, so claude-code seats carried a codex-typed label over a
    // correct token value — and a restore path selecting its resume MECHANISM by label would pick the
    // wrong one while looking healthy. The relay only posts session_identity with a runtime present;
    // an unmapped runtime skips the persist (tokenPersisted: false) rather than guessing a label.
    // tokenPersisted reports the stored state, not format validity: a higher-provenance token
    // (operator) refuses the hook write, which only counts as persisted when it already matches.
    const validation = validateResumeToken(runtime, sessionId);
    // This report's place among the seat's Claude identity reports, taken before anything below waits.
    const report = runtime === "claude-code" ? ++claudeIdentityReports : 0;
    // A Claude hook also says how the session began. That only counts as evidence about this
    // seat's launch when the post carries the node's current occupant generation (#1077).
    const generation = stringOrNull(body.generation);
    let currentGeneration = false;
    try {
      currentGeneration = !!generation && sessionRegistry.currentOccupantTenure(resolved.nodeId)?.generationUuid === generation;
    } catch { /* an unreadable ledger is no evidence */ }
    const source = stringOrNull(body.source);
    const resumeLaunch = stringOrNull(body.resumeLaunch);
    // Only for a hook that could name the armed launch: was it the launch's first SessionStart (the
    // relay records that locally, so a first hook lost in delivery still counts), and was it sent
    // by the process OpenRig launched?
    let launchedProcess: ClaudeLaunchedProcess | null = null;
    const armed = runtime === "claude-code" && currentGeneration && source === "resume" && resumeLaunch
      && body.resumeLaunchFirst === true ? sessionRegistry.armedResumeLaunch(resolved.sessionId) : null;
    const hookPid = hookPidOf(body);
    const tmux = c.get("tmuxAdapter" as never) as { getPanePid(target: string): Promise<number | null> } | undefined;
    // One read of the process table per report, shared by every check below that needs it.
    const lister = (c.get("listProcesses" as never) as NativeProcessLister | undefined) ?? listNativeProcesses;
    let processTable: ReturnType<NativeProcessLister> | null = null;
    const listProcesses: NativeProcessLister = () => (processTable ??= lister());
    // After that first hook: a hook that moves the conversation (`/clear`, an in-process `/resume`) may come from the
    // process the launch recorded, whose argv still names the launch's token. Read only when the conversation changes.
    const later = !armed && runtime === "claude-code" && currentGeneration && validation.ok
      && !sessionRegistry.armedResumeLaunch(resolved.sessionId)
      && !sessionRegistry.resumeTokenMatches(resolved.sessionId, validation.resumeType, validation.token)
      ? sessionRegistry.launchedConversation(resolved.sessionId) : null;
    const launchToken = armed && armed === resumeLaunch?.trim() ? armed : later;
    if (launchToken && hookPid && tmux) {
      const binding = sessionRegistry.getBindingForNode(resolved.nodeId);
      const target = binding?.tmuxPane ?? binding?.tmuxSession;
      if (target) {
        launchedProcess = await claudeHookFromLaunchedProcess({ target, tmux, launchToken, hookPid, listProcesses });
      }
    }
    // A Claude report that would move an established resume target is read against the seat's terminal: one whose own
    // process runs outside the seat's pane (another Claude that carries the seat's settings, such as one started elsewhere
    // from an environment that inherited them) doesn't move it. Only a positive read decides: an unreadable process table,
    // a seat with no pane, or native Windows (whose console processes don't follow the pane) keep today's write.
    let outsideSeat = false;
    if (runtime === "claude-code" && hookPid && tmux && validation.ok
      && !(tmux as { isNativeWindows?: boolean }).isNativeWindows
      && sessionRegistry.hasResumeTarget(resolved.sessionId)
      && !sessionRegistry.resumeTokenMatches(resolved.sessionId, validation.resumeType, validation.token)) {
      try {
        const binding = sessionRegistry.getBindingForNode(resolved.nodeId);
        const target = binding?.tmuxPane ?? binding?.tmuxSession;
        const panePid = target ? await tmux.getPanePid(target) : null;
        if (panePid) {
          outsideSeat = hookOutsidePane(await listProcesses(), hookPid, panePid) === true;
        }
      } catch { /* unreadable: today's write */ }
    }
    // #3484: a Codex hook of the current occupant that reports a different conversation than the stored one is read against
    // the process table, which the daemon reads itself. A rotation is recorded only when its own process is the one the
    // resume launch proved on the stored conversation (the anchor, recorded by the launch path); the registry checks
    // at the write that nothing moved meanwhile. Only the first move away from that conversation counts: reports of
    // two later `/clear` can arrive in either order and nothing here tells which is newer. A hook never mints or
    // replaces that anchor. Anything else (no anchor, a fresh launch, a Codex started inside the seat, another process)
    // records nothing and the send guard keeps today's refusal.
    let codexFrom: { token: string; process: ClaudeLaunchedProcess; storedToken: string } | null = null;
    if (runtime === "codex" && currentGeneration && validation.ok && hookPid && tmux
      && !(body.transcriptPathPresent === true && body.transcriptPath === null) && !reportedByAnotherRuntime(body)) {
      try {
        const stored = sessionRegistry.codexResumeState(resolved.sessionId);
        if (stored.token && stored.token !== validation.token) {
          const binding = sessionRegistry.getBindingForNode(resolved.nodeId);
          const target = binding?.tmuxPane ?? binding?.tmuxSession;
          const observed = target ? await codexHookFromResumedProcess({ target, tmux, storedToken: stored.token,
            hookPid, listProcesses: c.get("listProcesses" as never) as NativeProcessLister | undefined }) : null;
          if (observed) codexFrom = { ...observed, storedToken: stored.token };
        }
      } catch { /* an unreadable record or process table is no evidence */ }
    }
    // Everything from here to the identity write is synchronous: nothing is awaited between its checks and the write.
    const finish = (): Response => {
      // A grant's post is decided again after that wait, as it was after the body arrived.
      if (grant) {
        const still = bindToGrant(c, store, grant, body);
        if ("refused" in still) return still.refused;
      }
      // #1524 (a) for Codex, #2768 for Claude, synchronous with the write below (no await between them): a known earlier
      // occupant's hook (its generation is registered for this node and isn't the current one) neither writes nor
      // publishes. An absent or unregistered generation, a node with no tenure, or an unreadable ledger keep today's write;
      // an UNKNOWN current generation (a failed mint) still refuses a generation the ledger shows was replaced.
      // A no-launch adoption (reconcile, bind, self-attach) registers the live process again without replacing it, so
      // an occupant followed only by adoptions is still current; a launch after it is what makes it earlier.
      if (runtime === "codex" || runtime === "claude-code") {
        let generationMismatch = false;
        try {
          // An UNKNOWN current generation (null: a failed mint) is no proof either way, so it neither skips this check
          // nor decides it. What proves a report earlier is the ledger: its generation is registered and a launch was
          // registered after it. A node with no tenure has nothing registered, so it keeps today's write.
          const current = sessionRegistry.currentOccupantTenure(resolved.nodeId);
          generationMismatch = !!generation && (current === null || current.generationUuid !== generation)
            && sessionRegistry.isOccupantGenerationRegistered(resolved.nodeId, generation)
            && !sessionRegistry.isOccupantContinuedByAdoption(resolved.nodeId, generation);
        } catch { /* an unreadable ledger is no evidence of a mismatch */ }
        if (generationMismatch) {
          return c.json({
            ok: false, code: "generation_mismatch", tokenPersisted: false,
            error: `${runtime === "codex" ? "Codex" : "Claude"} session identity ignored: emitter is an earlier occupant of this seat.`,
          }, 409);
        }
      }
      // Codex sends an explicit transcript_path null for a thread it never persists (an internal thread), and also when it
      // can't read a persisted conversation's rollout. Either way the saved pointer is kept, so an internal thread can't
      // replace it. An absent key, an empty string or a malformed value keep today's write.
      if (runtime === "codex") {
        if (body.transcriptPathPresent === true && body.transcriptPath === null) {
          return c.json({
            ok: true, sessionId, provenance: "hook", tokenPersisted: false, code: "transcript_absent",
            detail: "Codex reported no transcript for this thread, so the saved conversation pointer was kept.",
          });
        }
      }
      // #2702: a report from another runtime started inside the seat (reportedByAnotherRuntime) names a conversation the
      // seat can't resume. It neither moves the seat's resume target nor is published as its identity.
      if (reportedByAnotherRuntime(body)) {
        return c.json({
          ok: true, sessionId, provenance: "hook", tokenPersisted: false, code: "transcript_not_this_session",
          detail: "This report's transcript belongs to another runtime started inside the seat, so the seat keeps its resume target.",
        });
      }
      // #2341: a reserved occupant generation is registered only when its launch or handover commits. Until then, and
      // after a failed handover, its Claude hooks don't move the seat's resume target, which stays the registered
      // occupant's conversation. An absent generation, a node with no tenure or an unreadable ledger keep today's write.
      // An UNKNOWN current generation (a failed mint) is not "no tenure": the seat has registered occupants, so an
      // unregistered generation still doesn't move the resume target, as when the previous generation read as current.
      if (runtime === "claude-code" && generation && !currentGeneration) {
        let uncommitted = false;
        try {
          uncommitted = (!!sessionRegistry.currentOccupantTenure(resolved.nodeId)
              || sessionRegistry.isOccupantGenerationUnknown(resolved.nodeId))
            && !sessionRegistry.isOccupantGenerationRegistered(resolved.nodeId, generation);
        } catch { /* an unreadable ledger is no evidence */ }
        if (uncommitted) {
          return c.json({
            ok: true, sessionId, provenance: "hook", tokenPersisted: false, code: "generation_uncommitted",
            detail: "This Claude's occupant generation isn't registered for the seat yet (a handover that hasn't committed), so the seat keeps its resume target.",
          });
        }
      }
      // A newer report from this seat was written while this one waited: this older one writes neither its conversation nor
      // a rotation, and doesn't count as persisted because the stored token happens to match. One that finishes first is
      // written, and a newer one still writes after it.
      const accepted = report ? acceptedClaudeIdentity.get(sessionRegistry) ?? new Map<string, number>() : null;
      if (accepted && report < (accepted.get(resolved.sessionId) ?? 0)) {
        return c.json({
          ok: true, sessionId, provenance: "hook", tokenPersisted: false, code: "identity_superseded",
          detail: "A newer report of this seat's Claude conversation was recorded while this one waited, so this older one was not.",
        });
      }
      // A report from outside the seat's terminal doesn't move its resume target: hook_outside_seat.
      if (outsideSeat) {
        return c.json({
          ok: true, sessionId, provenance: "hook", tokenPersisted: false, code: "hook_outside_seat",
          detail: "This report came from a Claude running outside the seat's terminal, so the seat keeps its resume target.",
        });
      }
      const persistHook = (type: string, token: string): boolean => {
        if (runtime === "codex") {
          // The process was read while the generation was current; an adoption during that read ends that (the token is still written).
          let strict = false;
          try { strict = !!generation && sessionRegistry.currentOccupantTenure(resolved.nodeId)?.generationUuid === generation; } catch { /* no evidence */ }
          return sessionRegistry.recordCodexHookSessionIdentity(resolved.sessionId, type, token, strict ? codexFrom : null);
        }
        if (runtime !== "claude-code") return sessionRegistry.updateResumeToken(resolved.sessionId, type, token, "hook");
        const written = sessionRegistry.recordHookSessionIdentity(resolved.sessionId, type, token,
          { source, currentGeneration, resumeLaunch, launchedProcess });
        if (written && accepted) {
          accepted.set(resolved.sessionId, report);
          acceptedClaudeIdentity.set(sessionRegistry, accepted);
        }
        return written;
      };
      const tokenPersisted = validation.ok
        && (persistHook(validation.resumeType, validation.token)
          || sessionRegistry.resumeTokenMatches(resolved.sessionId, validation.resumeType, validation.token));
      // SessionStart posts activity first. The accepted identity can be the first record of this conversation.
      if (tokenPersisted) observeRemoteControl(c, store, body);
      eventBus.emit({
        type: "agent.session_identity",
        rigId: resolved.rigId,
        nodeId: resolved.nodeId,
        sessionName: resolved.sessionName,
        runtime: runtime ?? "codex",
        sessionId,
        provenance: "hook",
      });

      return c.json({ ok: true, sessionId, provenance: "hook", tokenPersisted });
    };
    // #3766: a Claude seat restarted in place keeps its occupant generation, so on a fenced seat every identity report
    // must come from the seat's canonical process (the one its latest launch published): the hook's nearest Claude is
    // read here, then, under the seat's lease (behind a restart that is still publishing its process), the fence is read
    // again and compared synchronously with the write. A stale or unproved report isn't persisted, and it can't count as
    // persisted by matching the stored token. Unfenced seats, and other runtimes, keep the path above unchanged.
    let fence: ClaudeLaunchFence | null = null;
    try { fence = runtime === "claude-code" ? sessionRegistry.launchFence(resolved.nodeId) : null; } catch { /* unreadable: the path above */ }
    if (!fence) return finish();
    let seen: HookClaude = { nearest: undefined };
    if (hookPid) {
      const binding = sessionRegistry.getBindingForNode(resolved.nodeId);
      seen = await observeHookClaude({ hookPid, fence, paneTarget: binding?.tmuxPane ?? binding?.tmuxSession, tmux,
        listProcesses: c.get("listProcesses" as never) as NativeProcessLister | undefined });
    }
    const fenced = (): Response => {
      // A Claude started in the pane without OpenRig, once the canonical process is gone, is this launch's process.
      if (seen.relaunch) { try { sessionRegistry.adoptRelaunchedClaude(resolved.nodeId, seen.relaunch); } catch { /* checked below */ } }
      let current: ClaudeLaunchFence | null;
      try { current = sessionRegistry.launchFence(resolved.nodeId); } catch { current = fence; }
      const verdict = launchFenceVerdict(current, hookPid, seen.nearest);
      if (!verdict.ok) {
        return c.json({ ok: false, code: `identity_${verdict.code}`, tokenPersisted: false,
          error: `Claude session identity not recorded: ${verdict.message}` }, 409);
      }
      return finish();
    };
    const lease = (c.get("tmuxAdapter" as never) as { deliveryGuard?: { exclusive<T>(nodeId: string, fn: () => T): Promise<T> } } | undefined)?.deliveryGuard;
    return lease ? lease.exclusive(resolved.nodeId, fenced) : fenced();
  }

  // OPR.0.4.3.06 — startup proof ingestion. Mirrors session_identity: reuses
  // the Bearer auth + relay transport above. Identity-bound + anti-replay +
  // contract-verified; only a verified proof projects `oriented` (never
  // `ready`). A bare ACK / wrong / replayed / identity-mismatched proof is an
  // append-only rejection.
  if (body.eventFamily === "startup_proof") {
    const eventBus = c.get("eventBus" as never) as EventBus | undefined;
    if (!eventBus) {
      return c.json({ ok: false, code: "startup_proof_unconfigured", error: "Event bus not available" }, 503);
    }
    const result = verifyStartupProof({ store, eventBus }, {
      sessionName: stringOrNull(body.sessionName),
      nodeId: stringOrNull(body.nodeId),
      runtime: stringOrNull(body.runtime),
      challengeId: stringOrNull(body.challengeId),
      answer: typeof body.answer === "string" ? body.answer : null,
    });
    if (!result.ok) {
      // Identity failures (unknown identity, or a nodeId/sessionName that
      // resolve to different seats) → 404; verification failures → 422.
      const status = result.code === "identity_unbound" || result.code === "identity_mismatch" ? 404 : 422;
      return c.json({ ok: false, code: result.code, error: result.error }, status);
    }
    return c.json({ ok: true, oriented: "verified", nodeId: result.nodeId, challengeId: result.challengeId });
  }

  // #2702: a turn, stop or notification from another runtime started inside the seat is that harness's, not the seat's.
  if (reportedByAnotherRuntime(body)) return c.json({ ok: true, ignored: "transcript_not_this_session" });
  if (body.eventFamily === "turn_result") {
    const runtime = stringOrNull(body.runtime);
    const sessionName = stringOrNull(body.sessionName);
    const nodeId = stringOrNull(body.nodeId);
    const seat = store.resolveSession({ sessionName, nodeId });
    const source = runtime === "omp-tui" ? "omp-extension" : runtime === "omp" ? "omp-rpc"
      : runtime === "pi" || (runtime && seat && recordedRunner(
        (store.db.prepare(`SELECT ${sessionCommunityRunnerSelect(store.db)} AS runner FROM sessions s WHERE s.id = ?`)
          .get(seat.sessionId) as { runner: number | null } | undefined)?.runner)) ? "pi-rpc" : null;
    const report = source ? parseTurnResult(body, source) : null;
    if (!report || !seat || seat.runtime !== runtime || !sessionName || seat.sessionName !== sessionName
      || (nodeId && nodeId !== seat.nodeId) || !continuesCurrentOccupant(c, store, seat.nodeId)(report.generation)) {
      return c.json({ ok: false, code: "turn_result_unattributed" }, 409);
    }
    recordTurnResult(store.db, { ...report, nodeId: seat.nodeId });
    const queue = c.get("queueRepo" as never) as QueueRepository | undefined;
    if (queue) {
      try {
        await reconcilePendingTurnFailureNotices(queue, seat);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        console.warn(`[turn-results] could not record failure notice for ${seat.nodeId}`);
      }
    }
    return c.json({ ok: true });
  }
  // #3513: take reports before the permission and PostToolBatch branches return. The fixed PermissionRequest
  // diagnostic carries no conversation or Remote Control fields.
  observeRemoteControl(c, store, body);

  // All tools in this actor's batch have resolved. An individual PostToolUse can belong to a parallel tool,
  // and a subagent's batch says nothing about the main session's permission. Only the current occupant can
  // settle a matching, older episode. Do not record an unrelated batch as an unknown hook that hides attention.
  const permissionObservation = permissionDiagnostic;
  const claudePermission = body.runtime === "claude-code" && body.hookEvent === "Notification" && body.subtype === "permission_prompt";
  // An MCP elicitation and its result are observation and settlement inputs only: a hook can answer one with nothing
  // displayed, so neither changes activity or attention, and no form field or response is kept.
  const claudeElicitation = body.runtime === "claude-code"
    && (body.hookEvent === "Elicitation" || body.hookEvent === "ElicitationResult");
  if (body.hookEvent === "PostToolBatch" || claudePermission || permissionObservation || claudeElicitation) {
    const oracle = c.get("seatActivityService" as never) as import("../domain/seat-activity-service.js").SeatActivityService | undefined;
    const registry = c.get("sessionRegistry" as never) as SessionRegistry | undefined;
    const sessionName = stringOrNull(body.sessionName);
    const seat = store.resolveSession({ sessionName, nodeId: stringOrNull(body.nodeId) });
    const hookAgentId = body.hookAgentId;
    const generation = stringOrNull(body.generation);
    const occurredAt = stringOrNull(body.occurredAt);
    let current: ReturnType<SessionRegistry["currentOccupantTenure"]> | undefined;
    try {
      current = seat ? registry?.currentOccupantTenure(seat.nodeId) : null;
    } catch {
      return c.json({ ok: false, code: "generation_resolver_error", error: "Occupant generation is unavailable." }, 503);
    }
    const session = seat && store.db.prepare("SELECT status FROM sessions WHERE id = ?")
      .get(seat.sessionId) as { status: string } | undefined;
    const attributable = body.runtime === "claude-code" && seat?.runtime === "claude-code"
      && (!sessionName || sessionName === seat.sessionName) && session?.status === "running"
      && generation !== null && current?.generationUuid === generation
      && (hookAgentId === null || (typeof hookAgentId === "string" && hookAgentId.trim().length > 0))
      && occurredAt !== null && Number.isFinite(Date.parse(occurredAt));
    if (body.hookEvent === "PostToolBatch" && attributable && (body.nodeId == null || body.nodeId === seat!.nodeId)) {
      settleNativePermissionCalls(c, store, seat!, generation!, typeof hookAgentId === "string" ? hookAgentId : null, body.toolCallFingerprints);
    }
    if ((permissionObservation || body.hookEvent === "PostToolBatch") && attributable
      && (body.nodeId == null || body.nodeId === seat!.nodeId)) {
      try {
        store.observePermissionStop({ nodeId: seat!.nodeId, sessionName: seat!.sessionName, generation: generation!,
          actor: hookAgentId, at: occurredAt, command: body.permissionStopDescriptor,
          ...(Object.hasOwn(body, "permissionRuleSuggestions") ? { ruleSuggestions: body.permissionRuleSuggestions } : {}),
          completed: body.hookEvent === "PostToolBatch" });
      } catch { /* Optional observation never suppresses the existing completion behavior. */ }
    }
    if ((claudeElicitation || body.hookEvent === "PostToolBatch") && attributable
      && (body.nodeId == null || body.nodeId === seat!.nodeId)) {
      store.observeElicitation({ nodeId: seat!.nodeId, sessionName: seat!.sessionName, generation: generation!,
        actor: hookAgentId, at: occurredAt, completed: body.hookEvent !== "Elicitation" });
    }
    // This event adds a diagnostic only. It must not create/clear attention, change activity,
    // write raw provider fields to events, or produce a permission decision.
    if (permissionObservation || claudeElicitation) return c.json({ ok: true });
    if (body.hookEvent === "PostToolBatch") {
      if (attributable && oracle && !oracle.hasRungInventory(seat!.nodeId, seat!.sessionName)) {
        // The completion may be this occupant's first hook to reach the daemon.
        oracle.declareRungInventory({ seatNodeId: seat!.nodeId, sessionName: seat!.sessionName }, runtimeRungInventory("claude-code"));
      }
      const settled = attributable && oracle
        ? oracle.completeClaudeToolBatch(seat!.sessionName, hookAgentId as string | null, occurredAt!) : false;
      return c.json({ ok: true, permissionResolved: settled });
    }
    // Do not publish an already-completed request as fresh attention to the store's event consumers.
    if (attributable && oracle?.hasLaterClaudeToolBatch(seat!.sessionName, hookAgentId as string | null, occurredAt!)) {
      return c.json({ ok: true, permissionResolved: true });
    }
  }

  const recorded = recordHookActivity(c, store, body);
  if ("ignored" in recorded) return c.json({ ok: true, ignored: recorded.ignored });
  return "refused" in recorded ? recorded.refused : c.json({ ok: true, activity: recorded.activity });
}

/** #3513: keep what the seat's own Claude hooks say about its Remote Control session, for the node read. Only the
 *  current occupant's hook in the seat's own conversation counts (the store checks the conversation); a delayed event
 *  from an earlier occupant is not recorded. This optional observation never changes how the event itself is recorded. */
function observeRemoteControl(c: Context, store: AgentActivityStore, body: Record<string, unknown>): void {
  if (body.runtime !== "claude-code") return;
  const report = parseRemoteControlReport(body);
  if (!report) return;
  const generation = stringOrNull(body.generation);
  const conversationId = stringOrNull(body.sessionId);
  const occurredAt = stringOrNull(body.occurredAt);
  if (!generation || !conversationId || !occurredAt || !Number.isFinite(Date.parse(occurredAt))) return;
  try {
    const sessionName = stringOrNull(body.sessionName);
    const seat = store.resolveSession({ sessionName, nodeId: stringOrNull(body.nodeId) });
    if (!seat || seat.runtime !== "claude-code" || (sessionName && sessionName !== seat.sessionName)
      || (body.nodeId != null && body.nodeId !== seat.nodeId)) return;
    new RemoteControlObservationStore(store.db).record({ nodeId: seat.nodeId, generation, conversationId, report,
      observedAt: new Date(occurredAt).toISOString(), isCurrentOccupant: continuesCurrentOccupant(c, store, seat.nodeId) });
  } catch { /* An optional observation never affects the event's own recording. */ }
}

/** Record one hook event for its seat and feed it to the activity oracle: the tail of the hook ingress, also used when a
 *  runner's permission request is submitted (its permission prompt). */
function recordHookActivity(c: Context, store: AgentActivityStore, body: Record<string, unknown>):
  { activity: AgentActivity } | { refused: Response } | { ignored: WorkingLivenessIgnored } {
  const oracle = c.get("seatActivityService" as never) as
    | import("../domain/seat-activity-service.js").SeatActivityService
    | undefined;
  // A working beat counts only for the live occupant's open turn, in order and outside attention. One that doesn't is
  // ignored before anything is recorded, so it can't change what the seat or its send gate reads.
  const beat = isWorkingLivenessBeat(body.hookEvent, body.subtype);
  if (beat) {
    const sessionName = stringOrNull(body.sessionName);
    const nodeId = stringOrNull(body.nodeId) ?? (sessionName ? store.resolveSession({ sessionName })?.nodeId ?? null : null);
    const admitted = nodeId
      ? workingLiveness.admit(nodeId, { generation: stringOrNull(body.generation), liveGeneration: liveOccupantGeneration(c, store, nodeId),
        turnId: stringOrNull(body.turnId), sequence: sourceSequence(body), eventAt: stringOrNull(body.occurredAt),
        attention: (oracle?.getSeatState(nodeId)?.needsInput.count ?? 0) > 0 })
      : { ok: false as const, reason: "no_turn" as const };
    if (!admitted.ok) return { ignored: admitted.reason };
  }
  const result = store.recordHookEvent({
    runtime: stringOrNull(body.runtime),
    sessionName: stringOrNull(body.sessionName),
    nodeId: stringOrNull(body.nodeId),
    hookEvent: typeof body.hookEvent === "string" ? body.hookEvent : "",
    subtype: stringOrNull(body.subtype),
    occurredAt: stringOrNull(body.occurredAt),
    // W2a-1 — source-bound emitting generation, carried by managed launch/fresh-handover producers.
    // Legacy, excluded, or no-tenure emitting paths may omit it ⇒ stamped null ⇒ unresolved at read
    // (sound per-path absence; never false-fresh).
    generation: stringOrNull(body.generation),
    turnId: stringOrNull(body.turnId),
    ...(body.hookAgentId === null || (typeof body.hookAgentId === "string" && body.hookAgentId.trim().length > 0)
      ? { hookAgentId: body.hookAgentId } : {}),
    sourceSequence: sourceSequence(body),
    // A counted beat is recorded with the lifetime it was admitted with, so a restore reads it back the same.
    livenessSeconds: beat ? workingLivenessSeconds(body.livenessSeconds)
      : typeof body.livenessSeconds === "number" && Number.isSafeInteger(body.livenessSeconds)
        && body.livenessSeconds > 0 && body.livenessSeconds <= 3600 ? body.livenessSeconds : null,
    resetsAt: limitResetsAt(body),
    sessionId: stringOrNull(body.sessionId),
    permissionMode: stringOrNull(body.permissionMode),
  });

  if (!result.ok) {
    const status = result.code === "missing_session_identity" ? 400 : 404;
    return { refused: c.json({ ok: false, code: result.code, error: result.error }, status) };
  }
  recordPromptObservation(c, body, (result.event as { sessionName?: string } | undefined)?.sessionName ?? stringOrNull(body.sessionName));

  // S19 A4 — feed the ONE oracle through the adapter seam: the recorded (store-
  // normalized) event becomes ladder evidence on the lifecycle-hooks rung. The store
  // remains the raw-event recorder (startup-proof, delivery verification); arbitration
  // happens only in SeatActivityService.
  const emitted = result.event as { nodeId?: string; sessionName?: string; runtime?: string } | undefined;
  // Recording a historical hook is valid, but its raw activity cannot staff the
  // current oracle. The store may resolve nodeId to a newer session even when
  // the emitter supplied an old sessionName, so check both identities before
  // declaring an inventory (which would reactivate a retired seat).
  const currentSession = oracle && emitted?.nodeId
    ? store.db.prepare(`SELECT s.session_name, s.status, ${sessionCommunityHarnessSelect(store.db)} AS community_harness,
        ${sessionCommunityRunnerSelect(store.db)} AS community_runner, ${sessionActivityHooksSelect(store.db)} AS community_hooks
        FROM sessions s WHERE s.node_id = ? ORDER BY s.id DESC LIMIT 1`)
      .get(emitted.nodeId) as { session_name: string; status: string; community_harness: string | null; community_runner: number | null;
        community_hooks: string | null } | undefined
    : undefined;
  const suppliedSessionName = stringOrNull(body.sessionName);
  if (oracle && emitted?.nodeId && emitted.sessionName
      && currentSession?.status === "running" && currentSession.session_name === emitted.sessionName
      && (!suppliedSessionName || suppliedSessionName === emitted.sessionName)) {
    // A same-name relaunch can have a different registered occupant generation.
    // Honor the store's positive mismatch verdict, while preserving legacy hooks
    // with unresolved provenance and the archival response below.
    if (result.activity.generation != null
        && store.getLatestForNode({ nodeId: emitted.nodeId, sessionName: emitted.sessionName })?.reason === "generation_mismatch") {
      return { activity: result.activity };
    }
    const runtime = emitted.runtime ?? stringOrNull(body.runtime);
    // Auto-declare on first hook evidence (and after a swap cleared the inventory):
    // the runtime's inventory sets each rung's INITIAL trust (claude standing, codex
    // hooks-at-trial per AM-2) — a successor's rungs always start unpromoted.
    if (!oracle.hasRungInventory(emitted.nodeId, emitted.sessionName)) {
      oracle.declareRungInventory(
        { seatNodeId: emitted.nodeId, sessionName: emitted.sessionName },
        // The same recorded launch facts the reconcile pass reads, so a community seat's first hook gets its own inventory.
        runtimeRungInventory(runtime, currentSession?.community_harness ?? null, recordedRunner(currentSession?.community_runner),
          recordedActivityHooks(currentSession?.community_hooks)),
      );
    }
    if (beat) {
      workingLiveness.count(emitted.nodeId, { sequence: result.activity.sourceSequence ?? null,
        eventAt: result.activity.eventAt ?? result.activity.sampledAt ?? null });
    } else {
      workingLiveness.observe(emitted.nodeId, {
        generation: result.activity.generation ?? null,
        hookEvent: result.activity.rawEvent ?? (typeof body.hookEvent === "string" ? body.hookEvent : ""),
        subtype: result.activity.rawSubtype ?? stringOrNull(body.subtype),
        turnId: result.activity.turnId ?? null,
        sequence: result.activity.sourceSequence ?? null,
        eventAt: result.activity.eventAt ?? result.activity.sampledAt ?? null,
        exit: result.activity.rawEvent === "Stop" && isRunnerExit(result.activity.rawSubtype, runtime, result.activity.communityRunner === true),
      });
    }
    const evidence = evidenceFromHookActivity({
      seatNodeId: emitted.nodeId,
      sessionName: emitted.sessionName,
      runtime,
      ...(beat ? { workingLivenessSeconds: workingLivenessSeconds(body.livenessSeconds) } : {}),
      activity: result.activity,
      seq: nextHookSeq(`${emitted.nodeId}:${runtime ?? "unknown-runtime"}:hooks`),
      route: hookRelayRoute(body.relayRoute),
    });
    if (evidence) oracle.reportEvidence(evidence);
  }

  return { activity: result.activity };
}

activityRoutes.post("/hooks", (c) => postHook(c, true));

/** The guest-facing activity ingress: the hook post alone, for a seat activity grant alone. A guest-only listener mounts
 *  this, never activityRoutes, whose other routes (events, parked, Pi usage) don't check a grant, and never the daemon's
 *  main listener, whose other routes trust any caller. */
export const guestActivityRoutes = new Hono();
guestActivityRoutes.post("/hooks", (c) => postHook(c, false));

// A runner's permission requests (the harness runner contract §7, the answered path), on both routers: the main routes
// take the install-wide token or a grant; the guest router takes a grant only.
for (const [router, installTokenAccepted] of [[activityRoutes, true], [guestActivityRoutes, false]] as const) {
  router.post("/permission-requests", (c) => submitPermission(c, installTokenAccepted));
  router.get("/permission-requests/:askId", (c) => readPermission(c, installTokenAccepted));
  router.post("/permission-requests/:askId/withdraw", (c) => withdrawPermission(c, installTokenAccepted));
  router.post("/permission-requests/:askId/taken", (c) => takePermissionAnswer(c, installTokenAccepted));
}

// The receiving agent's decision on a request its person answered (`rig seat decide-permission`): on this host's main
// routes only. The record names the deciding seat (X-OpenRig-Session), which is attribution, not authentication.
activityRoutes.post("/permission-requests/:askId/decide", async (c) => {
  const store = c.get("agentActivityStore" as never) as AgentActivityStore | undefined;
  const queueRepo = c.get("queueRepo" as never) as QueueRepository | undefined;
  const eventBus = c.get("eventBus" as never) as EventBus | undefined;
  if (!store || !queueRepo || !eventBus) {
    return c.json({ ok: false, code: "permission_requests_unconfigured", error: "This daemon doesn't take runner permission requests." }, 503);
  }
  let body: Record<string, unknown>;
  try { body = await c.req.json() as Record<string, unknown>; } catch {
    return c.json({ ok: false, code: "invalid_json", error: "Request body must be JSON." }, 400);
  }
  const optionId = typeof body.optionId === "string" ? body.optionId.trim() : "";
  if (!optionId) return c.json({ ok: false, code: "invalid_option", error: "Name the option to decide: optionId." }, 400);
  const registry = (c.get("sessionRegistry" as never) as SessionRegistry | undefined) ?? new SessionRegistry(store.db);
  const rigRepo = (c.get("rigRepo" as never) as RigRepository | undefined) ?? new RigRepository(store.db);
  const permissions = new RunnerPermissions({ db: store.db, queueRepo, eventBus, humanRegistry: () => queueRepo.humanRegistry(),
    ownerOf: (nodeId) => rigRepo.getNodePermissionsTo(nodeId),
    currentGeneration: (nodeId) => registry.currentOccupantTenure(nodeId)?.generationUuid ?? null,
    stream: c.get("streamStore" as never) as StreamStore | undefined });
  const decider = transportSenderSession(c) ?? "someone outside a seat";
  const result = permissions.decide(c.req.param("askId") ?? "", optionId, decider, typeof body.reason === "string" ? body.reason.trim() : "",
    { relay: body.relay === true, ...(typeof body.personSaid === "string" ? { personSaid: body.personSaid } : {}) });
  if (!result.ok) return c.json({ ok: false, code: result.code, error: result.message }, result.code === "not_found" ? 404 : result.code === "not_recorded" ? 409 : 400);
  return c.json(result);
});

type PermissionContext = { store: AgentActivityStore; grant: ActivityGrant | null; registry: SessionRegistry; permissions: RunnerPermissions };

function permissionContext(c: Context, installTokenAccepted: boolean): PermissionContext | { refused: Response } {
  const store = c.get("agentActivityStore" as never) as AgentActivityStore | undefined;
  const queueRepo = c.get("queueRepo" as never) as QueueRepository | undefined;
  const eventBus = c.get("eventBus" as never) as EventBus | undefined;
  const expectedToken = installTokenAccepted ? c.get("activityHookToken" as never) as string | undefined : undefined;
  if (!store || !queueRepo || !eventBus || (installTokenAccepted && !expectedToken)) {
    return { refused: c.json({ ok: false, code: "permission_requests_unconfigured", error: "This daemon doesn't take runner permission requests." }, 503) };
  }
  const principal = activityPrincipal(c, store, expectedToken, { permissionRoute: true });
  if ("refused" in principal) return principal;
  const registry = (c.get("sessionRegistry" as never) as SessionRegistry | undefined) ?? new SessionRegistry(store.db);
  const rigRepo = (c.get("rigRepo" as never) as RigRepository | undefined) ?? new RigRepository(store.db);
  const permissions = new RunnerPermissions({ db: store.db, queueRepo, eventBus, humanRegistry: () => queueRepo.humanRegistry(),
    ownerOf: (nodeId) => rigRepo.getNodePermissionsTo(nodeId),
    currentGeneration: (nodeId) => registry.currentOccupantTenure(nodeId)?.generationUuid ?? null,
    stream: c.get("streamStore" as never) as StreamStore | undefined,
    policyOf: (nodeId) => rigRepo.getEffectiveSeatEnv(nodeId)[RUNNER_PERMISSION_POLICY_ENV],
    stopping: (c.get("daemonStopping" as never) as Promise<void> | undefined) ?? daemonStopping,
    studioUrl: c.get("studioUrl" as never) as (() => string | undefined) | undefined });
  return { store, grant: principal.grant, registry, permissions };
}

const PERMISSION_REFUSAL_STATUS: Record<string, 400 | 409 | 422> = {
  denied_by_seat: 409, duplicate_request: 409, options_unsupported: 422, invalid_permission_request: 400,
};

/** Submit one live agent request. The seat and generation are the grant's, or, for the install-wide token, the named
 *  seat's current occupant only (`stale_generation` otherwise). A new ask records the seat's permission prompt. */
async function submitPermission(c: Context, installTokenAccepted: boolean): Promise<Response> {
  const ctx = permissionContext(c, installTokenAccepted);
  if ("refused" in ctx) return ctx.refused;
  let body: Record<string, unknown>;
  try {
    body = await c.req.json() as Record<string, unknown>;
  } catch {
    return c.json({ ok: false, code: "invalid_json", error: "Request body must be JSON." }, 400);
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ ok: false, code: "invalid_json", error: "Request body must be a JSON object." }, 400);
  }
  if (typeof body.sessionName === "string") body = { ...body, sessionName: physicalSessionName(ctx.store.db, body.sessionName) };
  let seat: RunnerPermissionSeat;
  if (ctx.grant) {
    const bound = bindToGrant(c, ctx.store, ctx.grant, body, true);
    if ("refused" in bound) return bound.refused;
    body = bound.body;
    seat = { nodeId: ctx.grant.nodeId, sessionName: String(body.sessionName ?? ""), generation: ctx.grant.generation };
  } else {
    const resolved = ctx.store.resolveSession({ sessionName: stringOrNull(body.sessionName), nodeId: stringOrNull(body.nodeId) });
    if (!resolved) return c.json({ ok: false, code: "session_not_found", error: "No seat matches this request's sessionName or nodeId." }, 404);
    let current: string | null;
    const generation = stringOrNull(body.generation);
    try {
      current = ctx.registry.currentOccupantTenure(resolved.nodeId)?.generationUuid ?? null;
      // A registered occupant while the current generation is unknown isn't known to be replaced: not stale.
      if (current === null && generation && ctx.registry.isOccupantGenerationRegistered(resolved.nodeId, generation)) {
        return c.json({ ok: false, code: "generation_resolver_error", error: "Occupant generation is unavailable; nothing was asked." }, 503);
      }
    } catch {
      return c.json({ ok: false, code: "generation_resolver_error", error: "Occupant generation is unavailable." }, 503);
    }
    // A runtime switch's staged successor asks the seat's person too, as the occupant does, until the switch commits or ends.
    if (!generation || (generation !== current && stagedSuccessorGeneration(ctx.store.db, resolved.nodeId) !== generation)) {
      return c.json({ ok: false, code: "stale_generation", error: "This request isn't from the seat's current occupant; nothing was asked." }, 409);
    }
    seat = { nodeId: resolved.nodeId, sessionName: resolved.sessionName, generation };
  }
  const parsed = parseRunnerPermissionRequest(body);
  if (!parsed.ok) return c.json({ ok: false, code: "invalid_permission_request", error: parsed.message }, 400);
  let correlationUnverified = false;
  if (parsed.request.runId) {
    let current: ReturnType<RunnerChannel["currentTurn"]> = null;
    if (ctx.grant?.runId && ctx.grant.runId === parsed.request.runId) {
      const refused = grantStandingRefusal(c, ctx.store, ctx.grant, "nothing was asked.");
      if (refused) return refused;
      try { current = (c.get("runnerChannel" as never) as RunnerChannel | undefined)?.currentTurn(seat.nodeId, true) ?? null; }
      catch (error) {
        if (!(error instanceof RunnerChannelError) || error.code !== "runner_unavailable") return channelFailure(c, error);
      }
    }
    if (!ctx.grant?.runId || ctx.grant.runId !== parsed.request.runId)
      return c.json({ ok: false, code: "runner_turn_unbound", error: "Permission metadata names another run." }, 409);
    correlationUnverified = current?.runId !== parsed.request.runId || current.nativeTurnId !== parsed.request.nativeTurnId
      || !current.acceptedTurnIds.includes(parsed.request.turnId);
  }
  // Claimed tags remain deny-only withdrawal hints, never positive native-turn authority.
  const correlation = correlationUnverified ? { correlation: "unverified", warning: "Native turn correlation is unavailable; this ask is uncorrelated." } : {};
  const result = await ctx.permissions.submit(seat, parsed.request);
  const diagnostic = result.policyReadFailed ? { policyReadFailed: true } : {};
  if (!result.ok) return c.json({ ok: false, code: result.code, error: result.message, ...diagnostic,
    ...("refusalSource" in result ? { refusalSource: result.refusalSource } : {}) }, PERMISSION_REFUSAL_STATUS[result.code] ?? 409);
  // No one to ask: permitted at once with the agent's own allow. Nothing waits on a person, so nothing reads needs input.
  if ("state" in result) return c.json({ ...result, ...correlation });
  // A native ask's seat is at the harness's own prompt, whose own notification records it (Claude's permission_prompt): the
  // prompt stays answerable in the terminal while the person can also answer here.
  if (parsed.request.nativeHook) {
    return c.json({ ok: true, askId: result.askId, created: result.created, ...(result.askedOf ? { askedOf: result.askedOf } : {}),
      ...(result.answerBy ? { answerBy: result.answerBy } : {}) });
  }
  // The seat now waits on a person, as when a runner refuses and holds attention. A grant revoked meanwhile records nothing more.
  if (result.created && (!ctx.grant || !("refused" in bindToGrant(c, ctx.store, ctx.grant, body, true)))) {
    recordHookActivity(c, ctx.store, { runtime: ctx.store.resolveSession({ nodeId: seat.nodeId })?.runtime ?? stringOrNull(body.runtime),
      sessionName: seat.sessionName, nodeId: seat.nodeId, generation: seat.generation, hookEvent: "Notification",
      subtype: "permission_prompt", turnId: parsed.request.turnId, occurredAt: stringOrNull(body.occurredAt) ?? new Date().toISOString() });
  }
  return c.json({ ok: true, askId: result.askId, created: result.created, ...correlation, ...diagnostic });
}

/** Read the one answer for this seat's own request, waiting up to 25 seconds for it to change. A grant reads only its
 *  own seat's requests. */
async function readPermission(c: Context, installTokenAccepted: boolean): Promise<Response> {
  const ctx = permissionContext(c, installTokenAccepted);
  if ("refused" in ctx) return ctx.refused;
  const before = grantStillSpeaks(c, ctx, "nothing was read.");
  if (before) return before;
  const waitSeconds = Math.max(0, Math.min(25, Number.parseInt(c.req.query("waitSeconds") ?? "0", 10) || 0));
  const result = await ctx.permissions.readWhenChanged(grantSeat(ctx), c.req.param("askId") ?? "", waitSeconds * 1000);
  // The grant may have been revoked, or its occupant replaced, while the read waited.
  const after = grantStillSpeaks(c, ctx, "nothing was read.");
  if (after) return after;
  if (!result.ok) return c.json({ ok: false, code: result.code, error: result.message }, 404);
  return c.json(result);
}

/** A grant reads and withdraws only its own launch's requests: its seat and generation. */
const grantSeat = (ctx: PermissionContext) => ctx.grant ? { nodeId: ctx.grant.nodeId, generation: ctx.grant.generation } : null;

/** A grant still speaks for its seat: it isn't revoked, and its launch generation still occupies the seat. */
function grantStillSpeaks(c: Context, ctx: PermissionContext, outcome: string): Response | null {
  if (!ctx.grant) return null;
  const revoked = new ActivityGrantStore(ctx.store.db).get(ctx.grant.grantId)?.revokedAt !== null;
  return grantStandingRefusal(c, ctx.store, ctx.grant, outcome, revoked);
}

/** Withdraw this seat's own request when its turn is cancelled or ends, or its agent exits: any later answer isn't sent. */
async function withdrawPermission(c: Context, installTokenAccepted: boolean): Promise<Response> {
  const ctx = permissionContext(c, installTokenAccepted);
  if ("refused" in ctx) return ctx.refused;
  let body: Record<string, unknown> = {};
  try {
    body = await c.req.json() as Record<string, unknown>;
  } catch {
    return c.json({ ok: false, code: "invalid_json", error: "Request body must be JSON." }, 400);
  }
  const refusal = grantStillSpeaks(c, ctx, "nothing was withdrawn.");
  if (refusal) return refusal;
  const result = ctx.permissions.withdraw(grantSeat(ctx), c.req.param("askId") ?? "", String(body?.reason ?? ""));
  if (!result.ok) return c.json({ ok: false, code: result.code, error: result.message }, result.code === "not_found" ? 404 : 400);
  return c.json(result);
}

/** A native ask's hook took the answer it read (`{"optionId"}`), just before returning it to the harness's prompt: recorded
 *  once, as the hook having it, never as the harness having applied it. A grant marks only its own launch's requests. */
async function takePermissionAnswer(c: Context, installTokenAccepted: boolean): Promise<Response> {
  const ctx = permissionContext(c, installTokenAccepted);
  if ("refused" in ctx) return ctx.refused;
  let body: Record<string, unknown> = {};
  try {
    body = await c.req.json() as Record<string, unknown>;
  } catch {
    return c.json({ ok: false, code: "invalid_json", error: "Request body must be JSON." }, 400);
  }
  const optionId = typeof body?.optionId === "string" ? body.optionId.trim() : "";
  if (!optionId) return c.json({ ok: false, code: "invalid_option", error: "Name the option the hook took: optionId." }, 400);
  const refusal = grantStillSpeaks(c, ctx, "nothing was recorded.");
  if (refusal) return refusal;
  const result = ctx.permissions.taken(grantSeat(ctx), c.req.param("askId") ?? "", optionId);
  if (!result.ok) return c.json({ ok: false, code: result.code, error: result.message }, 404);
  return c.json(result);
}

/** A seat's Claude tool batch resolved: settle its native permission asks whose exact call is in it (answered in the seat's
 *  terminal, or the completion of one allowed here). Optional: it never changes how the batch itself is recorded. */
function settleNativePermissionCalls(c: Context, store: AgentActivityStore, seat: { nodeId: string; sessionName: string }, generation: string,
  actor: string | null, fingerprints: unknown): void {
  if (!Array.isArray(fingerprints) || fingerprints.length === 0) return;
  const queueRepo = c.get("queueRepo" as never) as QueueRepository | undefined;
  const eventBus = c.get("eventBus" as never) as EventBus | undefined;
  if (!queueRepo || !eventBus) return;
  try {
    const registry = (c.get("sessionRegistry" as never) as SessionRegistry | undefined) ?? new SessionRegistry(store.db);
    const rigRepo = (c.get("rigRepo" as never) as RigRepository | undefined) ?? new RigRepository(store.db);
    new RunnerPermissions({ db: store.db, queueRepo, eventBus, humanRegistry: () => queueRepo.humanRegistry(),
      ownerOf: (nodeId) => rigRepo.getNodePermissionsTo(nodeId),
      currentGeneration: (nodeId) => registry.currentOccupantTenure(nodeId)?.generationUuid ?? null })
      .settleCompletedCalls({ ...seat, generation }, actor, fingerprints);
  } catch (error) {
    console.error(`[activity] native permission asks of ${seat.sessionName} weren't settled from a completed tool batch`, error);
  }
}

// ── S19 AM-R18 — the push substrate: GET /api/activity/events (SSE) ──
// Desk-accepted shape (ruling row): CHANGE NOTIFICATIONS ONLY —
// seat.activity_changed (identity + seq) and seat.rung_health stream to the open view;
// the view REHYDRATES from /api/ps. The push never carries derived vocabulary, so "no
// second activity mechanism" holds by construction. No timers: pure bus relay;
// disconnect unsubscribes.
activityRoutes.get("/events", (c) => {
  const eventBus = c.get("eventBus" as never) as
    | { subscribe: (cb: (event: unknown) => void) => () => void }
    | undefined;
  if (!eventBus?.subscribe) {
    return c.json({
      ok: false,
      code: "activity_events_unconfigured",
      error: "The activity event stream needs the event bus — not configured on this daemon.",
    }, 503);
  }
  return streamSSE(c, async (stream) => {
    const unsubscribe = eventBus.subscribe((event) => {
      const type = (event as { type?: string }).type;
      if (type !== "seat.activity_changed" && type !== "seat.rung_health" && type !== "proof.judged" && type !== "proof.sources_changed") return;
      void stream.writeSSE({ event: type, data: JSON.stringify(event) });
    });
    await new Promise<void>((resolve) => {
      stream.onAbort(() => {
        unsubscribe();
        resolve();
      });
    });
  });
});

// ── S19 A7 — the parked query surface: GET /api/activity/parked[?seat=] ──
// Mounted under the existing activity route group (no new top-level mount): the parked
// diagnosis is activity-domain — the JOIN of the oracle with the queue's obligation
// face, derived at read time, never stored. Read-only: this route performs NO queue
// writes and the oracle keeps its non-inference contract.
activityRoutes.get("/parked", (c) => {
  const oracle = c.get("seatActivityService" as never) as
    | import("../domain/seat-activity-service.js").SeatActivityService
    | undefined;
  const queueRepo = c.get("queueRepo" as never) as
    | {
        listOpenObligations: (destinationSession: string, limit: number) => Array<{ qitemId: string; state: "pending" | "in-progress" | "blocked"; summary: string | null; blockedOn?: string | null; updatedAt?: string | null }>;
        getParkWakeStatus: (qitemId: string) => import("../domain/queue-wake-repository.js").ParkWakeStatus | null;
        parkWakeServedByOwnReminder?: (qitemId: string) => boolean;
      }
    | undefined;
  const rigRepo = c.get("rigRepo" as never) as { db: import("better-sqlite3").Database } | undefined;
  if (!oracle || !queueRepo || !rigRepo) {
    return c.json({
      ok: false,
      code: "parked_query_unconfigured",
      error: "The parked query needs the activity oracle, queue repository and rig repository — one is not configured on this daemon.",
    }, 503);
  }

  const { diagnoseSeatParked, diagnoseRigParked, PARKED_OBLIGATION_LIMIT } = parkedQuery;
  const deps = {
    getSeatState: (id: string) => nodeExecutorConfirmedStopped(rigRepo.db, id) ? null : oracle.getSeatState(id),
    // The obligation face only: the same order and limit as a full list() of this destination's open states, and the same
    // rows less an unheld wake escalation about the seat's own prompt (listOpenObligations), without the per-row
    // projections (pickup, waiting view, delivery ledger) the diagnosis never reads.
    listOpenObligations: (destination: string, limit: number) => ({
      rows: queueRepo.listOpenObligations(destination, limit),
      limit,
    }),
    getParkWake: (qitemId: string) => queueRepo.getParkWakeStatus(qitemId),
    servedByOwnReminder: (qitemId: string) => queueRepo.parkWakeServedByOwnReminder?.(qitemId) === true,
  };

  // WAVE-O B2 (R2 508e383d): the diagnosis is RIG-SCOPED, never fleet-wide. Resolve ONE
  // declared scope — an explicit seat coordinate carrying its @rig, the explicit ?rig=
  // parameter, or the caller's own session identity — and NAME it in the response
  // (AM-3: the scope that ran is part of the answer). No resolvable scope is an honest
  // refusal, never a silent fold of every rig on the daemon.
  const seatParam = c.req.query("seat") || undefined;
  const rigParam = c.req.query("rig") || undefined;
  const callerSession = transportSenderSession(c);
  let scope: { rig: string; resolvedFrom: "seat-coordinate" | "query-param" | "caller-session" } | null = null;
  if (seatParam?.includes("@")) {
    scope = { rig: seatParam.split("@")[1]!, resolvedFrom: "seat-coordinate" };
  } else if (rigParam) {
    scope = { rig: rigParam, resolvedFrom: "query-param" };
  } else if (callerSession?.includes("@")) {
    // Canonical local form name@rig; a cross-host stamp name@rig@host parses the same.
    scope = { rig: callerSession.split("@")[1]!, resolvedFrom: "caller-session" };
  }
  if (!scope) {
    return c.json({
      ok: false,
      code: "rig_scope_unresolvable",
      error: "The parked diagnosis is rig-scoped and no rig coordinate could be resolved — pass ?rig=<name> (CLI: --rig), target a seat by its canonical session name (?seat=name@rig), or call from a seat shell so the session identity carries the rig.",
    }, 400);
  }
  const target = resolveParkedRigScope(rigRepo.db, scope.rig);
  if (!target.found) {
    const known = [...new Set(
      (rigRepo.db.prepare("SELECT name FROM rigs GROUP BY name ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name),
    )];
    return c.json({
      ok: false,
      code: "rig_not_found",
      error: `No rig named "${scope.rig}" on this daemon — known rigs: ${known.join(", ") || "(none)"}.`,
    }, 404);
  }

  const seats = loadParkedRigSeats(rigRepo.db, scope.rig, target);

  if (seatParam) {
    const physical = physicalSessionName(rigRepo.db, seatParam);
    const match = seats.find((s) => s.node_id === seatParam || s.session_name === physical)
      ?? (target.mode !== "legacy-by-name"
        ? loadParkedRigSeatByNodeId(rigRepo.db, scope.rig, seatParam)
        : undefined);
    if (!match) {
      return c.json({
        ok: false,
        code: "seat_not_found",
        error: `No running seat in rig "${scope.rig}" matches "${seatParam}" — pass a node id or canonical session name (known in scope: ${seats.map((s) => s.session_name).join(", ") || "(none running)"}).`,
      }, 404);
    }
    return c.json({
      ok: true,
      seat: diagnoseSeatParked(deps, { seatNodeId: match.node_id, sessionName: match.session_name }),
      scope,
      limit: PARKED_OBLIGATION_LIMIT,
    });
  }
  return c.json({
    ok: true,
    rig: {
      ...diagnoseRigParked(deps, seats.map((s) => ({ seatNodeId: s.node_id, sessionName: s.session_name }))),
      scope,
    },
  });
});

type ParkedRigScopeTarget =
  | { found: false }
  | { found: true; mode: "active-by-name" }
  | { found: true; mode: "rig-id"; rigId: string }
  | { found: true; mode: "legacy-by-name" };

const PARKED_SEATS_BASE_SQL = `
  SELECT n.id AS node_id, s.session_name AS session_name
  FROM nodes n
  JOIN rigs r ON r.id = n.rig_id
  JOIN sessions s ON s.node_id = n.id
    AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1)
  WHERE s.status = 'running' AND s.session_name IS NOT NULL`;

function isMissingColumnError(err: unknown, column: string): boolean {
  return err instanceof Error && new RegExp(`no such column:\\s*(?:\\w+\\.)?${column}\\b`, "i").test(err.message);
}

const ARCHIVED_RIG_HAS_RUNNING_SEAT_SQL = `EXISTS (
  SELECT 1 FROM nodes n
  JOIN sessions s ON s.node_id = n.id
    AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1)
  WHERE n.rig_id = r.id AND s.status = 'running' AND s.session_name IS NOT NULL
)`;

/** Prefer active rigs (`archived_at IS NULL`) when a rig name was archived and relaunched; when only archived rows exist,
 *  prefer the newest archived generation that still has a running seat (then newest archived overall), and fall back to
 *  name-only matching on minimal schemas lacking `archived_at`. */
function resolveParkedRigScope(db: import("better-sqlite3").Database, rigName: string): ParkedRigScopeTarget {
  let activeRow: { id: string } | undefined;
  try {
    activeRow = db
      .prepare("SELECT id FROM rigs WHERE name = ? AND archived_at IS NULL LIMIT 1")
      .get(rigName) as { id: string } | undefined;
  } catch (err) {
    if (!isMissingColumnError(err, "archived_at")) throw err;
    const legacyRow = db
      .prepare("SELECT id FROM rigs WHERE name = ? LIMIT 1")
      .get(rigName) as { id: string } | undefined;
    return legacyRow ? { found: true, mode: "legacy-by-name" } : { found: false };
  }
  if (activeRow) return { found: true, mode: "active-by-name" };

  let archivedRow: { id: string } | undefined;
  try {
    archivedRow = db
      .prepare(`
        SELECT r.id FROM rigs r
        WHERE r.name = ? AND r.archived_at IS NOT NULL
        ORDER BY ${ARCHIVED_RIG_HAS_RUNNING_SEAT_SQL} DESC, r.created_at DESC, r.rowid DESC
        LIMIT 1
      `)
      .get(rigName) as { id: string } | undefined;
  } catch (err) {
    if (!isMissingColumnError(err, "created_at")) throw err;
    archivedRow = db
      .prepare(`
        SELECT r.id FROM rigs r
        WHERE r.name = ? AND r.archived_at IS NOT NULL
        ORDER BY ${ARCHIVED_RIG_HAS_RUNNING_SEAT_SQL} DESC, r.rowid DESC
        LIMIT 1
      `)
      .get(rigName) as { id: string } | undefined;
  }
  return archivedRow ? { found: true, mode: "rig-id", rigId: archivedRow.id } : { found: false };
}

function loadParkedRigSeats(
  db: import("better-sqlite3").Database,
  rigName: string,
  target: Exclude<ParkedRigScopeTarget, { found: false }>,
): Array<{ node_id: string; session_name: string }> {
  if (target.mode === "active-by-name") {
    return db
      .prepare(`${PARKED_SEATS_BASE_SQL} AND r.name = ? AND r.archived_at IS NULL`)
      .all(rigName) as Array<{ node_id: string; session_name: string }>;
  }
  if (target.mode === "rig-id") {
    return db
      .prepare(`${PARKED_SEATS_BASE_SQL} AND r.id = ?`)
      .all(target.rigId) as Array<{ node_id: string; session_name: string }>;
  }
  return db
    .prepare(`${PARKED_SEATS_BASE_SQL} AND r.name = ?`)
    .all(rigName) as Array<{ node_id: string; session_name: string }>;
}

/** Explicit node-ID lookup across generations of the same rig name: a node ID is unambiguous even when a live rig
 *  shares the name with a force-archived generation that still has a running seat. */
function loadParkedRigSeatByNodeId(
  db: import("better-sqlite3").Database,
  rigName: string,
  nodeId: string,
): { node_id: string; session_name: string } | undefined {
  const row = db
    .prepare(`${PARKED_SEATS_BASE_SQL} AND r.name = ? AND n.id = ? LIMIT 1`)
    .get(rigName, nodeId) as { node_id?: string; session_name?: string } | undefined;
  return row?.node_id === nodeId && typeof row.session_name === "string"
    ? { node_id: row.node_id, session_name: row.session_name }
    : undefined;
}

/** A prompt hook's own observation, recorded as it was reported: a fingerprint and byte length of the prompt the harness
 *  received, its native session and prompt or turn id, and the generation the hook ran as. It's raw evidence only: neither
 *  harness reports where a prompt came from (a message OpenRig wrote, a person's own text, a background turn), so it's never
 *  joined to a message here. A missing or malformed fingerprint records nothing; a bad id or time is left out. The hook
 *  itself is recorded and answered either way. */
function recordPromptObservation(c: Context, body: Record<string, unknown>, sessionName: string | null): void {
  if (body.hookEvent !== "UserPromptSubmit") return;
  const eventBus = c.get("eventBus" as never) as EventBus | undefined;
  const promptSha256 = typeof body.promptSha256 === "string" && /^[0-9a-f]{64}$/.test(body.promptSha256) ? body.promptSha256 : null;
  const promptBytes = typeof body.promptBytes === "number" && Number.isSafeInteger(body.promptBytes) && body.promptBytes >= 0 ? body.promptBytes : null;
  if (!eventBus || !sessionName || !promptSha256 || promptBytes === null) return;
  const nativeId = (value: unknown) => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value) ? value : null;
  // An instant, not a string to compare: a time that doesn't parse is left out.
  const at = typeof body.occurredAt === "string" ? Date.parse(body.occurredAt) : Number.NaN;
  try {
    eventBus.emit({ type: "transport.prompt_observation", sessionName, occupantGeneration: stringOrNull(body.generation),
      runtime: stringOrNull(body.runtime), source: "UserPromptSubmit", nativeSessionId: nativeId(body.sessionId),
      nativePromptId: nativeId(body.nativePromptId), nativeTurnId: nativeId(body.turnId), promptSha256, promptBytes,
      observedAt: Number.isFinite(at) ? new Date(at).toISOString() : null });
  } catch { /* Best effort: the hook is recorded either way. */ }
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/** Whether a hook's transcript path is the Claude conversation file for `sessionId` (`…/<session id>.jsonl`, the file
 *  `claude --resume <session id>` reads), in either path spelling. */
function namesClaudeTranscript(transcriptPath: unknown, sessionId: string): boolean {
  return typeof transcriptPath === "string" && transcriptPath.split(/[\\/]/).pop() === `${sessionId}.jsonl`;
}

/** #2702: whether a relay's report came from another runtime started inside the seat, which inherited the seat's
 *  environment and so posts as the seat: a Codex helper a Claude seat started, or a Claude a Codex seat started.
 *  - A claude-code report is the seat's only when it names a Claude Code transcript, `<session id>.jsonl`, the file
 *    `claude --resume` reads; a Codex helper names a rollout file or null.
 *  - A codex report is another runtime's only on positive evidence of Claude Code: the relay saw Claude Code's marker,
 *    CLAUDE_PROJECT_DIR (claudeHook), and the transcript is `<session id>.jsonl`. A Codex seat's own process doesn't
 *    carry that marker, whatever its rollout file is named (Codex keeps a legacy or supplied name on resume), so its
 *    report still counts unless that process inherited the marker.
 *  A report without transcriptPathPresent (an older relay) or without a session id counts as the seat's, as before. */
function reportedByAnotherRuntime(body: Record<string, unknown>): boolean {
  if (body.transcriptPathPresent !== true || typeof body.sessionId !== "string") return false;
  const claudeTranscript = namesClaudeTranscript(body.transcriptPath, body.sessionId);
  if (body.runtime === "claude-code") return !claudeTranscript;
  return body.runtime === "codex" && body.claudeHook === true && claudeTranscript;
}
