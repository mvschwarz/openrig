// Slice 13: the hook bridge's routes.
//
// - /seat/:seatRef reads and sets a seat's opt-in. The actor comes from the transport header, never the body; a terminal
//   with no seat identity is recorded as unattributed, as the typing guard records it.
// - The waiter's routes (arm, poll, ack, turn, expired) accept what the activity hooks accept, with their checks: the
//   install-wide hook token, or the seat's own activity grant, bound as the activity route binds it once the body has
//   arrived (revoked, a run's standing, its runtime, its seat and generation). A waiter must name the seat's current
//   occupant generation, so a replaced occupant's waiter is refused and exits.
// - On a seat with a launch fence (#3766: a Claude restarted in place keeps its occupant generation), a waiter must also
//   run under the seat's canonical Claude process: the daemon reads the waiter's nearest Claude from the pid it sends,
//   for each request, and compares pid and start time. While the fence is pending a waiter is told to try again; one
//   under another process, or naming no pid, is refused and exits.
import { Hono, type Context } from "hono";
import type { TmuxAdapter } from "../adapters/tmux.js";
import type { AgentActivityStore } from "../domain/agent-activity-store.js";
import { HOOK_BRIDGE_EXPIRE_MARGIN_SECONDS, HOOK_BRIDGE_TIMEOUT_SECONDS, HookBridgeError, UNATTRIBUTED_ACTOR, type HookBridge } from "../domain/hook-bridge.js";
import type { SessionRegistry } from "../domain/session-registry.js";
import { activityPrincipal, bindToGrant } from "./activity.js";
import { seatCommandRef } from "../domain/seat-status-service.js";
import { hookPidOf, launchFenceVerdict, observeHookClaude } from "../domain/claude-launch-fence.js";
import type { ClaudeLaunchedProcess, NativeProcessLister } from "../domain/native-process-lineage.js";
import { transportSenderSession } from "./require-sender-identity.js";
import { requestedSeat } from "./requested-seat.js";

export const hookBridgeRoutes = new Hono();

const bridgeOf = (c: Context) => c.get("hookBridge" as never) as HookBridge | undefined;
const guardOf = (c: Context) => (c.get("tmuxAdapter" as never) as TmuxAdapter | undefined)?.deliveryGuard;

function unavailable(c: Context) {
  return c.json({ ok: false, code: "hook_bridge_unavailable", error: "This daemon has no hook bridge." }, 503);
}

hookBridgeRoutes.get("/seat/:seatRef", (c) => {
  const bridge = bridgeOf(c);
  const guard = guardOf(c);
  if (!bridge || !guard) return unavailable(c);
  try {
    const target = guard.target(seatCommandRef(guard, requestedSeat(c, c.req.param("seatRef"))));
    return c.json({ ok: true, session: target.session, ...bridge.status(target.nodeId, target.occupant) });
  } catch (error) {
    return c.json({ ok: false, code: (error as { code?: string }).code ?? "guard_target_unknown", error: (error as Error).message }, 404);
  }
});

hookBridgeRoutes.post("/seat/:seatRef", async (c) => {
  const bridge = bridgeOf(c);
  const guard = guardOf(c);
  if (!bridge || !guard) return unavailable(c);
  const parsed = await c.req.json<unknown>().catch(() => null);
  const body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  const actor = transportSenderSession(c) ?? UNATTRIBUTED_ACTOR;
  if (typeof body.enabled !== "boolean") return c.json({ ok: false, code: "invalid_hook_bridge", error: "enabled must be true or false." }, 400);
  if (typeof body.reason !== "string" || !body.reason.trim()) return c.json({ ok: false, code: "hook_bridge_reason_required", error: "A reason is required." }, 400);
  try {
    const target = guard.target(seatCommandRef(guard, requestedSeat(c, c.req.param("seatRef"))));
    const preference = bridge.setPreference(target.nodeId, body.enabled, actor, body.reason);
    return c.json({ ok: true, session: target.session, preference,
      note: body.enabled ? "Takes effect when this seat is next launched or restored; until its waiter arms, delivery is typed as before."
        : "Off now: new messages are typed. A running occupant keeps its hooks until it is next launched; its waiter gets nothing." });
  } catch (error) {
    const code = error instanceof HookBridgeError ? error.code : (error as { code?: string }).code ?? "guard_target_unknown";
    return c.json({ ok: false, code, error: (error as Error).message }, error instanceof HookBridgeError ? 400 : 404);
  }
});

