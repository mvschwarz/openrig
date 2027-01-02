import { DeliveryGuardError } from "../domain/seat-delivery-guard.js";
import { Hono } from "hono";
import type { RigTeardownOrchestrator, TeardownResult } from "../domain/rig-teardown.js";
import type { RigRepository } from "../domain/rig-repository.js";
import { RigNotFoundError } from "../domain/errors.js";
import { teamLifecyclePolicyResponse } from "./team-lifecycle-policy.js";

export const downRoutes = new Hono();

function getDeps(c: { get: (key: string) => unknown }) {
  return {
    teardownOrchestrator: c.get("teardownOrchestrator" as never) as RigTeardownOrchestrator,
  };
}

/**
 * POST /api/down — tear down a rig.
 * @param rigId - required rig identifier
 * @param delete - optional, remove rig record after stop
 * @param force - optional, kill sessions immediately
 * @param snapshot - optional, snapshot before teardown
 * @returns TeardownResult
 */
downRoutes.post("/", async (c) => {
  const { teardownOrchestrator } = getDeps(c);
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const rigId = typeof body["rigId"] === "string" ? body["rigId"] : "";
  const deleteRig = body["delete"] === true;
  const force = body["force"] === true;
  const snapshot = body["snapshot"] === true;

  if (!rigId) {
    return c.json({ error: "rigId is required" }, 400);
  }

  let stopped: TeardownResult | undefined;
  const policy = teamLifecyclePolicyResponse(c, "stop", rigId);
  if (policy) return policy;
  try {
    const result = await teardownOrchestrator.teardown(rigId, {
      delete: deleteRig,
      force,
      snapshot,
      ...(body["stopScopes"] === true ? { stopScopes: true } : {}),
    });
    stopped = result;

    // Determine HTTP status
    if (deleteRig && !result.deleted) {
      if (result.deleteBlocked) {
        return c.json(result, 409);
      }
      return c.json(result, 500);
    }

    // Include rig name + uniqueness in response for post-command handoff
    const rigRepo = c.get("rigRepo" as never) as RigRepository;
    const rig = rigRepo.getRig(rigId);
    const rigName = rig?.rig.name ?? null;
    let rigs = rigName ? rigRepo.findRigsByName(rigName) : [];
    if (rigName && rigs.length > 1) {
      // An archived rig of the same name counts only when no active one has it
      const activeRigs = rigRepo.findUnarchivedRigsByName(rigName);
      if (activeRigs.length > 0) rigs = activeRigs;
    }
    // rig up <name> must lead back to this rig
    const isUniqueName = rigs.length === 1 && rigs[0]!.id === rigId;
    const enriched = { ...result, rigName, isUniqueName };
    return c.json(enriched, 200);
  } catch (err) {
    if (body["stopScopes"] === true && stopped?.scopeStops?.length) {
      return c.json({ ...stopped, errors: [...stopped.errors, `Teardown response could not be completed: ${(err as Error).message}`] }, 500);
    }
    if (err instanceof DeliveryGuardError) throw err;
    if (err instanceof RigNotFoundError) {
      return c.json({ error: err.message }, 404);
    }
    return c.json({ error: (err as Error).message }, 500);
  }
});
