// #5017: GET /api/routing-dependencies[?rigId=<id>] — what still depends on stopped seats (or, with rigId, on the
// seats `rig down` would stop). Read-only, and off the daemon's own event loop: the read, rig lookup included, runs in a
// disposable child over one read-only snapshot (routing-dependencies-process.ts), and no routing query touches the
// daemon's own connection. The file the child reads is picked by cooperativeReadFile, which asks the daemon's connection
// two PRAGMAs (database_list, journal_mode) and says no-file for a memory or temporary database, an open transaction or a
// non-WAL file. `rig down` and `rig doctor` show the report; neither waits on it to do its own work.
import type Database from "better-sqlite3";
import { Hono } from "hono";
import { cooperativeReadFile } from "../domain/execution-candidate-reader.js";
import type { QueueRepository } from "../domain/queue-repository.js";
import { runRoutingWorker, type RoutingWorkerOutcome } from "../domain/routing-dependencies-process.js";

export interface RoutingDependenciesRouteDeps {
  /** Runs one read. Default: a worker child over the queue store's file. Tests inject an in-process reader. */
  run: (db: Database.Database, request: { rigId?: string; delete?: boolean }, signal: AbortSignal) => Promise<RoutingWorkerOutcome>;
}

export function createRoutingDependenciesRoutes(deps: RoutingDependenciesRouteDeps): Hono {
  const routes = new Hono();
  routes.get("/", async (c) => {
    const repo = c.get("queueRepo" as never) as QueueRepository | undefined;
    if (!repo) return c.json({ error: "queue_unavailable" }, 503);
    const rigId = c.req.query("rigId");
    if (rigId !== undefined && !rigId) return c.json({ error: "rigId is empty" }, 400);
    const deleting = c.req.query("delete") === "1" || c.req.query("delete") === "true";
    const request = rigId ? { rigId, ...(deleting ? { delete: true } : {}) } : {};
    const outcome = await deps.run(repo.db, request, c.req.raw.signal);
    if (outcome.kind === "not-found") return c.json({ error: `No rig with id ${rigId}` }, 404);
    if (outcome.kind === "unavailable") return c.json({ error: "routing_report_unavailable", why: outcome.why }, 503);
    return c.json(outcome.report);
  });
  return routes;
}

export const routingDependenciesRoutes = createRoutingDependenciesRoutes({
  // A null from the helper (no file the child could read a consistent snapshot of) is the empty name, which
  // runRoutingWorker already answers as "no-file" without a child or a slot.
  run: (db, request, signal) => runRoutingWorker(cooperativeReadFile(db) ?? "", request, signal),
});