/** The waiter's seat: authenticated like an activity hook, and naming the seat's current occupant. `recheck` runs the same
 *  checks again (the grant read afresh, the occupant, the launch fence), synchronously: every route calls it right before
 *  its effect, since the route resumes after `await waiter(c)`. */
async function waiter(c: Context, pendingEvent?: "arm" | "prompt"): Promise<{ bridge: HookBridge; nodeId: string; sessionName: string; generation: string | null; body: Record<string, unknown>;
  recheck: () => Response | null } | Response> {
  const bridge = bridgeOf(c);
  const store = c.get("agentActivityStore" as never) as AgentActivityStore | undefined;
  const registry = c.get("sessionRegistry" as never) as SessionRegistry | undefined;
  const guard = guardOf(c);
  if (!bridge || !store || !registry || !guard) return unavailable(c);
  const principal = activityPrincipal(c, store, c.get("activityHookToken" as never) as string | undefined);
  if ("refused" in principal) return principal.refused;
  // A body that isn't a JSON object (null, an array, a number) names no seat: it's refused below, never a crash.
  const parsed = await c.req.json<unknown>().catch(() => null);
  const raw = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  const rememberPending = (nodeId: string, generation: string | null) => {
    if (!pendingEvent || !generation) return;
    const armId = typeof raw.armId === "string" ? raw.armId : null;
    // A retry is not a new hook firing. Legacy callers without an arm ID keep the conservative fallback.
    if (pendingEvent === "arm" && (raw.generationPending === true || !armId)) return;
    bridge.recordPendingEvent({ nodeId, generation, event: pendingEvent, armId: pendingEvent === "arm" ? armId : null });
  };
  // A fenced seat's waiter is tied to its process here, before the checks: the process read is the only wait. Only a
  // seat with a fence pays for it; its result is compared with the fence the checks read. A Claude started in the pane
  // without OpenRig, once the canonical process is gone, is published first, under the seat's lease.
  const hookPid = hookPidOf(raw);
  let observed: ClaudeLaunchedProcess | null | undefined;
  try {
    const nodeId = principal.grant?.nodeId ?? guard.target(typeof raw.sessionName === "string" ? raw.sessionName : "").nodeId;
    const fence = hookPid !== null ? registry.launchFence(nodeId) : null;
    if (hookPid !== null && fence) {
      const binding = registry.getBindingForNode(nodeId);
      const seen = await observeHookClaude({ hookPid, fence, paneTarget: binding?.tmuxPane ?? binding?.tmuxSession,
        tmux: c.get("tmuxAdapter" as never) as TmuxAdapter | undefined, listProcesses: c.get("listProcesses" as never) as NativeProcessLister | undefined });
      observed = seen.nearest;
      const relaunch = seen.relaunch;
      if (relaunch) await guard.exclusive(nodeId, () => registry.adoptRelaunchedClaude(nodeId, relaunch));
    }
  } catch { /* an unknown seat is refused below; an unread fence is read again there */ }
  // Synchronous: nothing is awaited between these checks and what the route does next.
  const authorize = (): Response | { nodeId: string; sessionName: string; generation: string | null; body: Record<string, unknown> } => {
    let body = raw;
    const grant = principal.grant;
    if (grant) {
      const bound = bindToGrant(c, store, grant, body, false,
        { retryAfterMs: 1000, onPending: () => rememberPending(grant.nodeId, grant.generation) });
      if ("refused" in bound) return bound.refused;
      body = bound.body;
    }
    const sessionName = typeof body.sessionName === "string" ? body.sessionName : "";
    let target;
    try { target = guard.target(sessionName); } catch { return c.json({ ok: false, code: "hook_bridge_seat_unknown", error: "This seat isn't known here." }, 404); }
    if ((principal.grant && principal.grant.nodeId !== target.nodeId) || (typeof body.nodeId === "string" && body.nodeId !== target.nodeId)) {
      return c.json({ ok: false, code: "hook_bridge_seat_mismatch", error: "This waiter speaks for another seat." }, 403);
    }
    let generation = typeof body.generation === "string" ? body.generation : null;
    try {
      const current = registry.currentOccupantTenure(target.nodeId)?.generationUuid ?? null;
      // The same native occupant registered again by a no-launch adoption (reconcile, bind, self-attach) is still the
      // seat's: its waiter speaks for the current occupant, as every other gate's continuation rule says. Only a launch
      // after its generation (a real replacement) leaves it stale, below.
      if (generation !== null && current !== null && generation !== current
        && registry.isOccupantGenerationRegistered(target.nodeId, generation)
        && registry.isOccupantContinuedByAdoption(target.nodeId, generation)) generation = current;
      if (generation !== current) {
        // Registration remains the current-occupant boundary; an unregistered reservation may retry.
        if (generation && !registry.isOccupantGenerationRegistered(target.nodeId, generation)) {
          rememberPending(target.nodeId, generation);
          return c.json({ ok: false, code: "hook_bridge_generation_pending", retryAfterMs: 1000,
            error: "This waiter's launch hasn't registered its occupant yet." }, 409);
        }
        // A registered generation against an UNKNOWN current one (null: a failed mint; a failed read throws) is
        // not a replacement: answer as an unreadable generation does, and the waiter keeps polling. Only a known different
        // generation stops it.
        if (current === null) {
          return c.json({ ok: false, code: "generation_resolver_error", error: "Occupant generation is unavailable." }, 503);
        }
        return c.json({ ok: false, code: "hook_bridge_stale_occupant", stop: true, error: "This waiter's occupant was replaced." }, 409);
      }
      // Here generation === current. Both null is the "no generation recorded" case only when the seat has no tenure at
      // all. On a seat WITH tenures whose current generation is unknown (a failed mint), a waiter that carries no
      // generation can't be matched to the occupant: it neither arms nor is delivered to. It gets the same answer an
      // unreadable generation gives (an arm attempt ends without arming; a poll keeps polling), not "replaced".
      if (current === null && registry.isOccupantGenerationUnknown(target.nodeId)) {
        return c.json({ ok: false, code: "generation_resolver_error", error: "Occupant generation is unavailable." }, 503);
      }
    } catch {
      return c.json({ ok: false, code: "generation_resolver_error", error: "Occupant generation is unavailable." }, 503);
    }
    const verdict = launchFenceVerdict(registry.launchFence(target.nodeId), hookPid, observed);
    if (!verdict.ok) {
      return c.json({ ok: false, code: `hook_bridge_${verdict.code}`, ...(verdict.retry ? { retryAfterMs: 1000 } : { stop: true }), error: verdict.message }, 409);
    }
    return { nodeId: target.nodeId, sessionName: target.session, generation, body };
  };
  const admitted = authorize();
  if (admitted instanceof Response) return admitted;
  const recheck = () => {
    const again = authorize();
    if (again instanceof Response) return again;
    // An adopt while this waited (the same process registered again) leaves the waiter its occupant's; a launch doesn't.
    let continued = again.generation === admitted.generation;
    if (!continued && again.generation !== null && admitted.generation !== null) {
      try { continued = registry.isSameOccupantByAdoption(again.nodeId, admitted.generation, again.generation); }
      catch {
        // Unread, not replaced: the waiter keeps polling.
        return c.json({ ok: false, code: "generation_resolver_error", retryAfterMs: 1000, error: "Occupant generation is unavailable." }, 503);
      }
    }
    return again.nodeId === admitted.nodeId && continued ? null
      : c.json({ ok: false, code: "hook_bridge_stale_occupant", stop: true, error: "This waiter's occupant was replaced." }, 409);
  };
  return { bridge, ...admitted, recheck };
}

