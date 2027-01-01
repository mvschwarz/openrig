import { RunnerChannel } from "../domain/runner-channel.js";
import { parseSessionName } from "../domain/session-name.js";
import type { ClaudeCompactionEnforcer } from "../domain/claude-compaction-enforcer.js";
import { OutboxHandler, heldMessagesNotice, standingWithheldPaste } from "../domain/outbox-handler.js";
import { Hono, type Context } from "hono";
import type { RigRepository } from "../domain/rig-repository.js";
import type { SessionRegistry } from "../domain/session-registry.js";
import type { DiscoveryRepository } from "../domain/discovery-repository.js";
import type { EventBus } from "../domain/event-bus.js";
import type { TmuxAdapter } from "../adapters/tmux.js";
import { codexProcessArgv, observeClaudePaneStartedAt, observeCodexPaneProcess } from "../domain/native-process-lineage.js";
import { lstartToMinTs } from "../domain/codex-thread-id.js";
import { codexHookRanAt, declaresCodexToolHooks, readCodexToolHookStatus, type CodexToolHookStatusInput, type RunningCodexEvidence } from "../domain/codex-tool-hook-status.js";
import { SeatStatusService, seatCommandRef } from "../domain/seat-status-service.js";
import { SeatHandoverService } from "../domain/seat-handover-service.js";
import { SeatRuntimeSwitchService, askedPlace, runtimeSwitchSummary, type RuntimeSwitchWaiting } from "../domain/seat-runtime-switch-service.js";
import type { QueueRepository } from "../domain/queue-repository.js";
import { OCCUPANT_GENERATION_HEADER, runtimeSwitchCustodyRefusal } from "./runtime-switch-custody.js";
import { SeatSwitchClientService } from "../domain/seat-switch-client-service.js";
import { SeatLifecycleService } from "../domain/seat-lifecycle-service.js";
import { fleetRuns, planFleet, reconstructFleetRun, type FleetDeps, type FleetPlanRequest, type FleetRefusal } from "../domain/claude-fleet-restart.js";
import { LOCAL_HOST_ID, getSelfHostId } from "../domain/hosts/fanout-contract.js";
import { makePredecessorRecapResolver } from "../domain/predecessor-recap-resolver.js";
import type { ContextUsageStore } from "../domain/context-usage-store.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { resolveAuthoredRecapPointer, resolveSeatRecapDirectory, retireRebuildRecapHistory } from "../domain/context-packs/seat-recap-store.js";
import { buildRebuildPrimingChain } from "../domain/rebuild-priming-chain.js";
import { OPENRIG_HOME } from "../openrig-compat.js";
import { SettingsStore } from "../domain/user-settings/settings-store.js";
import { localSeatAddress, transportSenderSession } from "./require-sender-identity.js";
import type { SessionTransport } from "../domain/session-transport.js";
import { DeliveryGuardError, preferenceHoldsLifecycle, UNATTRIBUTED_GUARD_ACTOR } from "../domain/seat-delivery-guard.js";
import { readColdStartStatus } from "../domain/seat-cold-start.js";
import { keepAliveWaitsForLaunch } from "../domain/rig-repository.js";
import { SnapshotRepository } from "../domain/snapshot-repository.js";
import { WakeWindowError, readWakeWindow, setWakeWindow } from "../domain/seat-wake-window.js";
import { PERMISSIONS_DENY } from "../domain/runner-permissions.js";
import { renameSeat } from "./seat-rename.js";
import { readSeatRigCliReport } from "../domain/seat-rig-cli-report.js";

export const seatRoutes = new Hono();

// Slice 16: a runtime switch's retired predecessor, or its staged successor before commit, doesn't act as the seat here
// either (the queue and send's narrow check). Reads, other callers and requests without a generation go on as before;
// the staged successor's own confirmation and a recovery are exempt.
seatRoutes.use("*", async (c, next) => {
  if (c.req.method === "GET" || /\/set-runtime\/[^/]+\/(confirm|recover)$/.test(c.req.path)) return next();
  const rigRepo = c.get("rigRepo" as never) as RigRepository | undefined;
  const refusal = rigRepo ? runtimeSwitchCustodyRefusal(rigRepo.db, transportSenderSession(c), c.req.header(OCCUPANT_GENERATION_HEADER)) : null;
  if (refusal) return c.json(refusal.body, refusal.status);
  return next();
});

seatRoutes.post("/rename", c => renameSeat(c, ref => seatLifecycleService(c).resolveSeatForMove(ref)));

seatRoutes.post("/set-input-route/:seatRef", async c => {
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || !["typed", "native"].includes(String(body.route)) || typeof body.reason !== "string" || !body.reason.trim())
    return c.json({ error: "Supply typed or native route and a reason." }, 400);
  const guard = (c.get("tmuxAdapter" as never) as TmuxAdapter | undefined)?.deliveryGuard;
  const repo = c.get("rigRepo" as never) as RigRepository;
  if (!guard) return c.json({ error: "Delivery guard unavailable." }, 503);
  try {
    const target = guard.target(seatCommandRef(guard, c.req.param("seatRef")));
    await guard.custody([target.nodeId], async () => {
      const node = repo.db.prepare("SELECT rig_id,input_route FROM nodes WHERE id=?").get(target.nodeId) as { rig_id: string; input_route: "typed" | "native" };
      if (node.input_route === body.route) return;
      const events = c.get("eventBus" as never) as EventBus | undefined;
      const event = repo.db.transaction(() => {
        repo.setNodeInputRoute(target.nodeId, body.route as "typed" | "native");
        return events?.persistWithinTransaction({ type: "node.input_route_changed", rigId: node.rig_id, nodeId: target.nodeId,
          from: node.input_route, to: body.route as "typed" | "native", reason: (body.reason as string).trim(), actor: transportSenderSession(c) ?? null });
      })();
      if (event) events!.notifySubscribers(event);
    });
    const channel = c.get("runnerChannel" as never) as RunnerChannel | undefined;
    return c.json({ nodeId: target.nodeId, inputRoute: body.route, nativeInput: { input: channel?.capable(target.nodeId, "input") ?? false,
      wake: channel?.capable(target.nodeId, "wake") ?? false, cancel: channel?.capable(target.nodeId, "cancel") ?? false }, reason: body.reason.trim(), actor: transportSenderSession(c) ?? null });
  } catch (error) { return c.json({ error: (error as Error).message, code: (error as { code?: string }).code }, 409); }
});

seatRoutes.post("/command/:seatRef", async c => {
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (body?.type === "cancel") {
    const named = body.target as { runId?: unknown; nativeTurnId?: unknown } | undefined;
    if (typeof body.requestId !== "string" || !body.requestId.trim() || body.requestId.length > 512
      || !named || typeof named.runId !== "string" || !named.runId || named.runId.length > 1024
      || typeof named.nativeTurnId !== "string" || !named.nativeTurnId || named.nativeTurnId.length > 1024)
      return c.json({ error: "Supply requestId and exact target {runId,nativeTurnId}." }, 400);
    const channel = c.get("runnerChannel" as never) as RunnerChannel | undefined;
    const guard = (c.get("tmuxAdapter" as never) as TmuxAdapter | undefined)?.deliveryGuard;
    if (!channel || !guard) return c.json({ error: "Native cancellation unavailable." }, 503);
    try {
      const target = guard.target(seatCommandRef(guard, c.req.param("seatRef")));
      const receipt = await guard.custody([target.nodeId], async () => {
        if (c.req.raw.signal.aborted && !channel.outbox.runnerReceipt(body.requestId as string))
          throw Object.assign(new Error("Caller cancelled before native admission."), { code: "caller_cancelled" });
        return channel.cancel(target.nodeId, { requestId: body.requestId as string,
          sender: transportSenderSession(c) ?? "unknown", destination: target.session, target: { runId: named.runId as string, nativeTurnId: named.nativeTurnId as string } });
      });
      return c.json({ receipt }, ["completed", "rejected"].includes(receipt.stage) ? 200 : 202);
    } catch (error) { return c.json({ error: (error as Error).message, code: (error as { code?: string }).code,
      ...((error as { code?: string; retryable?: boolean }).retryable || (error as { code?: string }).code === "runner_grant_unverified" ? { retryable: true } : {}) }, 409); }
  }
  if (!body || body.type !== "wake" || typeof body.requestId !== "string" || !body.requestId.trim()
    || body.requestId.length > 512 || typeof body.question !== "string" || !body.question.trim() || body.question.length > 1024 * 1024)
    return c.json({ error: "Supply wake type, opaque requestId and question." }, 400);
  const transport = c.get("sessionTransport" as never) as SessionTransport | undefined;
  if (!transport?.deliveryGuard) return c.json({ error: "Native transport unavailable." }, 503);
  try {
    const target = transport.deliveryGuard.target(seatCommandRef(transport.deliveryGuard, c.req.param("seatRef")));
    const result = await transport.sendNativeWake(target.session, body.question, body.requestId, transportSenderSession(c) ?? "unknown");
    return c.json(result, result.ok ? result.runnerReceipt?.stage === "completed" ? 200 : 202 : 409);
  } catch (error) { return c.json({ error: (error as Error).message, code: (error as { code?: string }).code }, 409); }
});

seatRoutes.get("/command/:seatRef", c => {
  const guard = (c.get("tmuxAdapter" as never) as TmuxAdapter | undefined)?.deliveryGuard;
  if (!guard) return c.json({ error: "Delivery guard unavailable." }, 503);
  try {
    const target = guard.target(seatCommandRef(guard, c.req.param("seatRef")));
    const id = c.req.query("requestId");
    if (!id) return c.json({ error: "requestId required." }, 400);
    const receipt = new OutboxHandler(guard.db).runnerReceipt(id);
    if (!receipt || receipt.nodeId !== target.nodeId) return c.json({ error: "Request unavailable." }, 404);
    return c.json({ receipt });
  } catch (error) { return c.json({ error: (error as Error).message }, 409); }
});

