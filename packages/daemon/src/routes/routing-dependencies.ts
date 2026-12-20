// #5017: GET /api/routing-dependencies[?rigId=<id>] — what still depends on stopped seats (or, with rigId, on the
// seats `rig down` would stop). Read-only: it reads the queue database and writes nothing. `rig down` and `rig doctor`
// show it; neither waits on it to do its own work.
import { Hono } from "hono";
import type { QueueRepository } from "../domain/queue-repository.js";
import { routingDependencies } from "../domain/routing-dependencies.js";

export const routingDependenciesRoutes = new Hono();

routingDependenciesRoutes.get("/", (c) => {
  const repo = c.get("queueRepo" as never) as QueueRepository | undefined;
  if (!repo) return c.json({ error: "queue_unavailable" }, 503);
  const rigId = c.req.query("rigId");
  const deleting = c.req.query("delete") === "1" || c.req.query("delete") === "true";
  if (rigId !== undefined) {
    if (!rigId) return c.json({ error: "rigId is empty" }, 400);
    let rig: { archived_at: string | null } | undefined;
    try { rig = repo.db.prepare("SELECT archived_at FROM rigs WHERE id = ?").get(rigId) as { archived_at: string | null } | undefined; }
    catch { return c.json({ error: "rigs_unreadable" }, 500); }
    if (!rig) return c.json({ error: `No rig with id ${rigId}` }, 404);
    if (rig.archived_at) {
      return c.json({ scope: "rig", rigId, findings: [], unavailable: [`rig ${rigId} is archived; this report covers active rigs only`] });
    }
  }
  return c.json(routingDependencies(repo.db, rigId ? { rigId, ...(deleting ? { delete: true } : {}) } : {}));
});
