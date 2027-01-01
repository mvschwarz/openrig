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
  let raw: (path: string, body: string) => Promise<{ status: number; body: Record<string, any> }>;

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
    raw = async (path, body) => {
      const res = await setup.app.request(`/api/seat/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body });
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

  // PR #4488 review: a supplied value of the wrong type must not fall back to a default that acts. A wait that isn't a
  // number would plan (and apply) with no wait; a cancel whose handle is unreadable would cancel the active run.
  it("400 for a wait of the wrong type, a malformed cancel body or a handle that isn't a non-empty string; absent still means the default", async () => {
    const cases: Array<[string, unknown, number, string | undefined]> = [
      ["restart-fleet-plan", { rigs: ["alpha"], waitForIdle: "60" }, 400, "invalid_wait"],
      ["restart-fleet-plan", { rigs: ["alpha"], waitForIdle: true }, 400, "invalid_wait"],
      ["restart-fleet", { rigs: ["alpha"], digest: "abcdef012345", reason: "x", waitForIdle: "60" }, 400, "invalid_wait"],
      ["restart-fleet-plan", { rigs: ["alpha"], waitForIdle: null }, 200, undefined],
      ["restart-fleet-cancel", { handle: "" }, 400, "invalid_handle"],
      ["restart-fleet-cancel", { handle: 7 }, 400, "invalid_handle"],
      ["restart-fleet-cancel", { handle: null }, 400, "invalid_handle"],
      ["restart-fleet-cancel", [], 400, "invalid_handle"],
      ["restart-fleet-cancel", {}, 409, "nothing_to_cancel"],
    ];
    for (const [path, body, status, code] of cases) {
      const res = await request("POST", path, body);
      expect([path, JSON.stringify(body), res.status, res.body.code], JSON.stringify(res.body)).toEqual([path, JSON.stringify(body), status, code]);
    }
    const malformed = await raw("restart-fleet-cancel", "{not json");
    expect([malformed.status, malformed.body.code]).toEqual([400, "invalid_handle"]);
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

  // PR #4488 review: under the lease, a pane that reads idle still needs its input box to read empty.
  it("under the lease, an idle pane whose input box doesn't read empty isn't idle; the reading before it isn't asked", async () => {
    const boxes: string[] = [];
    let box: { empty: boolean; detail: string; unrecordedVersion?: string } = { empty: false, detail: "the input box doesn't read empty (exact)" };
    const transport = {
      waitUntilIdle: async () => ({ ok: true }),
      claudeComposerEmpty: async (session: string) => { boxes.push(session); return box; },
    };
    const setup = createTestApp(db);
    const values: Record<string, unknown> = { rigRepo: setup.rigRepo, eventBus: setup.eventBus, sessionRegistry: setup.sessionRegistry, sessionTransport: transport };
    const deps = fleetDeps({ get: (key: never) => values[key as string] });
    expect(await deps.readiness!("dev-claude@alpha", { paneOnly: true })).toEqual({ state: "draft", detail: "the input box doesn't read empty (exact)" });
    // #5480: the version the box reader saw comes through beside the state and detail.
    box = { empty: false, detail: "the input box doesn't read empty (unrecognized)", unrecordedVersion: "2.1.300" };
    expect(await deps.readiness!("dev-claude@alpha", { paneOnly: true }))
      .toEqual({ state: "draft", detail: "the input box doesn't read empty (unrecognized)", unrecordedVersion: "2.1.300" });
    box = { empty: true, detail: "the input box reads empty" };
    expect(await deps.readiness!("dev-claude@alpha", { paneOnly: true })).toEqual({ state: "idle", detail: "idle" });
    expect(await deps.readiness!("dev-claude@alpha", { paneOnly: false })).toEqual({ state: "idle", detail: "idle" });
    expect(boxes).toEqual(["dev-claude@alpha", "dev-claude@alpha", "dev-claude@alpha"]);
  });

  // PR #4488 review, round 4 (4813864355): a prompt submitted between the pane reading and the box reading leaves an empty
  // box while its turn runs. The pane is read once more after the box, so that turn (by its frame or its fresh hook) isn't
  // read as idle.
  it("under the lease, a turn that starts while the input box is read isn't idle: the pane is read again after the box", async () => {
    const asks: Array<Record<string, unknown>> = [];
    const answers = [{ ok: true }, { ok: false, activity: { state: "running" }, error: "a turn is running" }];
    const transport = {
      waitUntilIdle: async (_session: string, _ms: number, _signal: unknown, opts: Record<string, unknown>) => { asks.push(opts); return answers.shift(); },
      claudeComposerEmpty: async () => ({ empty: true, detail: "the input box reads empty" }),
    };
    const setup = createTestApp(db);
    const values: Record<string, unknown> = { rigRepo: setup.rigRepo, eventBus: setup.eventBus, sessionRegistry: setup.sessionRegistry, sessionTransport: transport };
    const deps = fleetDeps({ get: (key: never) => values[key as string] });
    expect(await deps.readiness!("dev-claude@alpha", { paneOnly: true })).toEqual({ state: "running", detail: "a turn is running" });
    expect(asks).toEqual([{ singleObservation: true, readinessFromPaneOnly: true }, { singleObservation: true, readinessFromPaneOnly: true }]);
  });
});
