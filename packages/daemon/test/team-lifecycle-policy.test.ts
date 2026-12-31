import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { TerminalPolicyStore } from "../src/domain/terminal-policy.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";

describe("opt-in caller-owned team lifecycle policy", () => {
  let db: ReturnType<typeof createFullTestDb>;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => { vi.restoreAllMocks(); db.close(); });

  function fixture(ownTeamOnly?: boolean) {
    const f = createTestApp(db);
    const own = f.rigRepo.createRig("own");
    const other = f.rigRepo.createRig("other");
    const caller = f.rigRepo.addNode(own.id, "dev.builder", { runtime: "codex" });
    const session = f.sessionRegistry.registerSession(caller.id, "physical-builder@own");
    f.sessionRegistry.updateStatus(session.id, "running");
    f.sessionRegistry.updateBinding(caller.id, { tmuxSession: session.sessionName });
    const store = new TerminalPolicyStore(db);
    if (ownTeamOnly !== undefined) store.write(caller.id,
      { preset: "no-peer-interventions", helpers: [], exceptions: {}, ownTeamOnly }, "person", "Team lifecycle choice");
    const headers = { "Content-Type": "application/json", "X-OpenRig-Session": "dev-builder@own" };
    const post = (path: string, body: unknown, requestHeaders = headers) => f.app.request(path, {
      method: "POST", headers: requestHeaders, body: JSON.stringify(body),
    });
    return { ...f, own, other, caller, store, headers, post };
  }

  it.each([undefined, false, true])("stops the own team; only opt-in refuses another (choice=%s)", async choice => {
    const f = fixture(choice);
    const stop = vi.spyOn(RigTeardownOrchestrator.prototype, "teardown").mockResolvedValue({ ok: true } as never);
    expect((await f.post("/api/down", { rigId: f.own.id })).status).toBe(200);
    expect(stop).toHaveBeenLastCalledWith(f.own.id, expect.anything());
    stop.mockClear();
    const result = await f.post("/api/down", { rigId: f.other.id });
    expect(result.status).toBe(choice === true ? 403 : 200);
    expect(stop).toHaveBeenCalledTimes(choice === true ? 0 : 1);
    expect(f.store.account(f.caller.id, "codex").ownTeamOnly).toBe(choice === true);
  });

  it("does not confuse another generation with the own rig when their names match", async () => {
    const f = fixture(true);
    const namesake = f.rigRepo.createRig("own");
    const stop = vi.spyOn(RigTeardownOrchestrator.prototype, "teardown");
    expect((await f.post("/api/down", { rigId: namesake.id })).status).toBe(403);
    expect(stop).not.toHaveBeenCalled();
    // Physical and derived session addresses identify the same node-owned choice.
    expect(() => f.store.checkTeamLifecycle("physical-builder@own", "start", f.own.id)).not.toThrow();
    expect(() => f.store.checkTeamLifecycle("physical-builder@own", "start", namesake.id)).toThrow(/own team/);
  });

  it("copies the choice only to newly added seats and resets it when omitted from a replacement", () => {
    const f = fixture();
    f.store.write(f.caller.id, { preset: "full-control", helpers: [], exceptions: {}, ownTeamOnly: true }, "person", "New seats", true);
    const added = f.rigRepo.addNode(f.own.id, "new");
    expect(f.store.read(added.id)).toMatchObject({ source: "rig_default", config: { ownTeamOnly: true } });
    expect(f.store.account(f.caller.id, "codex").ownTeamOnly).toBe(false);
    f.store.write(added.id, { preset: "full-control", helpers: [], exceptions: {} }, "person", "Restore current behavior");
    expect(f.store.read(added.id).config.ownTeamOnly).toBe(false);
  });

  it.each(["", "outside@unknown"])("retains the cooperative contract for an unattributed caller (%s)", async sender => {
    const f = fixture(true);
    const stop = vi.spyOn(RigTeardownOrchestrator.prototype, "teardown").mockResolvedValue({ ok: true } as never);
    const response = await f.post("/api/down", { rigId: f.other.id, operator: "dev-builder@own" },
      { ...f.headers, "X-OpenRig-Session": sender });
    expect(response.status).toBe(200);
    expect(stop).toHaveBeenCalledOnce();
  });

  it.each([undefined, false, true])("an unreadable attributed policy lets start/stop proceed with a named warning (choice=%s)", async choice => {
    const f = fixture(choice);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(TerminalPolicyStore.prototype, "read").mockImplementation(() => { throw new Error("Fixture policy read failed"); });
    const stop = vi.spyOn(RigTeardownOrchestrator.prototype, "teardown").mockResolvedValue({
      rigId: f.other.id, sessionsKilled: 0, snapshotId: null, deleted: false, deleteBlocked: false, alreadyStopped: true, errors: [],
    });
    const response = await f.post("/api/down", { rigId: f.other.id });
    expect(response.status).toBe(200);
    expect(stop).toHaveBeenCalledWith(f.other.id, expect.anything());
    expect(warning).toHaveBeenCalledWith(expect.stringMatching(/terminal policy.*could not be read/i),
      { session: "dev-builder@own", action: "stop", targetRigId: f.other.id });
    const snapshots = vi.spyOn(f.snapshotRepo, "findLatestRestoreUsable");
    const started = await f.post("/api/up", { sourceRef: "other", existing: true });
    expect(started.status).toBe(404); // Existing no-snapshot outcome, after admission to the start path.
    expect(await started.json()).toMatchObject({ code: "no_snapshot" });
    expect(snapshots).toHaveBeenCalled();
    expect(warning).toHaveBeenCalledWith(expect.stringMatching(/terminal policy.*could not be read/i),
      { session: "dev-builder@own", action: "start", targetRigId: f.other.id });
  });

  it("retains current behavior on an older schema without terminal policies", () => {
    const f = fixture();
    db.exec("DROP TRIGGER node_terminal_policy; DROP TABLE seat_terminal_policies;");
    expect(() => f.store.checkTeamLifecycle("dev-builder@own", "stop", f.other.id)).not.toThrow();
  });

  it.each(["/api/up", "explorer", "snapshot"])("refuses the other team's restore door %s before effects", async door => {
    const f = fixture(true);
    const restore = vi.spyOn(f.restoreOrchestrator, "restore");
    const capture = vi.spyOn(f.snapshotCapture, "captureSnapshot");
    const response = door === "/api/up" ? await f.post(door, { sourceRef: "other", existing: true })
      : await f.post(`/api/rigs/${f.other.id}/${door === "explorer" ? "up" : "restore/not-a-snapshot"}`, {});
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "terminal_policy_refused", action: "start", targetRigId: f.other.id });
    expect(restore).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  });

  it("refuses an archived other team before unarchiving it", async () => {
    const f = fixture(true);
    f.rigRepo.archiveRig(f.other.id);
    const response = await f.post("/api/up", { sourceRef: "other", existing: true });
    expect(response.status).toBe(403);
    expect(f.rigRepo.findUnarchivedRigsByName("other")).toEqual([]);
    expect(db.prepare("SELECT 1 FROM events WHERE type='rig.unarchived'").get()).toBeUndefined();
  });

  it("names both teams and a useful next actor in the refusal", async () => {
    const f = fixture(true);
    const response = await f.post("/api/down", { rigId: f.other.id });
    const body = await response.json() as { error: string };
    expect(body).toMatchObject({ ownRigName: "own", targetRigName: "other" });
    expect(body.error).toContain('belongs to team "own"');
    expect(body.error).toContain('requested team is "other"');
    expect(body.error).toContain("Ask a seat in the requested team or an authorised operator");
  });

  it("checks the complete fleet before starting even the own team", async () => {
    const f = fixture(true);
    const restore = vi.spyOn(f.restoreOrchestrator, "restore");
    const snapshots = vi.spyOn(f.snapshotRepo, "findLatestRestoreUsable");
    const response = await f.post("/api/crash-cart/restore-fleet", {});
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ targetRigId: f.other.id });
    expect(restore).not.toHaveBeenCalled();
    expect(snapshots).not.toHaveBeenCalled();
  });

  it("lets an own-team snapshot restore reach the orchestrator", async () => {
    const f = fixture(true);
    vi.spyOn(f.snapshotRepo, "getSnapshot").mockReturnValue({ id: "own-snapshot", rigId: f.own.id } as never);
    const restore = vi.spyOn(f.restoreOrchestrator, "restore").mockResolvedValue({ ok: false, code: "snapshot_unusable", message: "Fixture" } as never);
    const response = await f.post(`/api/rigs/${f.own.id}/restore/own-snapshot`, {});
    expect(response.status).toBe(409);
    expect(restore).toHaveBeenCalledWith("own-snapshot", expect.anything());
  });

  it.each(["rig_spec", "rig_bundle", "topology"] as const)("refuses fresh %s even with an own-name override before bootstrap", async sourceKind => {
    const f = fixture(true);
    vi.spyOn(f.upRouter, "route").mockReturnValue({ sourceKind, sourceRef: "synthetic-source" });
    const bootstrap = vi.spyOn(f.bootstrapOrchestrator, "bootstrap");
    const response = await f.post("/api/up", { sourceRef: "synthetic-source", rigName: "own", autoApprove: true });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ targetRigId: null });
    expect(bootstrap).not.toHaveBeenCalled();
    expect(f.bootstrapRepo.listRuns()).toHaveLength(0);
  });

  it.each(["bootstrap", "import", "bundle"])("refuses alternate fresh-team door %s before creating a run or rig", async door => {
    const f = fixture(true);
    const bootstrap = vi.spyOn(f.bootstrapOrchestrator, "bootstrap");
    const response = door === "bootstrap" ? await f.post("/api/bootstrap/apply", { sourceRef: "synthetic.yaml" })
      : door === "bundle" ? await f.post("/api/bundles/install", { bundlePath: "synthetic.rigbundle", targetRoot: "synthetic-root" })
      : await f.app.request("/api/rigs/import", { method: "POST", headers: f.headers, body: "not a spec" });
    expect(response.status).toBe(403);
    expect(bootstrap).not.toHaveBeenCalled();
    expect(f.bootstrapRepo.listRuns()).toHaveLength(0);
    expect(f.rigRepo.findRigsByName("own")).toHaveLength(1);
  });

  it("allows a foreign read-only restore plan and an own-team restore to reach their existing checks", async () => {
    const f = fixture(true);
    const foreignPlan = await f.post(`/api/rigs/${f.other.id}/up`, { plan: true });
    expect(foreignPlan.status).toBe(404); // no snapshot/eligible structure in this fixture, rather than a policy refusal
    expect(await foreignPlan.json()).toMatchObject({ code: "no_snapshot" });
    const ownRestore = await f.post("/api/up", { sourceRef: "own", existing: true });
    expect(ownRestore.status).toBe(404);
    expect(await ownRestore.json()).toMatchObject({ code: "no_snapshot" });
  });
});
