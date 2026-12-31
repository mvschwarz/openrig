// S5 (OPR.0.5.4.7) — the three seat-lifecycle routes: HTTP status mapping per the
// PRD (400 required-input, 404 not-found, 409 state conflicts, 502 tmux-layer) and
// the pass-through of the service's named refusals (message + guidance + matches).
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { communityHarnessesDir } from "../src/domain/community-harness-presets.js";

describe("POST /api/seat/{set-model,stop,clean}/:seatRef", () => {
  let db: Database.Database;
  let setup: ReturnType<typeof createTestApp>;

  beforeEach(() => {
    db = createFullTestDb();
    setup = createTestApp(db);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  function seedSeat(logicalId = "dev.impl", model = "fable") {
    const rig = setup.rigRepo.findRigsByName("seat-rig")[0] ?? setup.rigRepo.createRig("seat-rig");
    const sessionName = `${logicalId.replace(".", "-")}@seat-rig`;
    const node = setup.rigRepo.addNode(rig.id, logicalId, { runtime: "claude-code", model });
    const session = setup.sessionRegistry.registerSession(node.id, sessionName);
    setup.sessionRegistry.updateStatus(session.id, "running");
    setup.sessionRegistry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: sessionName, tmuxPane: "%1" });
    return { rig, node, session, sessionName };
  }

  it.each([true, false, "true"])("accepts scope cleanup only on explicit boolean true (%s)", async flag => {
    const stop = vi.spyOn(SeatLifecycleService.prototype, "stopSeat").mockResolvedValue({ ok: false, code: "scope_stop_failed",
      message: "Session stopped; scope failed", scopeStop: { state: "failed", unit: "openrig-seat-test-123.scope", message: "failed" } });
    const res = await setup.app.request("/api/seat/stop/worker%40fixture", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "test", stopScopes: flag }) });
    expect(res.status).toBe(502);
    expect(stop.mock.calls[0]?.[0].stopScopes).toBe(flag === true ? true : undefined);
    expect(await res.json()).toMatchObject({ scopeStop: { state: "failed" } });
  });

  function tmux() {
    const t = setup.tmuxAdapter as unknown as Record<string, ReturnType<typeof vi.fn>>;
    // Fix r1 (row 9baac99f): the service consumes the CLASSIFIED probeSession.
    // The shared test-app mock predates it; derive a positive-evidence probe
    // from the test's hasSession mock (present/absent — the blip class is
    // pinned against the REAL adapter in the service suite, not here).
    if (!t.probeSession) {
      t.probeSession = vi.fn(async (name: string) =>
        (await t.hasSession(name)) ? { state: "present" } : { state: "absent" });
    }
    return t;
  }

  function post(path: string, seatRef: string, body: Record<string, unknown> = {}) {
    return setup.app.request(`/api/seat/${path}/${encodeURIComponent(seatRef)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  it("inspects, previews and replaces selected saved startup text through the seat route", async () => {
    const { node, sessionName } = seedSeat();
    const action = { type: "send_text", value: "old", phase: "after_ready", appliesOn: ["fresh_start", "restore"], idempotent: true };
    const recipe = { version: 1, rigRoot: "/tmp", rigSpec: { pods: [{ id: "dev", members: [{ id: "impl", startup: { files: [], actions: [action] } }] }] } };
    db.prepare("UPDATE nodes SET launch_recipe_json = ? WHERE id = ?").run(JSON.stringify(recipe), node.id);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', ?, 'claude-code')").run(node.id, JSON.stringify([action]));
    const inspect = await post("set-startup-text", sessionName, { inspect: true });
    expect(inspect.status).toBe(200);
    expect(await inspect.json()).toMatchObject({ candidates: [{ layer: "member", recipeIndex: 0, contextIndex: 0, value: "old" }] });
    const request = { layer: "member", recipeIndex: 0, contextIndex: 0, value: "new" };
    const preview = await post("set-startup-text", sessionName, request);
    expect(preview.status).toBe(200);
    const body = await preview.json() as { revision: string };
    const applied = await post("set-startup-text", sessionName, { ...request, expectedRevision: body.revision });
    expect(applied.status).toBe(200);
    expect(await applied.json()).toMatchObject({ preview: false, from: "old", to: "new", recipeText: "new" });
    expect((await post("set-startup-text", sessionName, { ...request, expectedRevision: body.revision })).status).toBe(409);
  });

  it("corrects saved text after a failed startup with pending context", async () => {
    const { rig, node, session, sessionName } = seedSeat();
    const action = { type: "send_text", value: "old", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true };
    const recipe = { version: 1, rigRoot: "/tmp", rigSpec: { pods: [{ id: "dev", members: [{ id: "impl", startup: { files: [], actions: [action] } }] }] } };
    db.prepare("UPDATE nodes SET launch_recipe_json = ? WHERE id = ?").run(JSON.stringify(recipe), node.id);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', ?, 'claude-code')").run(node.id, JSON.stringify([action]));
    setup.eventBus.emit({ type: "node.startup_failed", rigId: rig.id, nodeId: node.id, sessionId: session.id, error: "consent needed", freshContextPending: true });
    expect(setup.startupOrchestrator.pendingStartupContext(node.id, session.id)).not.toBeNull();
    const input = { layer: "member", recipeIndex: 0, contextIndex: 0, value: "corrected" };
    const preview = await (await post("set-startup-text", sessionName, input)).json() as { revision: string };
    const applied = await post("set-startup-text", sessionName, { ...input, expectedRevision: preview.revision });
    expect(applied.status).toBe(200);
    expect(await applied.json()).toMatchObject({ changed: true, to: "corrected" });
    expect(setup.startupOrchestrator.pendingStartupContext(node.id, session.id)).not.toBeNull();
  });

  it("clears a stale override by its inspected index after saved context changes", async () => {
    const { node, sessionName } = seedSeat();
    const old = { type: "send_text", value: "old source", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true };
    const recipe = { version: 1, rigRoot: "/tmp", rigSpec: { pods: [{ id: "dev", members: [{ id: "impl" }] }] }, startupTextOverrides: [{ before: old, value: "replacement" }] };
    db.prepare("UPDATE nodes SET launch_recipe_json = ? WHERE id = ?").run(JSON.stringify(recipe), node.id);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', ?, 'claude-code')").run(node.id, JSON.stringify([{ ...old, value: "changed source" }]));
    const inspected = await (await post("set-startup-text", sessionName, { inspect: true })).json() as { overrides: unknown[] };
    expect(inspected.overrides).toMatchObject([{ overrideIndex: 0, status: "source_unverified", value: "replacement" }]);
    const request = { clearOverride: true, overrideIndex: 0 };
    const preview = await (await post("set-startup-text", sessionName, request)).json() as { revision: string };
    const applied = await post("set-startup-text", sessionName, { ...request, expectedRevision: preview.revision });
    expect(applied.status).toBe(200);
    expect(await applied.json()).toMatchObject({ clearOverride: true, from: "replacement" });
  });

  it("rejects a malformed startup-text request", async () => {
    const response = await setup.app.request("/api/seat/set-startup-text/dev.impl", { method: "POST", headers: { "Content-Type": "application/json" }, body: "null" });
    expect(response.status).toBe(400);
  });

  it("set-cwd forwards the requested directory, prefers the transport actor and returns preparation warnings", async () => {
    const result = { ok: true as const, seat: {} as never, from: "/workspace", to: "/workspace/planner",
      changed: true, effect: "next_launch" as const, warnings: ["Existing local guidance was retained"] };
    const setCwd = vi.spyOn(SeatLifecycleService.prototype, "setCwd").mockResolvedValue(result);
    const res = await setup.app.request("/api/seat/set-cwd/planner%40project", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "operator@project" },
      body: JSON.stringify({ cwd: "/workspace/planner", reason: "isolate planning", operator: "body-actor" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(result);
    expect(setCwd).toHaveBeenCalledExactlyOnceWith({ seatRef: "planner@project", cwd: "/workspace/planner",
      reason: "isolate planning", operator: "operator@project" });
  });

  it("set-launch-wrapper accepts wrapper and argv, clears to NULL and leaves the running seat alone", async () => {
    const { node, sessionName } = seedSeat();
    const sessions = db.prepare("SELECT * FROM sessions").all(), bindings = db.prepare("SELECT * FROM bindings").all();
    const wrapper = [process.execPath, "--flag"];
    const response = await setup.app.request(`/api/seat/set-launch-wrapper/${encodeURIComponent(sessionName)}`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "sender@rig" },
      body: JSON.stringify({ wrapper, reason: "select wrapper", operator: "body@rig" }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, from: null, to: wrapper, changed: true, effect: "next_launch", warnings: [] });
    const same = await post("set-launch-wrapper", sessionName, { argv: wrapper, reason: "same choice" });
    expect(same.status).toBe(200);
    expect(await same.json()).toMatchObject({ ok: true, changed: false, warnings: [] });
    const cleared = await post("set-launch-wrapper", sessionName, { clear: true, reason: "clear wrapper" });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toMatchObject({ ok: true, from: wrapper, to: null, changed: true, effect: "next_launch", warnings: [] });
    expect(db.prepare("SELECT launch_wrapper FROM nodes WHERE id = ?").get(node.id)).toEqual({ launch_wrapper: null });
    const events = db.prepare("SELECT payload FROM events WHERE type = 'node.launch_wrapper_changed' ORDER BY seq").all() as { payload: string }[];
    expect(events.map(row => JSON.parse(row.payload))).toMatchObject([
      { reason: "select wrapper", operator: "sender@rig", from: null, to: wrapper },
      { reason: "clear wrapper", operator: null, from: wrapper, to: null },
    ]);
    expect(db.prepare("SELECT * FROM sessions").all()).toEqual(sessions);
    expect(db.prepare("SELECT * FROM bindings").all()).toEqual(bindings);
    expect(tmux().killSession).not.toHaveBeenCalled();
    expect(tmux().createSession).not.toHaveBeenCalled();
    expect(tmux().sendText).not.toHaveBeenCalled();
  });

  it("set-launch-wrapper includes the incompatible community preset warning in its JSON response", async () => {
    const { node, sessionName } = seedSeat();
    db.prepare("UPDATE nodes SET runtime = 'community-cli' WHERE id = ?").run(node.id);
    const dir = communityHarnessesDir(), preset = path.join(dir, "community-cli.yaml");
    expect(path.basename(path.dirname(dir))).toMatch(/^\.openrig-test-fixture-home-/);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(preset, "format: 1\nname: community-cli\ncommand: community-cli\nmaintainer: Example Maintainer\nrunner: true\nlaunch_result: true\n");
    try {
      const wrapper = [process.execPath];
      const res = await post("set-launch-wrapper", sessionName, { wrapper, reason: "select environment" });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, changed: true, to: wrapper, effect: "next_launch", warnings: [
        'The launch wrapper is saved for future launches and the running process is unchanged. With the current community preset "community-cli" (runner without launch_wrapper: true), the next launch will reject it.',
      ] });
      expect(db.prepare("SELECT launch_wrapper FROM nodes WHERE id = ?").get(node.id))
        .toEqual({ launch_wrapper: JSON.stringify(wrapper) });
    } finally { fs.rmSync(preset, { force: true }); }
  });

  it("set-launch-wrapper supports the immutable node route and explicit operator", async () => {
    const { node } = seedSeat();
    const res = await setup.app.request(`/api/seat/set-launch-wrapper/node/${node.id}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ argv: [process.execPath], reason: "select wrapper", operator: "operator@rig" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, seat: { nodeId: node.id }, to: [process.execPath], warnings: [] });
    const event = db.prepare("SELECT payload FROM events WHERE type = 'node.launch_wrapper_changed'").get() as { payload: string };
    expect(JSON.parse(event.payload).operator).toBe("operator@rig");
  });

  it.each([undefined, null, "wrapper", [1], ["./wrapper"], ["wrapper", "bad\narg"]].map(wrapper => ({ wrapper })))(
    "set-launch-wrapper returns 400 for invalid argv $wrapper", async ({ wrapper }) => {
      const { sessionName } = seedSeat();
      const res = await post("set-launch-wrapper", sessionName, { wrapper, reason: "select wrapper" });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ ok: false, code: "invalid_launch_wrapper" });
    },
  );

  it.each(["null", "[]", "{broken", '{"wrapper": ["wrapper"]}', '{"clear": true, "reason": 42}'])(
    "set-launch-wrapper rejects missing reason or malformed input %s", async body => {
      seedSeat();
      const res = await setup.app.request("/api/seat/set-launch-wrapper/dev-impl%40seat-rig", {
        method: "POST", headers: { "Content-Type": "application/json" }, body,
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ ok: false, code: "missing_reason" });
    },
  );

  it("set-launch-wrapper returns 409 for an unsupported runtime and 404 for a missing seat", async () => {
    const { node, sessionName } = seedSeat();
    db.prepare("UPDATE nodes SET runtime = 'terminal' WHERE id = ?").run(node.id);
    const unsupported = await post("set-launch-wrapper", sessionName, { wrapper: ["wrapper"], reason: "select wrapper" });
    expect(unsupported.status).toBe(409);
    expect(await unsupported.json()).toMatchObject({ ok: false, code: "launch_wrapper_unsupported_runtime" });
    const missing = await post("set-launch-wrapper", "ghost@seat-rig", { wrapper: ["wrapper"], reason: "select wrapper" });
    expect(missing.status).toBe(404);
  });

  // R3 (#2829 review): the stop route records sender ELSE body --operator, dropping daemon: from either.
  it("stop records the body --operator when there is no transport sender", async () => {
    const stopSeat = vi.spyOn(SeatLifecycleService.prototype, "stopSeat").mockResolvedValue({ ok: true } as never);
    const res = await post("stop", "dev.impl@seat-rig", { reason: "wave boundary", operator: "op@rig" });
    expect(res.status).toBe(200);
    expect(stopSeat).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ seatRef: "dev.impl@seat-rig", reason: "wave boundary", operator: "op@rig" }));
  });

  it("stop prefers the transport sender over a body operator", async () => {
    const stopSeat = vi.spyOn(SeatLifecycleService.prototype, "stopSeat").mockResolvedValue({ ok: true } as never);
    await setup.app.request("/api/seat/stop/dev.impl%40seat-rig", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "sender@rig" },
      body: JSON.stringify({ reason: "x", operator: "body@rig" }),
    });
    expect(stopSeat).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ operator: "sender@rig" }));
  });

  it.each(["daemon:seat-reaper", "daemon:anything"])("stop drops a %s body operator (a caller cannot forge daemon attribution)", async actor => {
    const stopSeat = vi.spyOn(SeatLifecycleService.prototype, "stopSeat").mockResolvedValue({ ok: true } as never);
    await post("stop", "dev.impl@seat-rig", { reason: "x", operator: actor });
    expect(stopSeat).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ operator: null }));
  });

  it("stop drops a daemon: transport sender", async () => {
    const stopSeat = vi.spyOn(SeatLifecycleService.prototype, "stopSeat").mockResolvedValue({ ok: true } as never);
    await setup.app.request("/api/seat/stop/dev.impl%40seat-rig", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "daemon:seat-reaper" },
      body: JSON.stringify({ reason: "x" }),
    });
    expect(stopSeat).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ operator: null }));
  });

  it.each([
    "null",
    "[]",
    "{broken",
    '{"cwd": 42, "reason": "isolate"}',
    '{"cwd": "/work/seat", "reason": "isolate", "expectedNodeId": 42}',
    '{"cwd": "/work/seat", "reason": "isolate", "expectedNodeId": ""}',
    '{"cwd": "/work/seat", "reason": "isolate", "expectedCwd": "relative/path"}',
    '{"cwd": "/work/seat", "reason": "isolate", "expectedCwd": null}',
  ])("set-cwd rejects malformed input %s without an internal error", async body => {
    const res = await setup.app.request("/api/seat/set-cwd/planner%40project", {
      method: "POST", headers: { "Content-Type": "application/json" }, body,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false });
  });

  it("set-cwd forwards expectedNodeId and expectedCwd when provided", async () => {
    const result = { ok: true as const, seat: {} as never, from: "/workspace", to: "/workspace/planner",
      changed: true, effect: "next_launch" as const, warnings: [] };
    const setCwd = vi.spyOn(SeatLifecycleService.prototype, "setCwd").mockResolvedValue(result);
    const res = await post("set-cwd", "planner@project", {
      cwd: "/workspace/planner",
      reason: "isolate planning",
      expectedNodeId: "node-123",
      expectedCwd: "/workspace",
    });
    expect(res.status).toBe(200);
    expect(setCwd).toHaveBeenCalledExactlyOnceWith({
      seatRef: "planner@project",
      cwd: "/workspace/planner",
      reason: "isolate planning",
      operator: null,
      expectedNodeId: "node-123",
      expectedCwd: "/workspace",
    });
  });

  it("set-cwd returns 409 cwd_baseline_changed from the real route when an expectation fails", async () => {
    const { node, sessionName } = seedSeat();
    const res = await post("set-cwd", sessionName, {
      cwd: "/tmp/openrig-should-not-be-created-3883",
      reason: "planned move",
      expectedNodeId: "01JSTALENODEID000000000000",
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      ok: false,
      code: "cwd_baseline_changed",
      expected: { nodeId: "01JSTALENODEID000000000000" },
      current: { nodeId: node.id, cwd: null },
    });
  });

  it.each([
    ["invalid_expectation", 400],
    ["cwd_baseline_changed", 409],
    ["cwd_configuration_changed", 409],
    ["cwd_destination_conflict", 409],
    ["cwd_check_failed", 500],
    ["cwd_persistence_failed", 500],
  ] as const)("set-cwd exposes %s with its recovery details", async (code, status) => {
    const result = { ok: false as const, code, message: "The working directory was not changed",
      guidance: "Inspect the reported files and seat status", warnings: ["Protected destination file: /work/seat/.claude/agents/reviewer.md"] };
    vi.spyOn(SeatLifecycleService.prototype, "setCwd").mockResolvedValue(result);
    const res = await post("set-cwd", "planner@project", { cwd: "/work/seat", reason: "isolate" });
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual(result);
  });

  it.each([true, false])("default-path continue delegates the existing occupant operation (ok=%s)", async ok => {
    const result = { ok, code: "fixture", message: "Existing continuation result", warnings: ["Submission unverified"] };
    const spy = vi.spyOn(SeatLifecycleService.prototype, "continueStartup").mockResolvedValue(result as never);
    const res = await post("continue", "dev@fixture");
    expect(res.status).toBe(ok ? 200 : 409);
    expect(await res.json()).toEqual(result);
    expect(spy).toHaveBeenCalledExactlyOnceWith("dev@fixture");
  });

  it("set-model 200: persists, echoes from/to/changed", async () => {
    const { sessionName } = seedSeat();
    const res = await post("set-model", sessionName, { model: "claude-fable-5", reason: "alias migration", operator: "op@rig" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, from: "fable", to: "claude-fable-5", changed: true });
  });

  it("set-model clear: true clears the saved model with one audited event, and leaves the running seat alone", async () => {
    const { node, sessionName } = seedSeat();
    const res = await post("set-model", sessionName, { clear: true, reason: "follow the spec's model again", operator: "op@rig" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, from: "fable", to: null, changed: true, effect: expect.stringContaining("nothing was restarted") });
    expect((db.prepare("SELECT model FROM nodes WHERE id = ?").get(node.id) as { model: string | null }).model).toBeNull();
    const events = db.prepare("SELECT payload FROM events WHERE type = 'node.model_changed'").all() as Array<{ payload: string }>;
    expect(events.map((row) => JSON.parse(row.payload))).toEqual([expect.objectContaining({ from: "fable", to: null, operator: "op@rig" })]);
    expect(tmux().killSession).not.toHaveBeenCalled();
    // The immutable node route takes the same body.
    const again = await setup.app.request(`/api/seat/set-model/node/${encodeURIComponent(node.id)}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ clear: true, reason: "again" }) });
    expect(await again.json()).toMatchObject({ ok: true, to: null, changed: false });
  });

  it("set-model refuses a model and clear together, before any change", async () => {
    const { node, sessionName } = seedSeat();
    const res = await post("set-model", sessionName, { model: "claude-fable-5", clear: true, reason: "x" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, code: "invalid_model" });
    expect((db.prepare("SELECT model FROM nodes WHERE id = ?").get(node.id) as { model: string | null }).model).toBe("fable");
    expect(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'node.model_changed'").get()).toEqual({ n: 0 });
  });

  it("set-model keeps missing_model for an empty or whitespace model, and saves the word default as a model", async () => {
    const { sessionName } = seedSeat();
    for (const model of ["", "   "]) {
      const res = await post("set-model", sessionName, { model, reason: "x" });
      expect(res.status).toBe(400);
      expect((await res.json() as { code: string }).code).toBe("missing_model");
    }
    const named = await post("set-model", sessionName, { model: "default", reason: "a model named default" });
    expect(await named.json()).toMatchObject({ ok: true, from: "fable", to: "default", changed: true });
  });

  it("set-model 400 on missing model; 400 on missing reason", async () => {
    const { sessionName } = seedSeat();
    const noModel = await post("set-model", sessionName, { reason: "x" });
    expect(noModel.status).toBe(400);
    expect((await noModel.json() as { code: string }).code).toBe("missing_model");
    const noReason = await post("set-model", sessionName, { model: "claude-fable-5" });
    expect(noReason.status).toBe(400);
    expect((await noReason.json() as { code: string }).code).toBe("missing_reason");
  });

  it("404 seat_not_found; 409 seat_ambiguous with matches", async () => {
    seedSeat();
    const missing = await post("set-model", "ghost@seat-rig", { model: "m", reason: "x" });
    expect(missing.status).toBe(404);

    // Same logical id in a second rig → bare ref is ambiguous.
    const rigB = setup.rigRepo.createRig("seat-rig-b");
    setup.rigRepo.addNode(rigB.id, "dev.impl", { runtime: "claude-code" });
    const ambiguous = await post("set-model", "dev.impl", { model: "m", reason: "x" });
    expect(ambiguous.status).toBe(409);
    const body = await ambiguous.json() as { code: string; matches: unknown[] };
    expect(body.code).toBe("seat_ambiguous");
    expect(body.matches.length).toBe(2);
  });

  it("stop 200 on a live seat; 409 session_not_live on a dead one; 502 on probe failure", async () => {
    const { sessionName } = seedSeat();
    tmux().hasSession.mockResolvedValue(true);
    tmux().killSession.mockResolvedValue({ ok: true });
    const ok = await post("stop", sessionName, { reason: "wave boundary" });
    expect(ok.status).toBe(200);
    expect(tmux().killSession).toHaveBeenCalledWith(sessionName);

    const b = seedSeat("dev.other");
    tmux().hasSession.mockResolvedValue(false);
    const dead = await post("stop", b.sessionName, { reason: "x" });
    expect(dead.status).toBe(409);
    expect((await dead.json() as { code: string }).code).toBe("session_not_live");

    tmux().hasSession.mockRejectedValue(new Error("socket gone"));
    const probe = await post("stop", b.sessionName, { reason: "x" });
    expect(probe.status).toBe(502);
    expect((await probe.json() as { code: string }).code).toBe("tmux_probe_failed");
  });

  it("keeps ps and the TUI rig summary consistent after an intentional stop and a sibling crash", async () => {
    const stopped = seedSeat("dev.qa");
    const crashed = seedSeat("dev.impl");
    seedSeat("dev.lead");
    tmux().hasSession.mockResolvedValue(true);
    tmux().killSession.mockResolvedValue({ ok: true });
    expect((await post("stop", stopped.sessionName, { reason: "on-demand review" })).status).toBe(200);

    async function expectSurfaces(lifecycleState: string, runningCount: number) {
      const ps = await setup.app.request("/api/ps");
      expect(ps.status).toBe(200);
      expect(await ps.json()).toEqual(expect.arrayContaining([
        expect.objectContaining({ rigId: stopped.rig.id, lifecycleState, nodeCount: 3, runningCount, status: "partial" }),
      ]));
      const summary = await setup.app.request("/api/rigs/summary");
      expect(summary.status).toBe(200);
      expect(await summary.json()).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: stopped.rig.id, lifecycleState, restoreLifecycleState: "degraded", nodeCount: 3, hasLiveAgents: true }),
      ]));
    }

    await expectSurfaces("running", 2);
    setup.sessionRegistry.markDetached(crashed.session.id);
    setup.sessionRegistry.clearBinding(crashed.node.id);
    await expectSurfaces("degraded", 1);
  });

  it("clean 409 session_live on a live seat; 200 on a dead one; 409 nothing_to_clean when repeated", async () => {
    const { sessionName } = seedSeat();
    tmux().hasSession.mockResolvedValue(true);
    const live = await post("clean", sessionName, { reason: "x" });
    expect(live.status).toBe(409);
    expect((await live.json() as { code: string }).code).toBe("session_live");

    tmux().hasSession.mockResolvedValue(false);
    const ok = await post("clean", sessionName, { reason: "clean exit observed" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, actions: { sessionsExited: [sessionName], bindingCleared: true } });

    const again = await post("clean", sessionName, { reason: "x" });
    expect(again.status).toBe(409);
    expect((await again.json() as { code: string }).code).toBe("nothing_to_clean");
  });

  it("routes --plan to read-only planning without requiring a reason or entering execution", async () => {
    const result = { ok: true, planOnly: true, complete: false, launchable: null };
    const plan = vi.spyOn(SeatLifecycleService.prototype, "planFresh").mockResolvedValue(result as never);
    const launch = vi.spyOn(SeatLifecycleService.prototype, "launchFresh");
    const res = await post("launch-plan", "dev@fixture", { fresh: true, stop: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(result);
    expect(plan).toHaveBeenCalledExactlyOnceWith({ seatRef: "dev@fixture", fresh: true, stop: true });
    expect(launch).not.toHaveBeenCalled();
  });

  it("still requires --fresh for a plan", async () => {
    const res = await post("launch-plan", "dev@fixture", {});
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, planOnly: true, code: "fresh_required" });
  });

  it("launch requires explicit fresh=true", async () => {
    const { sessionName } = seedSeat();
    const res = await post("launch", sessionName, { reason: "deliberate blank restart" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, code: "fresh_required" });
  });

  it("#729: launch route forwards the explicit fresh/stop/reason contract and warnings", async () => {
    const launchFresh = vi.spyOn(SeatLifecycleService.prototype, "launchFresh").mockResolvedValue({
      ok: true,
      seat: { ref: "dev-impl@seat-rig", rigId: "rig-1", rigName: "seat-rig", logicalId: "dev.impl", podId: null, podNamespace: null, runtime: "codex" },
      status: "ready",
      sessionName: "dev-impl@seat-rig",
      sessionId: "sess-fresh",
      generation: "gen-fresh",
      model: "gpt-5.6-codex",
      startupPolicyHash: "policy-hash",
      supersededSessionIds: ["sess-old"],
      warnings: ["Startup submission unverified"],
    });

    const res = await post("launch", "dev-impl@seat-rig", {
      fresh: true,
      stop: true,
      reason: "deliberate blank restart",
      operator: "orch-lead@seat-rig",
    });

    expect(res.status).toBe(200);
    expect(launchFresh).toHaveBeenCalledWith({
      seatRef: "dev-impl@seat-rig",
      fresh: true,
      stop: true,
      reason: "deliberate blank restart",
      operator: "orch-lead@seat-rig",
      // Like stop, recap is always forwarded as a boolean: false unless the caller asked for the earlier session's recap.
      recap: false,
    });
    expect(await res.json()).toMatchObject({ status: "ready", generation: "gen-fresh", warnings: ["Startup submission unverified"] });
  });

  it("launch route forwards recap when the caller asks for the earlier session's recap", async () => {
    const launchFresh = vi.spyOn(SeatLifecycleService.prototype, "launchFresh").mockResolvedValue({ ok: false, code: "seat_not_found", message: "fixture" } as never);
    await post("launch", "dev-impl@seat-rig", { fresh: true, reason: "a fresh start with the recap", recap: true });
    expect(launchFresh).toHaveBeenCalledWith(expect.objectContaining({ seatRef: "dev-impl@seat-rig", fresh: true, recap: true }));
  });

  it.each([["process_limits_unverified", true, 409], ["process_limits_unsupported", false, 422], ["process_limits_setup", false, 422],
    ["process_limits_invalid", false, 422]] as const)("#3253: launch route refused with %s -> %s", async (code, retryable, status) => {
    const processLimits = { kind: code.slice("process_limits_".length) as "setup", reason: "fixture" };
    vi.spyOn(SeatLifecycleService.prototype, "launchFresh").mockResolvedValue({ ok: false, code, message: "Nothing was stopped or cleaned",
      retryable, processLimits });
    const res = await post("launch", "dev-impl@seat-rig", { fresh: true, reason: "x" });
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ ok: false, code, retryable, processLimits });
  });
});