// S09 is an independent delivery preference, never a lifecycle or permission change.
seatRoutes.post("/set-typing-guard/:seatRef", async c => {
  const guard = (c.get("tmuxAdapter" as never) as TmuxAdapter).deliveryGuard;
  if (!guard) return c.json({ error: "Delivery guard unavailable" }, 503);
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body.reason !== "string" || !body.reason.trim()
    || (body.enabled === undefined) === (body.mode === undefined)
    || body.enabled !== undefined && typeof body.enabled !== "boolean"
    || body.holdSeconds !== undefined || body.maxAttempts !== undefined) {
    return c.json({ error: "Supply exactly one enabled boolean or mode, and a reason" }, 400);
  }
  // #2350: a seat's transport identity is the recorded actor. An ordinary terminal has none; the change still applies and
  // the guard records it as unattributed. The body never names the actor.
  const actor = transportSenderSession(c) ?? null;
  try {
    const target = guard.target(seatCommandRef(guard, c.req.param("seatRef")));
    const preference = await guard.set(target.nodeId, { mode: body.mode ?? (body.enabled ? "hold" : "off") }, actor, body.reason,
      undefined, () => {
        // Leaving hold: one notice follows the effective transition. Nothing held is typed.
        const notice = heldMessagesNotice(guard.db, target.nodeId, target.session);
        const transport = c.get("sessionTransport" as never) as SessionTransport | undefined;
        if (notice && transport) void transport.send(target.session, `Automatic input is no longer held. ${notice}`, { openrigNotice: true,
          wake: { decider: "hold-released-notice", kind: "notice", subject: target.nodeId, evidenceKey: new Date().toISOString() } }).catch(() => undefined);
      });
    return c.json({ ...preference, tradeoff: "Hold retains all automatic input. Each draft-aware request attempts input or immediately holds with the exact refusal reason; retrying is a new attempt. Off permits new sends. Changing mode flushes no held message; a message held only for a draft is typed once draft-aware delivery sees a clear input." }, preference.pending ? 202 : 200);
  } catch (error) {
    return c.json({ error: (error as Error).message, code: (error as { code?: string }).code }, error instanceof DeliveryGuardError && error.code === "invalid_typing_guard" ? 400 : 409);
  }
});

// #4490: a seat's optional wake window. The actor comes from the transport header, never the body; a terminal with no
// seat identity is recorded as unattributed, as the typing guard records it.
seatRoutes.get("/wake-window/:seatRef", c => {
  const guard = (c.get("tmuxAdapter" as never) as TmuxAdapter).deliveryGuard;
  if (!guard) return c.json({ error: "Delivery guard unavailable" }, 503);
  try {
    const target = guard.target(seatCommandRef(guard, c.req.param("seatRef")));
    return c.json({ ok: true, session: target.session, ...readWakeWindow(guard.db, target.nodeId) });
  } catch (error) {
    return c.json({ ok: false, code: (error as { code?: string }).code ?? "guard_target_unknown", error: (error as Error).message }, 404);
  }
});

seatRoutes.post("/wake-window/:seatRef", async c => {
  const guard = (c.get("tmuxAdapter" as never) as TmuxAdapter).deliveryGuard;
  if (!guard) return c.json({ error: "Delivery guard unavailable" }, 503);
  const parsed = await c.req.json<unknown>().catch(() => null);
  const body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  if (typeof body.seconds !== "number" || (body.reason !== undefined && body.reason !== null && typeof body.reason !== "string")) {
    return c.json({ ok: false, code: "invalid_wake_window", error: "Supply seconds (0 to turn it off) and, optionally, a reason as text." }, 400);
  }
  const actor = transportSenderSession(c) ?? UNATTRIBUTED_GUARD_ACTOR;
  let target: ReturnType<typeof guard.target>;
  try { target = guard.target(seatCommandRef(guard, c.req.param("seatRef"))); } catch (error) {
    return c.json({ ok: false, code: (error as { code?: string }).code ?? "guard_target_unknown", error: (error as Error).message }, 404);
  }
  try {
    return c.json({ ok: true, session: target.session, ...setWakeWindow(guard.db, target.nodeId, body.seconds, actor, typeof body.reason === "string" ? body.reason : null) });
  } catch (error) {
    if (error instanceof WakeWindowError) return c.json({ ok: false, code: error.code, error: error.message }, 400);
    throw error;
  }
});

seatRoutes.get("/held-messages/:seatRef", c => {
  const guard = (c.get("tmuxAdapter" as never) as TmuxAdapter).deliveryGuard;
  if (!guard) return c.json({ error: "Delivery guard unavailable" }, 503);
  try {
    const target = guard.target(seatCommandRef(guard, c.req.param("seatRef")));
    const outbox = new OutboxHandler(guard.db);
    const guarded = (c.get("sessionTransport" as never) as SessionTransport | undefined)?.guardedDelivery;
    const id = c.req.query("id");
    if (id) {
      const entry = outbox.getById(id);
      if (entry?.guardBinding?.nodeId !== target.nodeId) return c.json({ error: "No retained history for this node and ID" }, 404);
      const delivery = guarded?.lookup(id);
      const coalesced = outbox.coalescedInto(id);
      return c.json({ entry, ...(delivery ? { delivery } : {}), ...(coalesced.length > 0 ? { coalesced: { count: coalesced.length, outboxIds: coalesced } } : {}) });
    }
    const page = outbox.heldForNode(target.nodeId, Number(c.req.query("limit") ?? 100), Number(c.req.query("offset") ?? 0));
    // Not a held message, but what holds them: OpenRig's own paste still in the seat's input with its Enter withheld.
    const withheld = standingWithheldPaste(guard.db, target.nodeId, [target.session, c.req.param("seatRef")], target);
    return c.json({ ...page, items: page.items.map(entry => {
      const delivery = guarded?.lookup(entry.outboxId);
      return delivery ? { ...entry, delivery } : entry;
    }), ...(withheld ? { inputHolds: withheld.notice } : {}) });
  } catch (error) { return c.json({ error: (error as Error).message }, 400); }
});

seatRoutes.post("/retire-held-message/:seatRef/:id", async c => {
  const guard = (c.get("tmuxAdapter" as never) as TmuxAdapter).deliveryGuard;
  if (!guard) return c.json({ error: "Delivery guard unavailable" }, 503);
  const body = await c.req.json<Record<string, unknown>>();
  // The transport alone names the actor; an ordinary terminal has no seat identity (#3587).
  const actor = transportSenderSession(c) ?? UNATTRIBUTED_GUARD_ACTOR;
  if (typeof body.reason !== "string" || !body.reason.trim()) return c.json({ error: "Reason required" }, 400);
  try {
    const target = guard.target(seatCommandRef(guard, c.req.param("seatRef")));
    const outbox = new OutboxHandler(guard.db); const id = c.req.param("id");
    if (outbox.getById(id)?.guardBinding?.nodeId !== target.nodeId) return c.json({ error: "No held message for this node and ID" }, 404);
    const entry = outbox.retire(id, actor, body.reason);
    return c.json({ entry, effect: "Retired from active quota; evidence preserved. No delivery, native consumption or work closure is asserted." });
  } catch (error) { return c.json({ error: (error as Error).message }, 409); }
});

// GET /api/seat/rig-cli — every running agent seat's rig command against the daemon's own, for `rig doctor`
// (seat-rig-cli-report.ts): from its launch record, else read from its processes now. Report only: it refuses nothing and
// repoints nothing. It can write one thing: when a live read is of the very process a seat's Claude launch record names
// (pid and start time) and that record names no rig yet, the rig read is added to that record. The write is conditional
// on the record being unchanged since it was read, and idempotent: once the record names a rig, later reads write nothing.
seatRoutes.get("/rig-cli", async (c) => {
  const rigRepo = c.get("rigRepo" as never) as RigRepository;
  const sessionRegistry = c.get("sessionRegistry" as never) as SessionRegistry;
  const tmux = c.get("tmuxAdapter" as never) as TmuxAdapter | undefined;
  return c.json(await readSeatRigCliReport({ db: rigRepo.db, sessionRegistry, ...(tmux ? { tmux } : {}) }));
});

/** #5069: a seat's saved keep_alive and cold_start, and why queued work would or wouldn't start it. Each value that can't
 *  be read says so in its own place, so the rest of the status still answers. Reads only. */
function seatAutoStart(c: Context, rigRepo: RigRepository, nodeId: string) {
  const read = <T>(value: () => T): T | { state: "unknown"; error: string } => {
    try { return value(); }
    catch (error) { return { state: "unknown", error: (error as Error).message }; }
  };
  const queue = c.get("queueRepo" as never) as import("../domain/queue-repository.js").QueueRepository | undefined;
  const guard = (c.get("tmuxAdapter" as never) as TmuxAdapter | undefined)?.deliveryGuard;
  return {
    keepAlive: read(() => {
      const saved = rigRepo.getNodeKeepAlive(nodeId);
      if (saved === null) throw new Error("this database has no saved keep_alive");
      return saved;
    }),
    // #5069: true while keep_alive is on and the seat's latest session is still held back.
    keepAliveFromNextLaunch: read(() => rigRepo.getNodeKeepAlive(nodeId) === true && keepAliveWaitsForLaunch(rigRepo.db, nodeId)),
    coldStart: read(() => {
      if (!queue) throw new Error("this daemon has no queue to ask whether work would start the seat");
      if (rigRepo.hasUnreadableLaunchRecipe(nodeId)) throw new Error("the seat's saved launch settings can't be read");
      return readColdStartStatus({
        db: rigRepo.db,
        getNodeLaunchRecipe: (id) => rigRepo.getNodeLaunchRecipe(id),
        noWakeReceiverNow: (address) => queue.noWakeReceiverNow(address),
        lifecycleHeld: (id) => !!guard && preferenceHoldsLifecycle(guard.preference(id)),
        hasUsableSnapshot: (rigId) => new SnapshotRepository(rigRepo.db).findLatestRestoreUsable(rigId) !== null,
      }, nodeId);
    }),
  };
}

