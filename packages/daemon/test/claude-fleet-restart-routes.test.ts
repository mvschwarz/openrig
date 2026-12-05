// #3766 fleet routes over HTTP: what each answers, with which status, through the production route factory and the real
// single-seat service (a Claude seat with no session reads not running, so nothing is stopped and no tmux is needed).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { fleetRuns } from "../src/domain/claude-fleet-restart.js";
import { fleetDeps } from "../src/routes/seat.js";

describe("fleet restart routes (#3766)", () => {
  let db: Database.Database;
  let request: (method: "GET" | "POST", path: string, body?: unknown) => Promise<{ status: number; body: Record<string, any> }>;

  beforeEach(() => {
    fleetRuns.reset();
    db = createFullTestDb();
    const setup = createTestApp(db);
    const rig = setup.rigRepo.createRig("alpha");
    setup.rigRepo.addNode(rig.id, "dev.claude", { runtime: "claude-code", cwd: "/work" });
    setup.rigRepo.addNode(rig.id, "dev.codex", { runtime: "codex", cwd: "/work" });
    request = async (method, path, body) => {
      const res = await setup.app.request(`/api/seat/${path}`, { method, headers: { "Content-Type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, body: await res.json() as Record<string, any> };
    };
  });
  afterEach(() => { fleetRuns.reset(); db.close(); });

  // Following a run already accepted (200) is claude-fleet-restart.test.ts's: here a run with nothing to restart may end first.
  it("plan 200 with a never-launched seat not running; apply 202 with a handle; the run's view 200", async () => {
    const plan = await request("POST", "restart-fleet-plan", { rigs: ["alpha"] });
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    expect(plan.body.plan.rows.map((r: any) => [r.seat, r.verdict])).toEqual([["dev.claude", "not_running"]]);
    const digest = plan.body.plan.digest as string;
    const applied = await request("POST", "restart-fleet", { rigs: ["alpha"], digest, reason: "routes" });
    expect(applied.status, JSON.stringify(applied.body)).toBe(202);
    expect(applied.body).toMatchObject({ ok: true, following: false, run: { handle: expect.stringMatching(/^fleet-\d{14}-[0-9a-f]{6}$/) } });
    const handle = applied.body.run.handle as string;
    await fleetRuns.settled(handle);
    const view = await request("GET", `restart-fleet/${handle}`);
    expect(view.status).toBe(200);
    expect(view.body.run).toMatchObject({ handle, state: "ended", outcome: "completed" });
    expect(view.body.run.results.map((r: any) => [r.seat, r.kind])).toEqual([["dev.claude", "not_running"]]);
  });

  it("refusals: 400 for a bad digest, no reason, another runtime or no rigs; 404 for an unknown rig or run; 409 with nothing to cancel", async () => {
    const cases: Array<[string, unknown, number, string]> = [
      ["restart-fleet", { rigs: ["alpha"], digest: "nope", reason: "x" }, 400, "invalid_digest"],
      ["restart-fleet", { rigs: ["alpha"], digest: "abcdef012345", reason: " " }, 400, "missing_reason"],
      ["restart-fleet-plan", { rigs: ["alpha"], runtime: "codex" }, 400, "runtime_not_supported"],
      ["restart-fleet-plan", { rigs: [] }, 400, "no_rigs_selected"],
      ["restart-fleet-plan", { rigs: ["beta"] }, 404, "unknown_rig"],
      ["restart-fleet-cancel", {}, 409, "nothing_to_cancel"],
    ];
    for (const [path, body, status, code] of cases) {
      const res = await request("POST", path, body);
      expect([path, res.status, res.body.code], JSON.stringify(res.body)).toEqual([path, status, code]);
    }
    const unknown = await request("GET", "restart-fleet/fleet-20261205000000-abcdef");
    expect([unknown.status, unknown.body.code]).toEqual([404, "unknown_run"]);
    expect(unknown.body.message).toContain("restarted since, or the run is older than the last ones it keeps");
  });

  it("the readiness adapter: one observation, no draft allowed; the pane alone only under the lease", async () => {
    const asks: Array<{ session: string; opts: Record<string, unknown> }> = [];
    const answers = [{ ok: true }, { ok: false, activity: { state: "needs_input" }, error: "a draft in the pane" }];
    const transport = { waitUntilIdle: async (session: string, _ms: number, _signal: unknown, opts: Record<string, unknown>) => {
      asks.push({ session, opts }); return answers.shift(); } };
    const setup = createTestApp(db);
    const values: Record<string, unknown> = { rigRepo: setup.rigRepo, eventBus: setup.eventBus, sessionRegistry: setup.sessionRegistry, sessionTransport: transport };
    const deps = fleetDeps({ get: (key: never) => values[key as string] });
    expect(await deps.readiness!("dev-claude@alpha", { paneOnly: false })).toEqual({ state: "idle", detail: "idle" });
    expect(await deps.readiness!("dev-claude@alpha", { paneOnly: true })).toEqual({ state: "needs_input", detail: "a draft in the pane" });
    expect(asks).toEqual([
      { session: "dev-claude@alpha", opts: { singleObservation: true } },
      { session: "dev-claude@alpha", opts: { singleObservation: true, readinessFromPaneOnly: true } },
    ]);
  });
});