hookBridgeRoutes.post("/arm", async (c) => {
  const w = await waiter(c, "arm");
  if (w instanceof Response) return w;
  const refused = w.recheck();
  if (refused) return refused;
  const pref = w.bridge.preference(w.nodeId);
  if (!pref?.desired) return c.json({ ok: true, stop: true, reason: "This seat isn't opted in to the hook bridge." });
  let pendingOrder: "latest" | "unobserved" | undefined;
  if (w.body.generationPending === true && w.generation !== null) {
    const order = w.bridge.resumePendingArm(w.nodeId, w.generation, typeof w.body.armId === "string" ? w.body.armId : null);
    if (order === "superseded" || (order === "unobserved" && pref.armedGeneration === w.generation)) {
      return c.json({ ok: true, stop: true, reason: "A newer hook event was reported for this occupant." });
    }
    pendingOrder = order;
  }
  const hookEvent = typeof w.body.hookEvent === "string" ? w.body.hookEvent : "unknown";
  const { armId } = w.bridge.arm({ nodeId: w.nodeId, sessionName: w.sessionName, generation: w.generation, hookEvent, pendingOrder,
    ...(typeof w.body.armId === "string" ? { armId: w.body.armId } : {}) });
  return c.json({ ok: true, armId, expireAfterSeconds: HOOK_BRIDGE_TIMEOUT_SECONDS - HOOK_BRIDGE_EXPIRE_MARGIN_SECONDS });
});