seatRoutes.get("/status/:seatRef", async (c) => {
  const rigRepo = c.get("rigRepo" as never) as RigRepository;
  const service = new SeatStatusService({ rigRepo, activityStore: c.get("agentActivityStore" as never) as import("../domain/agent-activity-store.js").AgentActivityStore | undefined,
    seatActivity: c.get("seatActivityService" as never) as import("../domain/seat-activity-service.js").SeatActivityService | undefined,
    compactionEnforcer: c.get("compactionEnforcer" as never) as ClaudeCompactionEnforcer | undefined });
  // A seat at this machine's own location is this machine's, as send, capture and transcript read it. Another machine's relay
  // asks here which seat a name reaches (typing-off.ts seatOn), so its typing_off choice follows the seat in that form too.
  const seatRef = localSeatAddress(c.req.param("seatRef")!, rigRepo.db);
  const result = service.getStatus(seatRef);

  if (result.ok) {
    const guard = (c.get("tmuxAdapter" as never) as TmuxAdapter | undefined)?.deliveryGuard;
    const target = guard?.maybeTarget(seatCommandRef(guard, seatRef));
    const node = rigRepo.db.prepare(`
      SELECT n.id, b.tmux_pane
      FROM nodes n JOIN rigs r ON r.id = n.rig_id
      LEFT JOIN bindings b ON b.node_id = n.id
      WHERE n.rig_id = ? AND n.logical_id = ?
      ORDER BY n.created_at LIMIT 1
    `).get(result.status.rig_id, result.status.logical_id) as { id: string; tmux_pane: string | null } | undefined;
    const nodeId = node?.id;
    const runtimeSwitch = nodeId ? runtimeSwitchSummary(rigRepo.db, { nodeId }) : null;
    // #3253: a seat with process limits says where they stand, read back from its process, never from the spec alone. A
    // stored value that can't be read is this seat's `invalid`, never a failed status read. Whether it runs decides
    // (a stopped seat keeps its last session name); the read is of the seat's own pane, or, when none is recorded, of its
    // session's active pane, and the report says which.
    let limits: import("../adapters/tmux.js").SeatProcessLimits | undefined;
    let limitsError: string | undefined;
    try { limits = nodeId ? rigRepo.getNodeProcessLimits(nodeId) : undefined; }
    catch (error) { limitsError = (error as Error).message; }
    const tmux = c.get("tmuxAdapter" as never) as TmuxAdapter | undefined;
    const running = result.status.session_status === "running";
    const pane = node?.tmux_pane ?? null;
    const readTarget = pane ?? result.status.current_occupant;
    const readFrom = pane ? "the seat's pane" : "the session's active pane (no pane is recorded for the seat)";
    const processLimits: import("../adapters/tmux.js").SeatProcessLimitsReport | null = limitsError
      ? { state: "invalid", reason: `${limitsError}; the stored value is kept` }
      : limits
        ? running && readTarget
          ? tmux ? { ...(await tmux.readSeatProcessLimits(readTarget, limits, nodeId)),
            // A guest seat's report is not read from its pane at all.
            ...(nodeId && tmux.seatInEnvironmentGuest?.(nodeId) ? {} : { readFrom }) }
            : { state: "unknown", requested: { ...limits }, reason: "this daemon has no terminal adapter to read the seat's process" }
          : { state: "not_applied", requested: { ...limits }, reason: "the seat is not running; the limit applies at its next fresh launch" }
        // No limit stored: nothing is read, so a seat without process_limits is unchanged.
        : null;
    // #5208: only that the seat declares tool hooks. Where each stands asks Codex, so it has its own route.
    const codexToolHooks = nodeId && result.status.runtime === "codex" && declaresCodexToolHooks(rigRepo.db, nodeId);
    const autoStart = nodeId ? seatAutoStart(c, rigRepo, nodeId) : null;
    const channel = c.get("runnerChannel" as never) as RunnerChannel | undefined;
    const nativeTurn = channel && nodeId ? channel.currentTurn(nodeId) : null;
    return c.json({ ...result.status, ...(channel && nodeId ? { nativeInput: { input: channel.capable(nodeId, "input"), wake: channel.capable(nodeId, "wake"), cancel: channel.capable(nodeId, "cancel"), unresolved: channel.unresolved(nodeId), recovery: "The person operating this seat or its responsible agent can inspect these request IDs and destinations. Evidence from earlier runs does not mean current input is held. A submitted Pi cancellation holds person prompts until its named run emits agent_settled; normal input/wake readiness still applies. Continue retained native words with a new plain prompt in that pane, without resending them. This is distinct from /abort or stopping the seat, is not cancellation proof, and never restores withdrawn approvals. Responsible-agent work uses its ordinary queue route; if no independent agent can act, the person operating this seat can take that step. Explicit manual choice: rig seat stop <seat> --reason <text>. No automatic restart or replay.", target: nativeTurn ? { runId: nativeTurn.runId, nativeTurnId: nativeTurn.nativeTurnId } : null } } : {}), ...(runtimeSwitch ? { runtimeSwitch } : {}), ...(processLimits ? { processLimits } : {}), ...(codexToolHooks ? { declaresCodexToolHooks: true } : {}), ...(autoStart ? { autoStart } : {}), ...(guard && target ? { typingGuard: {
      ...guard.preference(target.nodeId), heldCount: new OutboxHandler(guard.db).heldCount(target.nodeId),
    } } : {}) });
  }

  if (result.code === "seat_ambiguous") {
    return c.json(result, 409);
  }
  if (result.code === "seat_ref_required") {
    return c.json(result, 400);
  }
  return c.json(result, 404);
});

/** #5208: where each tool hook a Codex seat declares stands. It starts one short-lived Codex to ask, when a hook is written. */
seatRoutes.get("/codex-tool-hooks/:seatRef", async (c) => {
  const rigRepo = c.get("rigRepo" as never) as RigRepository;
  const result = new SeatStatusService({ rigRepo }).getStatus(localSeatAddress(c.req.param("seatRef")!, rigRepo.db));
  if (!result.ok) return c.json(result, result.code === "seat_ambiguous" ? 409 : result.code === "seat_ref_required" ? 400 : 404);
  const { status } = result;
  const node = rigRepo.db.prepare(`
    SELECT n.id, n.codex_config_profile, b.tmux_pane FROM nodes n LEFT JOIN bindings b ON b.node_id = n.id
    WHERE n.rig_id = ? AND n.logical_id = ? ORDER BY n.created_at LIMIT 1
  `).get(status.rig_id, status.logical_id) as { id: string; codex_config_profile: string | null; tmux_pane: string | null } | undefined;
  if (!node || status.runtime !== "codex") return c.json({ hooks: [] });
  const tmux = c.get("tmuxAdapter" as never) as TmuxAdapter | undefined;
  const readHomes = c.get("codexRunningHomes" as never) as ((pids: number[]) => Promise<ReadonlyMap<number, string>>) | undefined;
  const target = node.tmux_pane ?? status.current_occupant;
  // Only the process says which home and options it runs with: the seat's saved ones are for its next launch.
  const observeCodex = async (): Promise<RunningCodexEvidence | undefined> => {
    const row = tmux && target ? (await observeCodexPaneProcess({ target, tmux, requireArgv: true }))?.process : undefined;
    const startedAt = lstartToMinTs(row?.startedAt), argv = row && codexProcessArgv(row), home = row && (await readHomes?.([row.pid]))?.get(row.pid);
    const activity = (c.get("agentActivityStore" as never) as import("../domain/agent-activity-store.js").AgentActivityStore | undefined)
      ?.latestRecorded({ nodeId: node.id, sessionName: status.current_occupant }, (record) => codexHookRanAt(record) !== undefined);
    return startedAt !== undefined && argv && home ? { startedAt, argv, home, hookRanAt: codexHookRanAt(activity) } : undefined;
  };
  return c.json({ hooks: await readCodexToolHookStatus({
    db: rigRepo.db, nodeId: node.id, cwd: status.launch_cwd, home: status.runtime_home?.home ?? null,
    running: status.session_status === "running" ? true : status.session_status === "attached" ? "unknown" : false,
    ...(node.codex_config_profile ? { otherSettings: `the seat's Codex config profile '${node.codex_config_profile}' holds its own trust choices, which OpenRig doesn't read` }
      : status.runtime_home?.launchWrapper ? { otherSettings: "the seat's launch wrapper may choose another Codex home" } : {}),
    listHooks: c.get("codexHookList" as never) as CodexToolHookStatusInput["listHooks"], observeCodex,
  }) ?? [] });
});

seatRoutes.get("/status/node/:nodeId", (c) => {
  const rigRepo = c.get("rigRepo" as never) as RigRepository;
  const nodeId = c.req.param("nodeId")!.trim();
  const result = new SeatStatusService({ rigRepo, activityStore: c.get("agentActivityStore" as never) as import("../domain/agent-activity-store.js").AgentActivityStore | undefined,
    seatActivity: c.get("seatActivityService" as never) as import("../domain/seat-activity-service.js").SeatActivityService | undefined,
    compactionEnforcer: c.get("compactionEnforcer" as never) as ClaudeCompactionEnforcer | undefined }).getStatusByNodeId(nodeId);
  if (!result.ok) return c.json(result, result.code === "seat_ref_required" ? 400 : 404);
  const guard = (c.get("tmuxAdapter" as never) as TmuxAdapter | undefined)?.deliveryGuard;
  const runtimeSwitch = runtimeSwitchSummary(rigRepo.db, { nodeId });
  return c.json({ ...result.status, node_id: nodeId, contract: "seat-node.v1",
    supported_actions: ["set-permissions", "set-policy", "set-model", "set-effort"],
    autoStart: seatAutoStart(c, rigRepo, nodeId),
    ...(runtimeSwitch ? { runtimeSwitch } : {}),
    ...(guard ? { typingGuard: { ...guard.preference(nodeId), heldCount: new OutboxHandler(guard.db).heldCount(nodeId) } } : {}) });
});

