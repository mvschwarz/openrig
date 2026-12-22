import { transportSenderSession } from "./require-sender-identity.js";
import { DeliveryGuardError } from "../domain/seat-delivery-guard.js";
import { Hono } from "hono";
import type { RigTeardownOrchestrator } from "../domain/rig-teardown.js";
import type { RigRepository } from "../domain/rig-repository.js";
import { RigNotFoundError } from "../domain/errors.js";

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

  // #2319: record who asked — the transport sender the CLI stamps from the acting seat's
  // environment, else the operator the request body named (the seat stop route's own contract).
  // Neither source may name an internal daemon actor, so a caller cannot forge reaper
  // attribution; such a claim records null. A stated identity, not an authenticated one.
  const sender = transportSenderSession(c);
  const claimed = sender ?? (typeof body["operator"] === "string" ? body["operator"] : null);
  const requester = claimed?.startsWith("daemon:") ? null : claimed;

  if (!rigId) {
    return c.json({ error: "rigId is required" }, 400);
  }

  try {
    const result = await teardownOrchestrator.teardown(rigId, {
      delete: deleteRig,
      force,
      snapshot,
      requester,
    });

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
    if (err instanceof DeliveryGuardError) throw err;
    if (err instanceof RigNotFoundError) {
      return c.json({ error: err.message }, 404);
    }
    return c.json({ error: (err as Error).message }, 500);
  }
});
