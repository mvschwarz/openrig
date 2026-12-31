// #99: beside a held usage limit, a current sign-in or billing failure is the seat's state (the limit's reset won't fix it).
// rig ps already serves it; seat status (current seat and rig entry) and the seat's detail route serve it too, with the limit
// and its reset kept. A question the oracle counts stays the activity, and a failure older than the limit isn't reattached.
import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SeatStatusService } from "../src/domain/seat-status-service.js";
import { nodesRoutes } from "../src/routes/sessions.js";
import { currentProviderFailureLabel, withHeldUsageLimit } from "../../ui/src/lib/activity-visuals.js";

const LIMIT = { rung: "lifecycle-hooks", observedAt: "2026-12-30T17:00:00.000Z", resetsAt: "2099-12-30T19:00:00.000Z" };
const failureAt = (at: string) => ({ state: "unknown", reason: "provider_auth_error", evidenceSource: "runtime_hook", sampledAt: at,
  eventAt: at, evidence: "authentication_failed", rawEvent: "StopFailure", rawSubtype: "authentication_failed", runtime: "claude-code",
  stale: false, fallback: false });

const closes: Array<() => void> = [];
afterEach(() => { closes.splice(0).forEach((close) => close()); });

function seat(opts: { failure: ReturnType<typeof failureAt> | null; question?: boolean }) {
  const db: Database.Database = createFullTestDb(); closes.push(() => db.close());
  db.exec(`INSERT INTO rigs(id,name) VALUES('rig','team');
    INSERT INTO nodes(id,rig_id,logical_id,runtime) VALUES('node','rig','worker','claude-code');
    INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES('binding','node','worker@team','%1');
    INSERT INTO sessions(id,node_id,session_name,status,startup_status) VALUES('session','node','worker@team','running','ready');`);
  const seatActivity = { getSeatActivity: () => null, getSeatStateBySession: () => ({ activity: "unknown",
    needsInput: opts.question ? { count: 1, reason: "selection_prompt" } : { count: 0, reason: null },
    decidedBy: "lifecycle-hooks", seq: 3, lastSwap: null, usageLimit: LIMIT }) };
  const activityStore = {
    getPermissionStopForNode: () => undefined,
    // The newest hook is the limit's own notification after the failure; the store retains the failure behind it.
    getLatestForNode: () => ({ state: "idle", reason: "idle_prompt", evidenceSource: "runtime_hook", sampledAt: "2026-12-30T17:45:00.000Z",
      eventAt: "2026-12-30T17:45:00.000Z", evidence: "idle_prompt", rawEvent: "Notification", rawSubtype: "idle_prompt", runtime: "claude-code",
      stale: false, fallback: false }),
    latestUnsupersededProviderFailure: () => opts.failure,
  };
  const rigRepo = new RigRepository(db);
  const status = new SeatStatusService({ rigRepo, activityStore: activityStore as never, seatActivity: seatActivity as never });
  const app = new Hono();
  app.use("*", async (c, next) => {
    for (const [key, value] of Object.entries({ rigRepo, tmuxAdapter: { getPaneCommand: async () => "node", capturePaneContent: async () => null },
      seatActivityService: seatActivity, agentActivityStore: activityStore })) c.set(key as never, value);
    await next();
  });
  app.route("/api/rigs/:rigId/nodes", nodesRoutes);
  return { status, app };
}

describe("a held usage limit with a current sign-in failure", () => {
  it("seat status serves the failure beside the limit, for the current seat and the rig entry", () => {
    const { status } = seat({ failure: failureAt("2026-12-30T17:30:00.000Z") });
    for (const read of [status.getStatus("worker@team"), status.getStatusByNodeId("node")]) {
      expect(read.ok).toBe(true);
      const s = (read as { status: Record<string, unknown> }).status as { activityState?: { usageLimit?: unknown }; agentActivity?: unknown };
      expect(s.activityState?.usageLimit).toMatchObject({ observedAt: LIMIT.observedAt, resetsAt: LIMIT.resetsAt });
      expect(s.agentActivity).toMatchObject({ reason: "provider_auth_error", rawSubtype: "authentication_failed" });
    }
  });

  it("seat status serves no failure older than the limit, and none over a question the oracle counts", () => {
    const older = seat({ failure: failureAt("2026-12-30T16:30:00.000Z") }).status.getStatus("worker@team") as { status: { agentActivity?: unknown } };
    expect(older.status.agentActivity).toBeUndefined();
    const question = seat({ failure: failureAt("2026-12-30T17:30:00.000Z"), question: true }).status.getStatus("worker@team") as { status: { agentActivity?: unknown } };
    expect(question.status.agentActivity).toBeUndefined();
  });

  it("the detail route serves the held limit and its reset, and Studio's seat label reads the failure beside it", async () => {
    const { app } = seat({ failure: failureAt("2026-12-30T17:30:00.000Z") });
    const detail = await (await app.request("/api/rigs/rig/nodes/worker")).json();
    expect(detail.activityState).toMatchObject({ usageLimit: { observedAt: LIMIT.observedAt, resetsAt: LIMIT.resetsAt } });
    expect(detail.agentActivity).toMatchObject({ reason: "provider_auth_error" });
    // What SeatOverviewTable shows from this JSON, unchanged by the browser.
    const label = withHeldUsageLimit(currentProviderFailureLabel(detail.agentActivity)!, detail.activityState.usageLimit);
    expect(label).toMatch(/^sign-in failed · usage limit, /);
  });
});