/** The handover's dependencies, which a runtime switch's successor launch shares. */
function handoverDeps(c: Context): ConstructorParameters<typeof SeatHandoverService>[0] {
  const rigRepo = c.get("rigRepo" as never) as RigRepository;
  return {
    codexPermissions: (c.get("currentModelReader" as never) as import("../domain/model-divergence/current-model-reader.js").CurrentModelReader | undefined) ?? undefined,
    db: rigRepo.db,
    rigRepo,
    sessionRegistry: c.get("sessionRegistry" as never) as SessionRegistry,
    discoveryRepo: c.get("discoveryRepo" as never) as DiscoveryRepository,
    eventBus: c.get("eventBus" as never) as EventBus,
    tmuxAdapter: c.get("tmuxAdapter" as never) as TmuxAdapter,
    sessionEnv: (c.get("sessionEnv" as never) as Record<string, string | undefined> | undefined) ?? undefined,
    runtimeSessionEnv: (c.get("runtimeSessionEnv" as never) as Record<string, Record<string, string | undefined>> | undefined) ?? undefined,
    // B1 — launch a fresh successor into a live agent via the runtime adapters.
    runtimeAdapters: (c.get("runtimeAdapters" as never) as Record<string, import("../domain/runtime-adapter.js").RuntimeAdapter> | undefined) ?? undefined,
    // OPR.0.4.6.02 S1 — the shared tmux option-defaults applier, so a FRESH
    // handover successor gets the same mouse/status/clipboard defaults as a
    // launched seat (orch C1 scope ruling).
    tmuxOptionDefaults: (c.get("tmuxOptionDefaults" as never) as import("../domain/tmux-option-defaults.js").TmuxOptionDefaultsApplier | undefined) ?? undefined,
    // B2 — discovered-mode resume-token capture derive-helper deps.
    contextUsageStore: (c.get("contextUsageStore" as never) as import("../domain/resume-token-capture.js").ResumeTokenCaptureDeps["contextUsageStore"]) ?? undefined,
    resumeTokenCapturer: (c.get("resumeMetadataRefresher" as never) as import("../domain/resume-token-capture.js").ResumeTokenCaptureDeps["resumeTokenCapturer"]) ?? undefined,
    // #421 — the pane's current Claude process start time, so capture skips an older sidecar.
    claudeProcessStartedAt: (sessionName: string) => observeClaudePaneStartedAt({ target: sessionName, tmux: c.get("tmuxAdapter" as never) as TmuxAdapter }),
    // Wire the predecessor-recap resolver so the successor boot packet fires
    // with a bounded from-record recap. Reuses the full ContextUsageStore from context (readAndNormalize
    // = claude transcript_path; the observed Codex record path) + a resume-token lookup for
    // the codex thread id; parseJsonlExchanges is the resolver's default. Absent store → resolver omitted
    // (recap sections omitted honestly). Firing proven live in the money-proof e2e.
    predecessorRecapResolver: (() => {
      const store = c.get("contextUsageStore" as never) as ContextUsageStore | undefined;
      if (!store) return undefined;
      const db = rigRepo.db;
      return makePredecessorRecapResolver({
        // B16 — session_id rides the read so the resolver can verify the name-keyed sidecar is the
        // PREDECESSOR's (canonical-name reuse means a booted successor overwrites it).
        readClaudeRecord: (sessionName) => {
          const usage = store.readAndNormalize(sessionName);
          return { transcriptPath: usage.transcriptPath, sessionId: usage.sessionId ?? null };
        },
        readCodexTranscriptPath: ({ threadId, sessionName }) => store.readObservedCodexTranscriptPathForSession(threadId, sessionName),
        lookupResumeToken: (nodeId, sessionName) => {
          const row = db
            .prepare("SELECT resume_token FROM sessions WHERE node_id = ? AND session_name = ? ORDER BY rowid DESC LIMIT 1")
            .get(nodeId, sessionName) as { resume_token: string | null } | undefined;
          return row?.resume_token ?? null;
        },
      });
    })(),
    // OPR.0.5.3.5 mini-req 7 — the AUTHORED recap pointer for the successor
    // packet: seat dir from topology.root CONFIG (slice-06 D1 layout); every
    // outcome labeled — present with chain depth, or a named absence carrying
    // the path tried (a seat-id/directory mapping gap surfaces loudly at the
    // door drive instead of silently).
    authoredRecapResolver: (seatRef: string) => {
      const topologyRoot = String(new SettingsStore().resolveOne("topology.root").value);
      return resolveAuthoredRecapPointer(seatRef, topologyRoot);
    },
    // OPR.0.5.5.5 (fix B3) — the ONE production rebuild priming chain builder
    // (rebuild-priming-chain.ts): RECAP.md, LEARNED.md, latest restore packet
    // when the seat's restore-pending marker names one, superseded recaps
    // newest-first from the rebuild's snapshot. The service existence-filters (named gaps).
    rebuildPrimingResolver: (seatRef, generation, predecessor) => buildRebuildPrimingChain(seatRef, {
      topologyRoot: String(new SettingsStore().resolveOne("topology.root").value),
      openrigHome: OPENRIG_HOME,
    }, generation, predecessor),
    retireRebuildHistory: (seatRef, generation) => {
      const parsed = parseSessionName(seatRef);
      if (parsed.kind !== "canonical") return [`Rebuild recap history retained: invalid seat ref ${seatRef}`];
      const seatDir = resolveSeatRecapDirectory({
        topologyRoot: String(new SettingsStore().resolveOne("topology.root").value), rig: parsed.rig, seat: parsed.member,
      });
      return retireRebuildRecapHistory(seatDir, generation);
    },
    // OPR.0.4.6.PI1 FR-6 — the Pi adapter in the runtime-adapter map exposes
    // the pi-runner sidecar reader; reuse it structurally (no new context var).
    piRunnerStateStore: (() => {
      const adapters = c.get("runtimeAdapters" as never) as Record<string, unknown> | undefined;
      const pi = adapters?.["pi"] as { readSessionFile?: (sessionName: string) => { ok: true; sessionFile: string } | { ok: false; reason: string } } | undefined;
      return typeof pi?.readSessionFile === "function"
        ? { readSessionFile: pi.readSessionFile.bind(pi) as (sessionName: string) => { ok: true; sessionFile: string } | { ok: false; reason: string } }
        : undefined;
    })(),
    ompRunnerStateStore: (() => {
      const adapters = c.get("runtimeAdapters" as never) as Record<string, unknown> | undefined;
      const omp = adapters?.["omp"] as { readSessionFile?: (sessionName: string) => { ok: true; sessionFile: string } | { ok: false; reason: string } } | undefined;
      return typeof omp?.readSessionFile === "function"
        ? { readSessionFile: omp.readSessionFile.bind(omp) }
        : undefined;
    })(),
    ompTuiStateStore: (() => {
      const adapters = c.get("runtimeAdapters" as never) as Record<string, unknown> | undefined;
      const omp = adapters?.["omp-tui"] as { readLiveSessionFile?: (sessionName: string) => Promise<{ ok: true; sessionFile: string } | { ok: false; reason: string }> } | undefined;
      return typeof omp?.readLiveSessionFile === "function"
        ? { readSessionFile: omp.readLiveSessionFile.bind(omp) }
        : undefined;
    })(),
    // GHOST-STAGE (e/Class-B) — the canonical OccupantInvalidator so commit()'s re-key call fires
    // (invalidate the retiring occupant's seat-name-keyed stores before the successor accumulates any).
    occupantInvalidator: (c.get("occupantInvalidator" as never) as import("../domain/occupant-invalidator.js").OccupantInvalidator | undefined) ?? undefined,
    // WAVE-O B1 (R2 508e383d) — the daemon's ONE SeatActivityService rides every
    // production handover construction, so a real committed swap reaches
    // declareOccupantSwap and the successor never inherits the retiree's evidence or
    // promoted rung authority. Optional in the deps contract; ALWAYS wired here.
    activityOracle: (c.get("seatActivityService" as never) as import("../domain/seat-activity-service.js").SeatActivityService | undefined) ?? undefined,
  };
}

/** Slice 16: the live runtime switch, sharing the handover's dependencies. */
export function runtimeSwitchService(c: Context): SeatRuntimeSwitchService {
  const instantiator = c.get("podInstantiator" as never) as { runtimeSwitchMaterialContext?: () => { skillsRoot?: string; systemSkills?: string[]; systemWorldError?: string } } | undefined;
  return new SeatRuntimeSwitchService({ ...handoverDeps(c), queueRepo: c.get("queueRepo" as never) as QueueRepository | undefined,
    materialResolution: instantiator?.runtimeSwitchMaterialContext?.(), openrigHome: OPENRIG_HOME });
}

const RUNTIME_SWITCH_STATUS: Record<string, number> = {
  invalid_runtime_settings: 400, seat_ref_required: 400, seat_not_found: 404, runtime_target_unavailable: 422,
};

seatRoutes.post("/set-runtime/:seatRef", async (c) => {
  const parsed: unknown = await c.req.json().catch(() => ({}));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return c.json({ ok: false, code: "invalid_runtime_settings", message: "The request must be a JSON object." }, 400);
  }
  const body = parsed as Record<string, unknown>;
  const text = (key: string): string | undefined | null => body[key] === undefined ? undefined : typeof body[key] === "string" ? body[key] as string : null;
  const fields = { runtime: text("runtime"), reason: text("reason"), model: text("model"), effort: text("effort"),
    codexConfigProfile: text("codexConfigProfile"), permissionMode: text("permissionMode"), accountHome: text("accountHome"), accountLabel: text("accountLabel"), tokenFile: text("tokenFile") };
  const wrong = Object.entries(fields).find(([, value]) => value === null);
  if (wrong) return c.json({ ok: false, code: "invalid_runtime_settings", message: `${wrong[0]} must be a string.` }, 400);
  if (body["dryRun"] !== undefined && typeof body["dryRun"] !== "boolean") {
    return c.json({ ok: false, code: "invalid_runtime_settings", message: "dryRun must be true or false." }, 400);
  }
  if (body["clearAccountHome"] !== undefined && typeof body["clearAccountHome"] !== "boolean") {
    return c.json({ ok: false, code: "invalid_runtime_settings", message: "clearAccountHome must be true or false." }, 400);
  }
  const timeout = body["confirmTimeoutSeconds"];
  if (timeout !== undefined && (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 10 || timeout > 3600)) {
    return c.json({ ok: false, code: "invalid_runtime_settings", message: "confirmTimeoutSeconds must be a whole number from 10 to 3600." }, 400);
  }
  // The staged successor's own permission question can wait on a person for up to an hour from the switch's start, then the
  // successor gets its usual time to confirm: the switch keeps waiting in the daemon, and this call answers at once, naming the
  // question and where it went.
  let announce: (waiting: RuntimeSwitchWaiting) => void = () => {};
  const waitingOnPerson = new Promise<RuntimeSwitchWaiting>((resolve) => { announce = resolve; });
  const run = runtimeSwitchService(c).setRuntime({
    onWaitingForPerson: (waiting) => announce(waiting),
    seatRef: c.req.param("seatRef")!, runtime: fields.runtime ?? "", reason: fields.reason ?? "",
    requestedBy: transportSenderSession(c) ?? null, dryRun: body["dryRun"] === true,
    ...(fields.model ? { model: fields.model } : {}), ...(fields.effort ? { effort: fields.effort } : {}),
    ...(fields.codexConfigProfile ? { codexConfigProfile: fields.codexConfigProfile } : {}),
    ...(fields.permissionMode ? { permissionMode: fields.permissionMode } : {}),
    ...(fields.accountHome !== undefined ? { accountHome: fields.accountHome! } : {}),
    ...(body["clearAccountHome"] === true ? { clearAccountHome: true } : {}),
    ...(fields.tokenFile !== undefined ? { accountToken: { label: fields.accountLabel ?? "selected-account", tokenFile: fields.tokenFile! } } : {}),
    ...(typeof timeout === "number" ? { confirmTimeoutMs: timeout * 1000 } : {}),
  });
  const first = await Promise.race([run.then((result) => ({ result })), waitingOnPerson.then((waiting) => ({ waiting }))]);
  if ("waiting" in first) {
    const w = first.waiting;
    // The switch goes on here; its outcome is recorded on the switch, shown by rig seat status.
    run.catch((error: unknown) => console.warn(`[seat] runtime switch ${w.switchId} for ${w.seat} ended with an error: ${(error as Error).message}`));
    return c.json({ ok: true, waiting: true, switchId: w.switchId, seat: { ref: w.seat }, to: fields.runtime,
      ask: { id: w.askId, askedOf: w.askedOf, answerBy: w.answerBy },
      ...(w.warnings?.length ? { warnings: w.warnings } : {}),
      message: `Waiting on a person: the ${fields.runtime} successor asked a permission question (${w.askId}); it's ${askedPlace(w.askedOf)}. `
        + `The switch waits in the daemon up to an hour from its start for the person, then gives the successor its usual time to confirm, `
        + `and the seat moves when it confirms. Until the switch ends, messages and queue wakes to ${w.seat} are held, not typed. If the `
        + `question is still open at the hour, the switch stops, withdraws it, and the current occupant keeps the seat. `
        + `rig seat status ${w.seat} shows the switch and how it ended.` }, 202);
  }
  const result = first.result;
  if (result.ok) return c.json(result, "recoveryPending" in result && result.recoveryPending ? 202 : 200);
  return c.json(result, (RUNTIME_SWITCH_STATUS[result.code] ?? 409) as 400);
});

