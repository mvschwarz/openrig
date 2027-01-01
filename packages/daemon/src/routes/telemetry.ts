// 51-08 A3 — the telemetry read surface over usage_samples (plan-lock rev-1).
// Serves the ONE projection (usage-series.ts) that also backs the CLI (PM
// decision 4) — facts only; thresholds and judgments live at the edge (the
// oversight detector). Option-A bar: no account identity in any response.
import { Hono } from "hono";
import type { Database } from "better-sqlite3";
import { queryUsageSeries, computeTopBurn, computeCostView } from "../domain/usage-series.js";
import { readTelemetryPage, TelemetryInputError, type TelemetrySource, type TelemetryStream } from "../domain/finite-telemetry.js";
import { timeBoundAdvisory } from "../domain/time-bound-advisory.js";
import { SQL_LIMIT_BOUND } from "./query-limit.js";
import { readRigOverhead, OverheadInputError, TranscriptTurnCache } from "../domain/coordination-overhead-reader.js";

export interface TelemetryRouteDeps {
  db: () => Database;
  /** injectable clock so tests and VM seeds are deterministic */
  nowIso?: () => string;
  source?: TelemetrySource;
  /** One cache per daemon, so a live view re-reads only what each transcript appended. */
  overheadCache?: TranscriptTurnCache;
}

export function telemetryRoutes(deps: TelemetryRouteDeps): Hono {
  const app = new Hono();
  const now = deps.nowIso ?? (() => new Date().toISOString());

  for (const [path, stream] of [["/v1/events", "events"], ["/v1/queue-transitions", "queue-transitions"], ["/v1/nodes/:nodeId/tenures", "tenures"]] as const) {
    app.get(path, (c) => {
      try {
        const input = { cursor: c.req.query("cursor"), start: c.req.query("start"), limit: c.req.query("limit"),
          nodeId: stream === "tenures" ? c.req.param("nodeId") : c.req.query("nodeId"), rigId: c.req.query("rigId"), qitemId: c.req.query("qitemId") };
        return c.json(readTelemetryPage(deps.db(), deps.source ?? { hostId: null, bootEpoch: null }, stream as TelemetryStream, input, now()));
      } catch (error) {
        if (error instanceof TelemetryInputError) return c.json({ code: "telemetry_invalid_request", error: error.message }, 400);
        // Database paths, SQL and stored content are not an error-response surface.
        return c.json({ code: "telemetry_read_unavailable", error: "Telemetry history could not be read.", coverage: { status: "unavailable", historyCompleteness: "unknown" } }, 503);
      }
    });
  }

  // Coordination overhead for one rig, from the native transcripts Core records for its seats: counts only, no text.
  const overheadCache = deps.overheadCache ?? new TranscriptTurnCache();
  app.get("/overhead", async (c) => {
    const rig = c.req.query("rig");
    if (!rig) return c.json({ code: "overhead_invalid_request", error: "rig is required (a rig name or id)" }, 400);
    const bucketsRaw = c.req.query("buckets");
    try {
      const out = await readRigOverhead(deps.db(), rig, overheadCache, {
        since: c.req.query("since"), until: c.req.query("until"), now,
        buckets: bucketsRaw === undefined ? undefined : Number(bucketsRaw),
      });
      if (!out) return c.json({ code: "overhead_rig_not_found", error: `no rig "${rig}"` }, 404);
      return c.json(out);
    } catch (error) {
      if (error instanceof OverheadInputError) return c.json({ code: "overhead_invalid_request", error: error.message }, 400);
      return c.json({ code: "overhead_read_unavailable", error: "Coordination overhead could not be read." }, 503);
    }
  });

  app.get("/usage/series", (c) => {
    const seat = c.req.query("seat") || undefined;
    const lane = c.req.query("lane");
    const sinceIso = c.req.query("since") || undefined;
    const untilIso = c.req.query("until") || undefined;
    const limitRaw = c.req.query("limit");
    if (lane && lane !== "context" && lane !== "provider_window") {
      return c.json({ error: `unknown lane "${lane}" — known: context, provider_window` }, 400);
    }
    let limit: number | undefined;
    if (limitRaw !== undefined) {
      limit = Number(limitRaw);
      if (!Number.isFinite(limit) || limit < 1 || limit >= SQL_LIMIT_BOUND) {
        return c.json({ error: `invalid limit "${limitRaw}" — must be a positive number` }, 400);
      }
    }
    const rows = queryUsageSeries(deps.db(), {
      seatSession: seat,
      lane: lane as "context" | "provider_window" | undefined,
      sinceIso,
      untilIso,
      limit,
    });
    // An unrecognised bound is compared as text against captured_at, as before; say so.
    const advisories = [timeBoundAdvisory("since", sinceIso, "captured_at"), timeBoundAdvisory("until", untilIso, "captured_at")]
      .filter((a): a is string => a !== undefined);
    return c.json({ rows, ...(advisories.length > 0 ? { advisories } : {}) });
  });

  // OPR.0.7.0.2: what each seat's harness reports about cost, labelled; absent and stale stay visible.
  app.get("/usage/cost", (c) => {
    const seat = c.req.query("seat") || undefined;
    return c.json(computeCostView(deps.db(), { nowIso: now(), seatSession: seat }));
  });

  app.get("/usage/top", (c) => {
    const windowRaw = c.req.query("window_hours") ?? "1";
    const windowHours = Number(windowRaw);
    if (!Number.isFinite(windowHours) || windowHours <= 0) {
      return c.json({ error: `invalid window_hours "${windowRaw}" — must be a positive number of hours` }, 400);
    }
    const topRaw = c.req.query("top");
    let topN: number | undefined;
    if (topRaw !== undefined) {
      topN = Number(topRaw);
      if (!Number.isFinite(topN) || topN < 1) {
        return c.json({ error: `invalid top "${topRaw}" — must be a positive count` }, 400);
      }
    }
    const nowIso = now();
    const since = new Date(new Date(nowIso).getTime() - windowHours * 3_600_000);
    if (!Number.isFinite(since.getTime())) {
      return c.json({ error: `invalid window_hours "${windowRaw}" — exceeds the supported date range` }, 400);
    }
    return c.json(computeTopBurn(deps.db(), { windowHours, nowIso, topN }));
  });

  return app;
}
