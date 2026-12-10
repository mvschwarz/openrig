import { Hono } from "hono";
import {
  HEALTH_SEVERITIES,
  HEALTH_STATUSES,
  type HealthScope,
} from "../domain/health-projection.js";
import type { HealthProjectionService } from "../domain/health-detectors.js";
import { turnResultsForHealth } from "../domain/recent-turn-results.js";
import type { SessionRegistry } from "../domain/session-registry.js";
import { getOpenRigHome } from "../openrig-compat.js";

const SCOPE_TYPES: HealthScope["type"][] = ["instance", "rig", "seat", "mission", "slice"];

export function healthRoutes(opts: { home?: string } = {}): Hono {
  const app = new Hono();

  app.get("/", async (c) => {
    const service = c.get("healthProjection" as never) as HealthProjectionService | undefined;
    if (!service) return c.json({ error: "health_projection_unavailable" }, 503);
    const scopeTypeRaw = c.req.query("scope_type");
    const scopeId = c.req.query("scope_id");
    if ((scopeTypeRaw === undefined) !== (scopeId === undefined)) {
      return c.json({ error: "scope_type and scope_id must be provided together" }, 400);
    }
    if (scopeTypeRaw !== undefined && !SCOPE_TYPES.includes(scopeTypeRaw as HealthScope["type"])) {
      return c.json({ error: `scope_type must be one of: ${SCOPE_TYPES.join(", ")}` }, 400);
    }
    const severity = c.req.query("severity");
    if (severity !== undefined && !HEALTH_SEVERITIES.includes(severity as never)) {
      return c.json({ error: `severity must be one of: ${HEALTH_SEVERITIES.join(", ")}` }, 400);
    }
    const status = c.req.query("status");
    if (status !== undefined && !HEALTH_STATUSES.includes(status as never)) {
      return c.json({ error: `status must be one of: ${HEALTH_STATUSES.join(", ")}` }, 400);
    }
    const limitRaw = c.req.query("limit");
    const limit = limitRaw === undefined ? 100 : Number(limitRaw);
    try {
      const projection = service.list({
        limit,
        scopeType: scopeTypeRaw as HealthScope["type"] | undefined,
        scopeId,
        severity: severity as (typeof HEALTH_SEVERITIES)[number] | undefined,
        status: status as (typeof HEALTH_STATUSES)[number] | undefined,
      });
      const registry = c.get("sessionRegistry" as never) as SessionRegistry | undefined;
      const includeTurnResults = scopeTypeRaw === undefined || scopeTypeRaw === "rig" || scopeTypeRaw === "seat"
        || scopeTypeRaw === "instance";
      let turnResults: ReturnType<typeof turnResultsForHealth> | undefined;
      if (registry && includeTurnResults
        && registry.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'seat_turn_results'").get()) {
        const scope = { type: scopeTypeRaw, id: scopeId, home: opts.home ?? getOpenRigHome(), limit: projection.limit };
        // A health read stays a pure read: owed notices are delivered by the report paths and the
        // queue's existing periodic sweep, never as a side effect of a TUI refresh.
        turnResults = turnResultsForHealth(registry, scope);
      }
      return c.json({ ...projection, ...(turnResults ? { turnResults } : {}) });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.get("/:findingId", (c) => {
    const service = c.get("healthProjection" as never) as HealthProjectionService | undefined;
    if (!service) return c.json({ error: "health_projection_unavailable" }, 503);
    const record = service.get(c.req.param("findingId"));
    return record ? c.json(record) : c.json({ error: "health_finding_not_found" }, 404);
  });

  return app;
}