// The staged successor's confirmation: only its own reserved generation (the caller's X-OpenRig-Occupant-Generation).
seatRoutes.post("/set-runtime/:seatRef/confirm", async (c) => {
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const result = runtimeSwitchService(c).confirm({
    seatRef: c.req.param("seatRef")!, switchId: typeof body["switchId"] === "string" ? body["switchId"] : "",
    note: typeof body["note"] === "string" ? body["note"] : "", actorSession: transportSenderSession(c) ?? null,
    generation: c.req.header(OCCUPANT_GENERATION_HEADER) ?? null,
  });
  return result.ok ? c.json(result) : c.json(result, 409);
});

seatRoutes.post("/set-runtime/:seatRef/recover", async (c) => {
  const rigRepo = c.get("rigRepo" as never) as RigRepository;
  const status = new SeatStatusService({ rigRepo }).getStatus(c.req.param("seatRef")!);
  if (!status.ok) return c.json(status, status.code === "seat_ambiguous" ? 409 : status.code === "seat_ref_required" ? 400 : 404);
  const nodeId = rigRepo.getRig(status.status.rig_id)?.nodes.find((node) => node.logicalId === status.status.logical_id)?.id;
  if (!nodeId) return c.json({ ok: false, code: "seat_not_found", message: `No seat ${c.req.param("seatRef")}.` }, 404);
  const result = await runtimeSwitchService(c).recover(nodeId);
  return result.ok ? c.json(result) : c.json(result, 409);
});


// A separate checked route is intentional: an older daemon returns 404 instead of ignoring a new body field.
const handoverHandler = (checked: boolean) => async (c: Context) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  if (checked && (!body || typeof body !== "object" || Array.isArray(body) || typeof body["expectOccupant"] !== "string")) return c.json({ ok: false,
    code: "invalid_expect_occupant", noEffect: true, message: "A checked handover requires expectOccupant as a full generation UUID." }, 400);
  // Refuse misplaced expectations too: a caller must never mistake this route for a checked operation.
  if (!checked && "expectOccupant" in body) return c.json({ ok: false, code: "occupant_check_unavailable", noEffect: true,
    message: "Use the checked handover route to enforce expectOccupant." }, 409);
  const service = new SeatHandoverService(handoverDeps(c));
  const result = await service.handover({
    seatRef: c.req.param("seatRef")!,
    reason: typeof body["reason"] === "string" ? body["reason"] : null,
    source: typeof body["source"] === "string" ? body["source"] : null,
    operator: typeof body["operator"] === "string" ? body["operator"] : null,
    dryRun: body["dryRun"] === true,
    ...(checked && typeof body["expectOccupant"] === "string" ? { expectOccupant: body["expectOccupant"] } : {}),
  });

  if (result.ok) {
    return c.json("plan" in result ? result.plan : result.result);
  }

  if (result.code === "invalid_expect_occupant") return c.json(result, 400);
  if (result.code === "occupant_changed" || result.code === "occupant_check_unavailable") return c.json(result, 409);
  if (result.code === "missing_reason" || result.code === "invalid_source") {
    return c.json(result, 400);
  }
  if (result.code === "seat_ambiguous") {
    return c.json(result, 409);
  }
  if (result.code === "successor_creation_not_implemented" ||
    result.code === "source_not_supported") {
    return c.json(result, 501);
  }
  if (result.code === "tmux_probe_failed") {
    return c.json(result, 502);
  }
  if (result.code === "rename_committed_moves_pending" || result.code === "address_conflict" || result.code === "current_occupant_required" ||
    result.code === "discovered_not_active" ||
    result.code === "successor_tmux_absent" ||
    result.code === "successor_already_managed" ||
    result.code === "successor_is_current" ||
    result.code === "runtime_mismatch") {
    return c.json(result, 409);
  }
  if (result.code === "seat_ref_required") {
    return c.json(result, 400);
  }
  if (result.code === "handover_commit_failed" ||
    result.code === "successor_create_failed" ||
    result.code === "context_delivery_failed") {
    return c.json(result, 500);
  }
  return c.json(result, 404);
};
seatRoutes.post("/handover/:seatRef", handoverHandler(false));
seatRoutes.post("/handover/:seatRef/checked", handoverHandler(true));

// #2985 / #2861: adopt the running successor of a handover that failed after launching it, keeping its conversation.
const handoverRecoverHandler = (checked: boolean) => async (c: Context) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const service = new SeatHandoverService(handoverDeps(c));
  if (checked && (!body || typeof body !== "object" || Array.isArray(body))) return c.json({ ok: false,
    code: "invalid_expect_occupant", noEffect: true, message: "A checked recovery requires an object with expectOccupant." }, 400);
  if (checked && ("source" in body || body["dryRun"] === true)) return c.json({ ok: false,
    code: "invalid_options", noEffect: true, message: "Checked recovery takes no source and has no dry run." }, 400);
  if (checked && typeof body["expectOccupant"] !== "string") return c.json({ ok: false,
    code: "invalid_expect_occupant", noEffect: true, message: "A checked recovery requires expectOccupant as a full generation UUID." }, 400);
  if (!checked && "expectOccupant" in body) return c.json({ ok: false, code: "occupant_check_unavailable", noEffect: true,
    message: "Use the checked recovery route to enforce expectOccupant." }, 409);
  const result = await service.recover({
    ...(checked && typeof body["expectOccupant"] === "string" ? { expectOccupant: body["expectOccupant"] } : {}),
    seatRef: c.req.param("seatRef")!,
    reason: typeof body["reason"] === "string" ? body["reason"] : null,
    operator: typeof body["operator"] === "string" ? body["operator"] : null,
  });
  if (result.ok) return c.json("plan" in result ? result.plan : result.result);
  if (result.code === "invalid_expect_occupant") return c.json(result, 400);
  if (result.code === "missing_reason" || result.code === "seat_ref_required") return c.json(result, 400);
  if (result.code === "no_handover_to_recover" || result.code === "discovered_not_found") return c.json(result, 404);
  if (result.code === "recover_runtime_unsupported") return c.json(result, 501);
  if (result.code === "tmux_probe_failed") return c.json(result, 502);
  if (result.code === "handover_commit_failed") return c.json(result, 500);
  if (result.code === "seat_not_found") return c.json(result, 404);
  return c.json(result, 409);
};
seatRoutes.post("/handover/:seatRef/recover", handoverRecoverHandler(false));
seatRoutes.post("/handover/:seatRef/checked/recover", handoverRecoverHandler(true));

// S5 (OPR.0.5.4.7) — the seat-lifecycle verb surface: set-model / stop / clean.
// One service, one resolution path, one status mapping shared by all three verbs.
export function seatLifecycleService(c: { get(key: never): unknown }): SeatLifecycleService {
  const rigRepo = c.get("rigRepo" as never) as RigRepository;
  const queueRepo = c.get("queueRepo" as never) as import("../domain/queue-repository.js").QueueRepository | undefined;
  return new SeatLifecycleService({
    db: rigRepo.db,
    rigRepo,
    sessionRegistry: c.get("sessionRegistry" as never) as SessionRegistry,
    eventBus: c.get("eventBus" as never) as EventBus,
    tmuxAdapter: c.get("tmuxAdapter" as never) as TmuxAdapter,
    nodeLauncher: c.get("nodeLauncher" as never) as import("../domain/node-launcher.js").NodeLauncher,
    startupOrchestrator: (c.get("startupOrchestrator" as never) as import("../domain/startup-orchestrator.js").StartupOrchestrator | undefined) ?? undefined,
    inspectStartupActions: (rigId, nodeId) => (c.get("podInstantiator" as never) as import("../domain/rigspec-instantiator.js").PodRigInstantiator).inspectStartupActions(rigId, nodeId),
    armContinuity: (c.get("armSeatContinuity" as never) as import("../domain/seat-lifecycle-service.js").SeatLifecycleDeps["armContinuity"]) ?? undefined,
    runtimeAdapters: (c.get("runtimeAdapters" as never) as Record<string, import("../domain/runtime-adapter.js").RuntimeAdapter> | undefined) ?? undefined,
    occupantInvalidator: (c.get("occupantInvalidator" as never) as import("../domain/occupant-invalidator.js").OccupantInvalidator | undefined) ?? undefined,
    activityOracle: (c.get("seatActivityService" as never) as import("../domain/seat-activity-service.js").SeatActivityService | undefined) ?? undefined,
    transcripts: (() => {
      const store = c.get("contextUsageStore" as never) as ContextUsageStore | undefined;
      return store ? { readSidecar: store.readSidecar.bind(store),
        readCodexTranscriptPathForSession: store.readObservedCodexTranscriptPathForSession.bind(store) } : undefined;
    })(),
    piRecords: (c.get("currentModelReader" as never) as import("../domain/model-divergence/current-model-reader.js").CurrentModelReader | undefined) ?? undefined,
    humanRegistry: queueRepo ? () => queueRepo.humanRegistry() : undefined,
    hookBridge: (c.get("hookBridge" as never) as import("../domain/hook-bridge.js").HookBridge | undefined) ?? undefined,
  });
}