hookBridgeRoutes.post("/poll", async (c) => {
  const w = await waiter(c);
  if (w instanceof Response) return w;
  if (typeof w.body.armId !== "string") return c.json({ ok: false, code: "invalid_hook_bridge", error: "armId required." }, 400);
  // Under the seat's delivery lease: a typed send to the seat finishes before this poll can take what's queued behind it.
  // The waiter's checks run again once the lease is held, right before the claim.
  const answer = await w.bridge.pollUnderLease(w.nodeId, w.body.armId, w.recheck);
  if ("refused" in answer) return answer.refused;
  return c.json({ ok: true, ...answer });
});

hookBridgeRoutes.post("/ack", async (c) => {
  const w = await waiter(c);
  if (w instanceof Response) return w;
  const refused = w.recheck();
  if (refused) return refused;
  if (typeof w.body.armId !== "string" || typeof w.body.batchId !== "string") return c.json({ ok: false, code: "invalid_hook_bridge", error: "armId and batchId required." }, 400);
  const acked = w.bridge.ack(w.nodeId, w.sessionName, w.generation, w.body.armId, w.body.batchId);
  // The batch's occupant relation couldn't be read: nothing was recorded; the waiter acks again.
  if (acked.unread) return c.json({ ok: false, code: "generation_resolver_error", retryAfterMs: 1000, error: "Occupant generation is unavailable." }, 503);
  return c.json({ ok: true, ...acked });
});

hookBridgeRoutes.post("/turn", async (c) => {
  const w = await waiter(c, "prompt");
  if (w instanceof Response) return w;
  const refused = w.recheck();
  if (refused) return refused;
  w.bridge.turnStarted(w.nodeId, w.generation);
  return c.json({ ok: true });
});

hookBridgeRoutes.post("/expired", async (c) => {
  const w = await waiter(c);
  if (w instanceof Response) return w;
  const refused = w.recheck();
  if (refused) return refused;
  if (typeof w.body.armId !== "string") return c.json({ ok: false, code: "invalid_hook_bridge", error: "armId required." }, 400);
  w.bridge.expired(w.nodeId, w.sessionName, w.body.armId);
  return c.json({ ok: true });
});