function seatLifecycleStatus(code: string): 400 | 404 | 409 | 422 | 500 | 502 {
  if (code === "seat_ref_required" || code === "missing_model" || code === "missing_reason" || code === "fresh_required"
    || code === "missing_effort" || code === "invalid_effort" || code === "invalid_policy" || code === "invalid_statusline_throttle"
    || code === "missing_cwd" || code === "invalid_cwd" || code === "invalid_launch_wrapper" || code === "invalid_expectation" || code === "invalid_stop_precondition"
    || code === "missing_permissions_to" || code === "permissions_to_not_a_person"
    || code === "missing_home" || code === "invalid_home" || code === "missing_expectation" || code === "invalid_operation_id"
    || code === "plan_required" || code === "missing_env" || code === "invalid_env" || code === "missing_auto_start" || code === "invalid_value") return 400;
  if (code === "seat_not_found") return 404;
  if (code === "tmux_probe_failed" || code === "scope_stop_failed") return 502;
  // #3253: a seat whose process limit can't be applied; only an unverified check may pass on retry (409).
  if (code === "process_limits_unsupported" || code === "process_limits_setup" || code === "process_limits_invalid") return 422;
  if (code === "launch_unavailable" || code === "runtime_adapter_missing" || code === "launch_failed" || code === "startup_failed"
    || code === "effort_unavailable" || code === "statusline_throttle_unavailable" || code === "cwd_check_failed" || code === "cwd_persistence_failed"
    || code === "permissions_to_unavailable" || code === "runtime_home_unavailable" || code === "launch_wrapper_persistence_failed"
    || code === "env_unavailable" || code === "auto_start_unavailable") return 500;
  // seat_ambiguous / session_live / session_not_live / no_session / claimed_session /
  // nothing_to_clean / env_expectation_conflict — state conflicts, not client syntax errors.
  return 409;
}

seatRoutes.post("/set-terminal-policy/:seatRef", async c => {
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const actor = transportSenderSession(c) ?? (typeof body.operator === "string" ? body.operator : "");
  if (body.rigDefault !== undefined && typeof body.rigDefault !== "boolean") return c.json({ error: "rigDefault must be boolean" }, 400);
  const result = seatLifecycleService(c).setTerminalPolicy({ seatRef: c.req.param("seatRef"),
    preset: body.preset, helpers: body.helpers, exceptions: body.exceptions,
    reason: typeof body.reason === "string" ? body.reason : "", actor, rigDefault: body.rigDefault === true });
  return c.json(result, result.ok ? 200 : result.code === "invalid_terminal_policy" || result.code === "actor_required" ? 400 : seatLifecycleStatus(result.code));
});

function settingTarget(c: Context) {
  const nodeId = c.req.param("nodeId");
  return nodeId !== undefined ? { nodeId } : { seatRef: c.req.param("seatRef")! };
}

const setPermissionsHandler = async (c: Context) => {
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const actor = transportSenderSession(c) ?? (typeof body?.operator === "string" ? body.operator.trim() : undefined);
  if (!actor) return c.json({ error: "Sender identity is required; pass --operator <address> when running outside a managed seat." }, 400);
  if (!body || Array.isArray(body)) return c.json({ error: "mode is required" }, 400);
  // autoMode: null clears the seat's block.
  const given = [body.mode, body.rules, body.autoMode, body.codexPermissions, body.codexProfile].filter(value => value !== undefined).length;
  if (given === 0) return c.json({ error: "mode is required" }, 400);
  if (given > 1) return c.json({ error: "Choose exactly one of mode, rules, autoMode, codexPermissions or codexProfile" }, 400);
  if (body.mode !== undefined && typeof body.mode !== "string") return c.json({ error: "mode must be a string" }, 400);
  if (body.codexProfile !== undefined && typeof body.codexProfile !== "string") return c.json({ error: "codexProfile must be a string" }, 400);
  if (typeof body.reason !== "string") return c.json({ error: "reason is required" }, 400);
  const choice = typeof body.mode === "string" ? { mode: body.mode } : body.rules !== undefined ? { rules: body.rules }
    : body.autoMode !== undefined ? { autoMode: body.autoMode }
    : body.codexPermissions !== undefined ? { codexPermissions: body.codexPermissions } : { codexProfile: body.codexProfile as string };
  const result = await seatLifecycleService(c).setPermissions({
    ...settingTarget(c), ...choice, reason: body.reason, actor,
  });
  return c.json(result, result.ok ? 200 : seatLifecycleStatus(result.code));
};
seatRoutes.post("/set-permissions/:seatRef", setPermissionsHandler);

// #4420 `rig seat move-work`: move a seat's open queue rows and eligible recipient watchdog jobs to a differently named seat on this daemon.
// A dry run reads only; an apply needs the move id the CLI minted, and a retry with that id works on the accepted manifest only.
seatRoutes.post("/move-work", async (c) => {
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const actor = transportSenderSession(c) ?? (typeof body?.operator === "string" ? body.operator.trim() : undefined);
  if (!actor) return c.json({ ok: false, code: "actor_required", message: "Sender identity is required; pass --operator <address> when running outside a managed seat." }, 400);
  if (typeof body.source !== "string" || typeof body.destination !== "string") {
    return c.json({ ok: false, code: "seats_required", message: "source and destination are required" }, 400);
  }
  // A control that isn't true or false is refused, not read as false: that would run an apply or a lenient move.
  for (const control of ["dryRun", "strict"] as const) {
    if (body[control] !== undefined && typeof body[control] !== "boolean") {
      return c.json({ ok: false, code: "invalid_request", message: `${control} must be true or false` }, 400);
    }
  }
  const queueRepo = c.get("queueRepo" as never) as import("../domain/queue-repository.js").QueueRepository | undefined;
  if (!queueRepo) return c.json({ ok: false, code: "queue_unavailable", message: "the queue isn't available on this daemon" }, 503);
  const plan = body.plan as { sourceNodeId?: unknown; destinationNodeId?: unknown; members?: unknown; jobs?: unknown } | undefined;
  if (plan !== undefined && (typeof plan !== "object" || plan === null || typeof plan.sourceNodeId !== "string"
    || typeof plan.destinationNodeId !== "string" || !Array.isArray(plan.members) || (plan.jobs !== undefined && !Array.isArray(plan.jobs)))) {
    return c.json({ ok: false, code: "invalid_plan", message: "plan must be a dry run's sourceNodeId, destinationNodeId, members, and optional jobs" }, 400);
  }
  const lifecycle = seatLifecycleService(c);
  const { SeatMoveWorkService } = await import("../domain/seat-move-work.js");
  const registry = c.get("sessionRegistry" as never) as SessionRegistry | undefined;
  const service = new SeatMoveWorkService({ db: queueRepo.db, queueRepo, resolveSeat: (ref) => lifecycle.resolveSeatForMove(ref),
    ...(registry ? { admitAddress: (nodeId: string, sessionName: string) => registry.assertAddressAvailable(nodeId, sessionName, true) } : {}) });
  const result = service.run({
    source: body.source, destination: body.destination, actor,
    reason: typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : "seat move",
    dryRun: body.dryRun === true,
    ...(typeof body.moveId === "string" ? { moveId: body.moveId } : {}),
    ...(plan !== undefined ? { plan: plan as import("../domain/seat-move-work.js").SeatMovePlan } : {}),
    strict: body.strict === true,
  });
  if (result.ok) return c.json(result, 200);
  const status = result.code === "seat_not_found" ? 404
    : result.code === "move_id_reused" || result.code === "plan_changed" || result.code === "plan_seats_mismatch"
      || result.code === "seat_address_conflict" || result.code === "rename_committed_moves_pending" ? 409 : 400;
  return c.json(result, status);
});
seatRoutes.post("/set-permissions/node/:nodeId", setPermissionsHandler);

// `rig policy apply <name> --seat`: re-point an existing seat's stored permission_policy; the running process is unchanged.
const setPolicyHandler = async (c: Context) => {
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const actor = transportSenderSession(c) ?? (typeof body?.operator === "string" ? body.operator.trim() : undefined);
  if (!actor) return c.json({ error: "Sender identity is required; pass --operator <address> when running outside a managed seat." }, 400);
  if (!body || Array.isArray(body) || typeof body.ref !== "string") return c.json({ error: "ref is required" }, 400);
  const result = await seatLifecycleService(c).setPolicy({
    ...settingTarget(c), ref: body.ref, reason: typeof body.reason === "string" ? body.reason : "", actor,
  });
  return c.json(result, result.ok ? 200 : seatLifecycleStatus(result.code));
};
seatRoutes.post("/set-policy/:seatRef", setPolicyHandler);
seatRoutes.post("/set-policy/node/:nodeId", setPolicyHandler);

// Save (or, with clear: true, remove) one seat's model id, as set-effort does for its effort choice.
const setModelHandler = async (c: Context) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const clear = body["clear"] === true;
  if (clear && body["model"] !== undefined) return c.json({ ok: false, code: "invalid_model", message: "Pass a model or clear, not both." }, 400);
  const result = await seatLifecycleService(c).setModel({
    ...settingTarget(c),
    model: clear ? null : typeof body["model"] === "string" ? body["model"] : "",
    reason: typeof body["reason"] === "string" ? body["reason"] : "",
    operator: transportSenderSession(c) ?? (typeof body["operator"] === "string" ? body["operator"] : null),
  });
  if (result.ok) return c.json(result);
  return c.json(result, seatLifecycleStatus(result.code));
};
seatRoutes.post("/set-model/:seatRef", setModelHandler);
seatRoutes.post("/set-model/node/:nodeId", setModelHandler);

seatRoutes.post("/set-startup-text/:seatRef", async c => {
  const value: unknown = await c.req.json().catch(() => null);
  const body = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const result = await seatLifecycleService(c).setStartupText({ seatRef: c.req.param("seatRef"), inspect: body.inspect === true, clearOverride: body.clearOverride === true, overrideIndex: body.overrideIndex, layer: body.layer,
    recipeIndex: body.recipeIndex, contextIndex: body.contextIndex, value: body.value, expectedRevision: body.expectedRevision });
  return c.json(result, result.ok ? 200 : result.code === "invalid_startup_text" ? 400 : result.code === "seat_not_found" ? 404 : 409);
});

const modelCatalogHandler = (c: Context) => {
  const result = seatLifecycleService(c).modelCatalog(settingTarget(c));
  return c.json(result, result.ok ? 200 : seatLifecycleStatus(result.code));
};
seatRoutes.get("/model-catalog/:seatRef", modelCatalogHandler);
seatRoutes.get("/model-catalog/node/:nodeId", modelCatalogHandler);

seatRoutes.post("/set-cwd/:seatRef", async (c) => {
  const value: unknown = await c.req.json().catch(() => null);
  const body = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const result = await seatLifecycleService(c).setCwd({
    seatRef: c.req.param("seatRef"),
    cwd: typeof body.cwd === "string" ? body.cwd : "",
    reason: typeof body.reason === "string" ? body.reason : "",
    operator: transportSenderSession(c) ?? (typeof body.operator === "string" ? body.operator : null),
    ...(Object.prototype.hasOwnProperty.call(body, "expectedNodeId") ? { expectedNodeId: body.expectedNodeId } : {}),
    ...(Object.prototype.hasOwnProperty.call(body, "expectedCwd") ? { expectedCwd: body.expectedCwd } : {}),
  });
  return c.json(result, result.ok ? 200 : seatLifecycleStatus(result.code));
});

const setLaunchWrapperHandler = async (c: Context) => {
  const value: unknown = await c.req.json().catch(() => null);
  const body = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const result = await seatLifecycleService(c).setLaunchWrapper({
    ...settingTarget(c),
    argv: body.clear === true ? [] : body.wrapper !== undefined ? body.wrapper : body.argv,
    reason: typeof body.reason === "string" ? body.reason : "",
    operator: transportSenderSession(c) ?? (typeof body.operator === "string" ? body.operator : null),
  });
  return c.json(result, result.ok ? 200 : seatLifecycleStatus(result.code));
};
seatRoutes.post("/set-launch-wrapper/:seatRef", setLaunchWrapperHandler);
seatRoutes.post("/set-launch-wrapper/node/:nodeId", setLaunchWrapperHandler);

// A seat's runtime home and what a recording is made against; read only.
seatRoutes.get("/runtime-home/:seatRef", (c) => {
  const result = seatLifecycleService(c).runtimeHome(c.req.param("seatRef"));
  return c.json(result, result.ok ? 200 : seatLifecycleStatus(result.code));
});

// Record an operator-selected runtime home for a seat's next launch. Every expectation is required and passed through
// as sent (null for none), so a stale read is a conflict, never a guess.
seatRoutes.post("/record-runtime-home/:seatRef", async (c) => {
  const value: unknown = await c.req.json().catch(() => null);
  const body = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const result = seatLifecycleService(c).recordRuntimeHome({
    seatRef: c.req.param("seatRef"),
    home: body.home,
    expectedOccupant: body.expectedOccupant,
    expectedOriginal: body.expectedOriginal,
    expectedRevision: body.expectedRevision,
    operationId: body.operationId,
    reason: typeof body.reason === "string" ? body.reason : "",
    operator: transportSenderSession(c) ?? (typeof body.operator === "string" ? body.operator : null),
  });
  return c.json(result, result.ok ? 200 : seatLifecycleStatus(result.code));
});

// OPR.0.7.0.7 — save (or, with clear: true, remove) one seat's effort choice for its next
// managed continuation. A distinct route fails closed against daemons without it.
const setEffortHandler = async (c: Context) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const clear = body["clear"] === true;
  if (clear && body["effort"] !== undefined) return c.json({ ok: false, code: "invalid_effort", message: "Pass an effort level or clear, not both." }, 400);
  const result = await seatLifecycleService(c).setEffort({
    ...settingTarget(c),
    effort: clear ? null : typeof body["effort"] === "string" ? body["effort"] : "",
    reason: typeof body["reason"] === "string" ? body["reason"] : "",
    operator: transportSenderSession(c) ?? (typeof body["operator"] === "string" ? body["operator"] : null),
  });
  if (result.ok) return c.json(result);
  return c.json(result, seatLifecycleStatus(result.code));
};
seatRoutes.post("/set-effort/:seatRef", setEffortHandler);
seatRoutes.post("/set-effort/node/:nodeId", setEffortHandler);

// #3416 (3): save (or, with clear: true, remove) a Claude seat's status line throttle for its next launch.
const setStatuslineThrottleHandler = async (c: Context) => {
  // A body that isn't a JSON object (null, an array, a number) reads as an empty one: the check below answers 400.
  const parsed: unknown = await c.req.json().catch(() => ({}));
  const body: Record<string, unknown> = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? parsed as Record<string, unknown> : {};
  const clear = body["clear"] === true;
  if (clear === (body["seconds"] !== undefined)) {
    return c.json({ ok: false, code: "invalid_statusline_throttle", message: "Pass seconds or clear, exactly one." }, 400);
  }
  const result = seatLifecycleService(c).setStatuslineThrottle({
    ...settingTarget(c),
    seconds: clear ? null : typeof body["seconds"] === "number" ? body["seconds"] : Number.NaN,
    reason: typeof body["reason"] === "string" ? body["reason"] : "",
    operator: transportSenderSession(c) ?? (typeof body["operator"] === "string" ? body["operator"] : null),
  });
  if (result.ok) return c.json(result);
  return c.json(result, seatLifecycleStatus(result.code));
};
seatRoutes.post("/set-statusline-throttle/:seatRef", setStatuslineThrottleHandler);
seatRoutes.post("/set-statusline-throttle/node/:nodeId", setStatuslineThrottleHandler);

// #4273: save KEY=VALUE assignments in (and remove names from) one seat's launch environment for its next launch.
// A distinct route fails closed against daemons without it.
// #5036: the compare-and-set expectations live on their own /set-env-cas route, so a daemon older than the feature
// answers 404 instead of silently applying a conditional write unconditionally.
const setEnvHandler = async (c: Context, mode: { cas: boolean }) => {
  const parsed: unknown = await c.req.json().catch(() => ({}));
  const body: Record<string, unknown> = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? parsed as Record<string, unknown> : {};
  const list = (value: unknown): string[] | null =>
    value === undefined ? [] : Array.isArray(value) && value.every(entry => typeof entry === "string") ? value : null;
  const assignments = list(body["set"]);
  const unset = list(body["unset"]);
  const expect = list(body["expect"]);
  const expectAbsent = list(body["expectAbsent"]);
  if (!assignments || !unset || !expect || !expectAbsent) return c.json({ ok: false, code: "invalid_env", message: "set, unset, expect and expectAbsent must be lists of strings." }, 400);
  if (!mode.cas && (body["expect"] !== undefined || body["expectAbsent"] !== undefined)) {
    // why: never let a conditional payload fall through the unconditional endpoint on a daemon that knows nothing of CAS
    return c.json({ ok: false, code: "invalid_expectation", message: "Compare-and-set expectations require the /set-env-cas endpoint; this /set-env endpoint applies writes unconditionally." }, 400);
  }
  const result = await seatLifecycleService(c).setEnv({
    ...settingTarget(c),
    assignments,
    unset,
    ...(mode.cas ? { expect, expectAbsent } : {}),
    reason: typeof body["reason"] === "string" ? body["reason"] : "",
    operator: transportSenderSession(c) ?? (typeof body["operator"] === "string" ? body["operator"] : null),
  });
  if (result.ok) return c.json(result);
  return c.json(result, seatLifecycleStatus(result.code));
};
seatRoutes.post("/set-env/:seatRef", c => setEnvHandler(c, { cas: false }));
seatRoutes.post("/set-env/node/:nodeId", c => setEnvHandler(c, { cas: false }));
seatRoutes.post("/set-env-cas/:seatRef", c => setEnvHandler(c, { cas: true }));
seatRoutes.post("/set-env-cas/node/:nodeId", c => setEnvHandler(c, { cas: true }));

// #5069: save one seat's cold_start, keep_alive or both. It launches nothing.
const setAutoStartHandler = async (c: Context) => {
  const parsed: unknown = await c.req.json().catch(() => ({}));
  const body: Record<string, unknown> = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? parsed as Record<string, unknown> : {};
  const result = await seatLifecycleService(c).setAutoStart({
    ...settingTarget(c),
    coldStart: body["coldStart"],
    keepAlive: body["keepAlive"],
    reason: typeof body["reason"] === "string" ? body["reason"] : "",
    operator: transportSenderSession(c) ?? (typeof body["operator"] === "string" ? body["operator"] : null),
  });
  if (result.ok) return c.json(result);
  return c.json(result, seatLifecycleStatus(result.code));
};
seatRoutes.post("/set-auto-start/:seatRef", setAutoStartHandler);
seatRoutes.post("/set-auto-start/node/:nodeId", setAutoStartHandler);

// Choose (or, with clear: true, remove) the registered person who answers this seat's runner permission requests.
// Audited; like set-permissions, the actor is required.
seatRoutes.post("/set-permissions-to/:seatRef", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const actor = transportSenderSession(c) ?? (typeof body["operator"] === "string" ? body["operator"].trim() : "");
  if (!actor) return c.json({ error: "Sender identity is required; pass --operator <address> when running outside a managed seat." }, 400);
  const clear = body["clear"] === true;
  const deny = body["deny"] === true;
  if ([clear, deny, body["to"] !== undefined].filter(Boolean).length > 1) {
    return c.json({ ok: false, code: "missing_permissions_to", message: "Pass one of a person, clear or deny." }, 400);
  }
  const result = seatLifecycleService(c).setPermissionsTo({
    seatRef: c.req.param("seatRef"),
    to: deny ? PERMISSIONS_DENY : clear ? null : typeof body["to"] === "string" ? body["to"] : "",
    reason: typeof body["reason"] === "string" ? body["reason"] : "",
    operator: actor,
  });
  if (result.ok) return c.json(result);
  return c.json(result, seatLifecycleStatus(result.code));
});

// OPR.0.7.0.7 — read one seat's effort four ways: requested, saved, emitted at launch, observed natively.
seatRoutes.get("/effort/:seatRef", async (c) => {
  const result = await seatLifecycleService(c).effortReport(c.req.param("seatRef")!);
  if (result.ok) return c.json(result);
  return c.json(result, seatLifecycleStatus(result.code));
});

// A distinct route fails closed against older daemons that do not support previews.
seatRoutes.post("/launch-plan/:seatRef", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const result = await seatLifecycleService(c).planFresh({
    seatRef: c.req.param("seatRef")!, fresh: body["fresh"] === true, stop: body["stop"] === true,
  });
  return result.ok ? c.json(result) : c.json(result, seatLifecycleStatus(result.code));
});

seatRoutes.post("/launch/:seatRef", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const result = await seatLifecycleService(c).launchFresh({
    seatRef: c.req.param("seatRef")!,
    fresh: body["fresh"] === true,
    reason: typeof body["reason"] === "string" ? body["reason"] : "",
    stop: body["stop"] === true,
    operator: typeof body["operator"] === "string" ? body["operator"] : null,
    recap: body["recap"] === true,
  });
  if (result.ok) return c.json(result);
  return c.json(result, seatLifecycleStatus(result.code));
});

// OPR.0.7.0.5 — in-place restart. A refusal (nothing was stopped) is an error status; once a restart ran,
// the reply is 200 and its `outcome` says what happened, so a not-started/incomplete/unknown result is
// reported, never retried by the transport.
seatRoutes.post("/restart-plan/:seatRef", async (c) => {
  const result = await seatLifecycleService(c).restartInPlace({ seatRef: c.req.param("seatRef")!, plan: true });
  return result.ok ? c.json(result) : c.json(result, seatLifecycleStatus(result.code));
});

seatRoutes.post("/restart/:seatRef", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const result = await seatLifecycleService(c).restartInPlace({
    seatRef: c.req.param("seatRef")!,
    reason: typeof body["reason"] === "string" ? body["reason"] : "",
    operator: typeof body["operator"] === "string" ? body["operator"] : null,
    // #3766, a Claude seat: the fingerprint of the plan the caller showed, and --restart-anyway. Codex seats ignore both.
    fingerprint: typeof body["fingerprint"] === "string" ? body["fingerprint"] : null,
    restartAnyway: body["restartAnyway"] === true,
  });
  return result.ok ? c.json(result) : c.json(result, seatLifecycleStatus(result.code));
});

seatRoutes.post("/restart-verify/:seatRef", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const result = await seatLifecycleService(c).verifyRestartInPlace({
    seatRef: c.req.param("seatRef")!,
    expectAccount: typeof body["expectAccount"] === "string" ? body["expectAccount"] : null,
  });
  return result.ok ? c.json(result) : c.json(result, seatLifecycleStatus(result.code));
});

// #3766 fleet form: plan this daemon's Claude seats in bulk, apply one digest, follow the run, cancel it. Each seat is
// restarted exactly as /restart restarts it (pinned to its node, its plan's fingerprint, under its lifecycle lease).
export function fleetDeps(c: { get(key: never): unknown }): FleetDeps {
  const lifecycle = seatLifecycleService(c);
  const transport = c.get("sessionTransport" as never) as SessionTransport | undefined;
  return {
    db: (c.get("rigRepo" as never) as RigRepository).db,
    hostId: getSelfHostId() ?? LOCAL_HOST_ID,
    restartInPlace: (input) => lifecycle.restartInPlace(input),
    verifyRestartInPlace: (input) => lifecycle.verifyRestartInPlace(input),
    ...(transport ? { readiness: async (sessionName: string, opts: { paneOnly: boolean; signal?: AbortSignal }) => {
      // The send-readiness reading `rig send --wait-for-idle` uses, without allowDraft: one observation, no lease.
      const readPane = () => transport.waitUntilIdle(sessionName, 5_000, opts.signal,
        { singleObservation: true, ...(opts.paneOnly ? { readinessFromPaneOnly: true as const } : {}) });
      const read = await readPane();
      if (!read.ok) return { state: read.activity.state, detail: read.error,
        ...(read.activity.reason === "no_observation_in_time" ? { timedOut: true as const } : {}) };
      // Under the lease, idle also needs the input box itself to read empty: the pane can read idle from its mode footer
      // with a draft in the box above it. Then the pane once more: a prompt submitted between the two readings leaves an
      // empty box while its turn runs, and that turn shows in the pane's frame or in its fresh runtime hook.
      if (opts.paneOnly) {
        const box = await transport.claudeComposerEmpty(sessionName);
        if (!box.empty) return { state: "draft", detail: box.detail, ...(box.unrecordedVersion ? { unrecordedVersion: box.unrecordedVersion } : {}) };
        const again = await readPane();
        if (!again.ok) return { state: again.activity.state, detail: again.error };
      }
      return { state: "idle", detail: "idle" };
    } } : {}),
  };
}

function fleetRequest(body: Record<string, unknown>): FleetPlanRequest | FleetRefusal {
  const rigs = Array.isArray(body["rigs"]) ? body["rigs"].filter((r): r is string => typeof r === "string") : [];
  // Absent or null means no wait; any other value that isn't a number is refused, never read as no wait (the domain checks
  // a number is a whole one above 0).
  const wait = body["waitForIdle"];
  if (wait !== undefined && wait !== null && typeof wait !== "number") {
    return { ok: false, code: "invalid_wait", message: "--wait-for-idle takes a whole number of seconds above 0." };
  }
  return {
    rigs,
    allRigs: body["allRigs"] === true,
    runtime: typeof body["runtime"] === "string" ? body["runtime"] : null,
    caller: typeof body["caller"] === "string" ? body["caller"] : null,
    waitForIdle: typeof wait === "number" ? wait : null,
  };
}

function fleetStatus(code: FleetRefusal["code"]): 400 | 404 | 409 {
  return code === "unknown_rig" || code === "unknown_run" ? 404 : code === "rig_ambiguous" || code === "nothing_to_cancel" ? 409 : 400;
}

seatRoutes.post("/restart-fleet-plan", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const request = fleetRequest(body);
  if ("ok" in request) return c.json(request, fleetStatus(request.code));
  const result = await planFleet(fleetDeps(c), request);
  return result.ok ? c.json(result) : c.json(result, fleetStatus(result.code));
});

// The apply returns at once with the run's handle (answer 2); the run goes on in the daemon whatever happens to the
// request. A second accepted run waits its turn; a request for a run already accepted follows it.
seatRoutes.post("/restart-fleet", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const request = fleetRequest(body);
  if ("ok" in request) return c.json(request, fleetStatus(request.code));
  const result = fleetRuns.accept(fleetDeps(c), {
    ...request,
    digest: typeof body["digest"] === "string" ? body["digest"] : "",
    reason: typeof body["reason"] === "string" ? body["reason"] : "",
    operator: typeof body["operator"] === "string" ? body["operator"] : null,
  });
  return result.ok ? c.json(result, result.following ? 200 : 202) : c.json(result, fleetStatus(result.code));
});

// Read-only: the run, its current step and each seat's result so far; after a daemon restart, what the seats' own
// restart journals still show, and what can't be known.
seatRoutes.get("/restart-fleet/:handle", (c) => {
  const handle = c.req.param("handle")!;
  const run = fleetRuns.view(handle) ?? reconstructFleetRun((c.get("rigRepo" as never) as RigRepository).db, handle);
  return run ? c.json({ ok: true, run })
    : c.json({ ok: false, code: "unknown_run", message: `This daemon holds no run ${handle}, and no seat's restart journal names it. If the daemon restarted since, or the run is older than the last ones it keeps, the results of seats that weren't restarted aren't known.` }, 404);
});

seatRoutes.post("/restart-fleet-cancel", async (c) => {
  // No handle cancels the active run, so only a readable object that leaves it out means that. A body that isn't one,
  // or a handle that isn't a non-empty string, is refused rather than read as no handle.
  const body: unknown = await c.req.json().catch(() => undefined);
  const handle = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>)["handle"] : null;
  if (handle === null || (handle !== undefined && (typeof handle !== "string" || !handle.trim()))) {
    return c.json({ ok: false, code: "invalid_handle", message: "Name the run to cancel by its handle (fleet-…), or send no handle to cancel the active run." }, 400);
  }
  const result = fleetRuns.cancel(handle ?? null);
  return result.ok ? c.json(result) : c.json(result, fleetStatus(result.code));
});

seatRoutes.post("/continue/:seatRef", async (c) => {
  const result = await seatLifecycleService(c).continueStartup(c.req.param("seatRef"));
  return c.json(result, result.ok ? 200 : 409);
});

seatRoutes.get("/stop-precondition/:seatRef", c => {
  const result = seatLifecycleService(c).stopPrecondition(c.req.param("seatRef")!);
  return "contract" in result ? c.json(result) : c.json(result, seatLifecycleStatus(result.code));
});

seatRoutes.post("/stop/:seatRef", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  // Record the transport sender, else the body's --operator (the CLI's documented contract).
  // Neither source may name an internal daemon actor, so a caller cannot forge reaper attribution.
  const sender = transportSenderSession(c);
  const claimed = sender ?? (typeof body["operator"] === "string" ? body["operator"] : null);
  const operator = claimed?.startsWith("daemon:") ? null : claimed;
  const result = await seatLifecycleService(c).stopSeat({
    seatRef: c.req.param("seatRef")!,
    reason: typeof body["reason"] === "string" ? body["reason"] : "",
    operator,
    ...(body["stopScopes"] === true ? { stopScopes: true } : {}),
    ...(Object.prototype.hasOwnProperty.call(body, "expected") ? { expected: body["expected"] } : {}),
  });
  if (result.ok) return c.json(result);
  return c.json(result, seatLifecycleStatus(result.code));
});

seatRoutes.post("/clean/:seatRef", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const result = await seatLifecycleService(c).cleanSeat({
    seatRef: c.req.param("seatRef")!,
    reason: typeof body["reason"] === "string" ? body["reason"] : "",
    operator: typeof body["operator"] === "string" ? body["operator"] : null,
  });
  if (result.ok) return c.json(result);
  return c.json(result, seatLifecycleStatus(result.code));
});

// OPR.0.4.3.26 — seat-recovery VIEW retarget. Points an attached tmux client at
// the seat's canonical session/window. VIEW-ONLY: it resolves the seat READ-ONLY
// (SeatStatusService) and only probes/switches via the tmux adapter (already in
// context). It does NOT construct SeatHandoverService / SessionRegistry writes /
// ClaimService and never routes through converge/reconcile — no routing,
// binding, session, transcript, or identity mutation is possible here.
seatRoutes.post("/switch-client/:seatRef", async (c) => {
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const rigRepo = c.get("rigRepo" as never) as RigRepository;
  const service = new SeatSwitchClientService({
    rigRepo,
    tmuxAdapter: c.get("tmuxAdapter" as never) as TmuxAdapter,
  });

  const rawWindow = body["toWindow"];
  const toWindow = typeof rawWindow === "number" && Number.isInteger(rawWindow) ? rawWindow : null;

  const result = await service.switchClient({
    seatRef: c.req.param("seatRef")!,
    client: typeof body["client"] === "string" && body["client"] !== "" ? body["client"] : null,
    toWindow,
  });

  if (result.ok) {
    return c.json(result.result);
  }

  if (result.code === "seat_ref_required") {
    return c.json(result, 400);
  }
  if (result.code === "seat_not_found" ||
    result.code === "client_not_found" ||
    result.code === "window_not_found") {
    return c.json(result, 404);
  }
  if (result.code === "seat_ambiguous" ||
    result.code === "missing_canonical_session" ||
    result.code === "session_not_found" ||
    result.code === "no_client" ||
    result.code === "ambiguous_client") {
    return c.json(result, 409);
  }
  // switch_failed / tmux_probe_failed — a tmux-layer failure, not a client error.
  return c.json(result, 502);
});
