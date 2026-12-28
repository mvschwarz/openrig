import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { TmuxAdapter, type TmuxResult } from "../src/adapters/tmux.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import { CheckpointStore } from "../src/domain/checkpoint-store.js";
import { DeliveryGuardError, SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { Pane, claude, codexPane, T, timing } from "./fixtures/runtime-exit-pane.js";
import { seatRoutes } from "../src/routes/seat.js";
import { downRoutes } from "../src/routes/down.js";

const UNIT = "openrig-seat-a_scope-fixture-1234abcd.scope";
const closes: Array<() => void> = [];
const nativePlatform = process.platform;
beforeAll(() => {
  // Load the host's SQLite addon before the Linux scope simulation; otherwise
  // macOS tries to dlopen a Linux prebuild on the first fixture database.
  createAllMigrationsTestDb().close();
});
beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "linux" });
  vi.stubEnv("XDG_RUNTIME_DIR", "/fixture/runtime");
});
afterEach(() => {
  closes.splice(0).forEach(close => close());
  Object.defineProperty(process, "platform", { value: nativePlatform });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function fixture(runtime = "stub", ready = true, keepAlive = false) {
  const db = createAllMigrationsTestDb();
  closes.push(() => db.close());
  const rigRepo = new RigRepository(db), sessionRegistry = new SessionRegistry(db), eventBus = new EventBus(db);
  const rig = rigRepo.createRig("scope-fixture");
  const node = rigRepo.addNode(rig.id, "a", { runtime, keepAlive });
  const sibling = rigRepo.addNode(rig.id, "b", { runtime: "stub" });
  const session = sessionRegistry.registerSession(node.id, "a@scope-fixture");
  sessionRegistry.updateStatus(session.id, "running");
  if (ready) sessionRegistry.updateStartupStatus(session.id, "ready");
  sessionRegistry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: session.sessionName, tmuxPane: "%1" });
  let alive = true;
  const effects: string[] = [];
  const adapter = new TmuxAdapter(async command => { effects.push(command); return ""; });
  adapter.resolveExecutable = () => "/usr/bin/systemctl";
  adapter.dirExists = () => true;
  adapter.procRead = async path => path.endsWith("/stat") ? `42 (agent) S ${Array(18).fill("0").join(" ")} 100 0`
    : path === "/proc/42/cgroup" || path === "/proc/200/cgroup" ? `0::/user.slice/openrigseats.slice/${UNIT}\n`
    : "0::/user.slice/openrig-tmux-server.scope\n";
  vi.spyOn(adapter, "paneTerminal").mockResolvedValue({ sessionName: session.sessionName, sessionId: "$1", server: { pid: "5", start: "6" } });
  vi.spyOn(adapter, "getSessionEnv").mockResolvedValue(node.id);
  vi.spyOn(adapter, "getPanePid").mockResolvedValue(42);
  vi.spyOn(adapter, "probeSession").mockImplementation(async () => alive ? { state: "present" } : { state: "absent" });
  const kill = vi.spyOn(adapter, "killSession").mockImplementation(async (_name, before) => {
    await before?.(); effects.push("session stopped"); alive = false; return { ok: true };
  });
  const snapshotCapture = new SnapshotCapture({ db, rigRepo, sessionRegistry, eventBus,
    snapshotRepo: new SnapshotRepository(db), checkpointStore: new CheckpointStore(db) });
  const deps = { db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: adapter, snapshotCapture };
  return { ...deps, node, sibling, rig, session, effects, adapter, kill,
    seat: new SeatLifecycleService(deps), down: new RigTeardownOrchestrator(deps) };
}

function http(f: ReturnType<typeof fixture>) {
  const app = new Hono<{ Variables: { rigRepo: RigRepository; sessionRegistry: SessionRegistry;
    eventBus: EventBus; tmuxAdapter: TmuxAdapter; teardownOrchestrator: RigTeardownOrchestrator } }>();
  app.use("*", async (c, next) => {
    c.set("rigRepo", f.rigRepo); c.set("sessionRegistry", f.sessionRegistry); c.set("eventBus", f.eventBus);
    c.set("tmuxAdapter", f.adapter); c.set("teardownOrchestrator", f.down); await next();
  });
  app.route("/api/seat", seatRoutes); app.route("/api/down", downRoutes);
  return app;
}

describe("opt-in scope cleanup at stop boundaries", () => {
  for (const checked of [false, true]) it.each([false, true])(
    `does not clean another seat's reused session name (keepAlive=%s, checked=${checked})`, async keepAlive => {
      const f = fixture("stub", true, keepAlive);
      f.sessionRegistry.markIntentionallyStopped(f.session.id);
      f.sessionRegistry.clearBinding(f.node.id);
      const holder = f.sessionRegistry.registerSession(f.sibling.id, "b@scope-fixture");
      f.db.prepare("UPDATE sessions SET session_name = ? WHERE id = ?").run(f.session.sessionName, holder.id);
      f.sessionRegistry.updateStatus(holder.id, "running");
      f.sessionRegistry.updateBinding(f.sibling.id, { attachmentType: "tmux", tmuxSession: f.session.sessionName, tmuxPane: "%1" });
      const guard = new SeatDeliveryGuard(f.db, target => resolveGuardTarget(f.db, target));
      guard.recoverActivation(); f.adapter.deliveryGuard = guard;
      const precondition = f.seat.stopPrecondition("a");
      if (!("expected" in precondition)) throw new Error(JSON.stringify(precondition));
      const result = await f.seat.stopSeat({ seatRef: "a", reason: "stop the old occupant", stopScopes: true,
        ...(checked ? { expected: precondition.expected } : {}) });
      expect(result).toMatchObject(keepAlive
        ? { ok: true, alreadyDown: true, scopeStop: { state: "not_scoped" } }
        : { ok: false, code: "session_not_live" });
      expect(f.effects).toEqual([]);
      expect(f.kill).not.toHaveBeenCalled();
      expect(f.sessionRegistry.getBindingForNode(f.sibling.id)).toMatchObject({ tmuxSession: f.session.sessionName });
      expect(f.db.prepare("SELECT status FROM sessions WHERE id = ?").get(holder.id)).toEqual({ status: "running" });
    });
  it.each([false, true])("does not mutate an absent non-keep-alive seat on repeat stop (checked=%s)", async checked => {
    const f = fixture();
    f.sessionRegistry.updateStartupStatus(f.session.id, "ready");
    f.sessionRegistry.updateStatus(f.session.id, "exited");
    vi.mocked(f.adapter.probeSession).mockResolvedValue({ state: "absent" });
    const guard = new SeatDeliveryGuard(f.db, target => resolveGuardTarget(f.db, target));
    guard.recoverActivation(); f.adapter.deliveryGuard = guard;
    const before = f.db.prepare("SELECT * FROM sessions WHERE id=?").get(f.session.id);
    const binding = f.sessionRegistry.getBindingForNode(f.node.id);
    const expected = f.seat.stopPrecondition(f.session.sessionName);
    if (!("expected" in expected)) throw new Error(JSON.stringify(expected));
    for (let i = 0; i < 2; i++) {
      expect(await f.seat.stopSeat({ seatRef: f.session.sessionName, reason: "repeat", stopScopes: true,
        ...(checked ? { expected: expected.expected } : {}) })).toMatchObject({ ok: true, alreadyDown: true, scopeStop: { state: "not_scoped" } });
    }
    expect(f.db.prepare("SELECT * FROM sessions WHERE id=?").get(f.session.id)).toEqual(before);
    expect(f.sessionRegistry.getBindingForNode(f.node.id)).toEqual(binding);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='session.stopped'").get()).toEqual({ n: 0 });
    expect(f.effects).toEqual([]);
  });
  it.each([false, true])("records a never-ready seat's stop before first start (checked=%s)", async checked => {
    const f = fixture("stub", false);
    f.sessionRegistry.updateStatus(f.session.id, "exited");
    vi.mocked(f.adapter.probeSession).mockResolvedValue({ state: "absent" });
    const guard = new SeatDeliveryGuard(f.db, target => resolveGuardTarget(f.db, target));
    guard.recoverActivation(); f.adapter.deliveryGuard = guard;
    const expected = f.seat.stopPrecondition(f.session.sessionName);
    if (!("expected" in expected)) throw new Error(JSON.stringify(expected));
    expect(await f.seat.stopSeat({ seatRef: f.session.sessionName, reason: "before start", stopScopes: true,
      ...(checked ? { expected: expected.expected } : {}) })).toMatchObject({ ok: true, beforeFirstStart: true, scopeStop: { state: "not_scoped" } });
    expect(f.db.prepare("SELECT reason FROM seat_stops_before_start WHERE node_id=?").get(f.node.id)).toEqual({ reason: "before start" });
    expect(f.effects).toEqual([]);
  });
  it("keeps the default seat stop unchanged", async () => {
    const f = fixture();
    expect((await f.seat.stopSeat({ seatRef: f.session.sessionName, reason: "test" })).ok).toBe(true);
    expect(f.effects).toEqual(["session stopped"]);
  });
  it("stops the selected seat's scope after its session, leaving siblings untouched, and succeeds again", async () => {
    const f = fixture();
    const result = await f.seat.stopSeat({ seatRef: f.session.sessionName, reason: "test", stopScopes: true });
    expect(result).toMatchObject({ ok: true, scopeStop: { state: "stopped", unit: UNIT } });
    expect(f.effects[0]).toBe("session stopped");
    expect(f.effects).toHaveLength(2);
    expect(f.effects[1]).toContain(UNIT);
    expect(f.kill).toHaveBeenCalledExactlyOnceWith(f.session.sessionName, expect.any(Function));
    expect(await f.seat.stopSeat({ seatRef: f.session.sessionName, reason: "again", stopScopes: true })).toMatchObject({ ok: true, alreadyDown: true });
    expect(f.effects).toHaveLength(2);
  });
  it("leaves a changed process's scope alone while preserving the session stop", async () => {
    const f = fixture();
    f.kill.mockImplementation(async (_name, before) => {
      vi.mocked(f.adapter.getPanePid).mockResolvedValue(43);
      await before?.(); f.effects.push("session stopped"); return { ok: true };
    });
    expect(await f.seat.stopSeat({ seatRef: f.session.sessionName, reason: "test", stopScopes: true }))
      .toMatchObject({ ok: false, code: "scope_stop_failed", scopeStop: { state: "unverified", unit: UNIT } });
    expect(f.effects).toEqual(["session stopped"]);
  });
  for (const checked of [false, true]) it.each([
    ["guard_target_changed", "tmux_probe_failed", "selection_changed"],
    ["guard_target_unknown", "tmux_probe_failed", "selection_changed"],
    ["selection_changed", "tmux_probe_failed", "selection_changed"],
    ["seat_target_unproven", "tmux_probe_failed", "stop_uncertain"],
    ["guard_unavailable", "tmux_probe_failed", "stop_uncertain"],
    ["future_target_refusal", "tmux_probe_failed", "stop_uncertain"],
  ] as const)(
    `leaves the captured scope alone after the final %s refusal (checked=${checked})`, async (code, plainCode, checkedCode) => {
      const f = fixture();
      const guard = new SeatDeliveryGuard(f.db, target => resolveGuardTarget(f.db, target));
      guard.recoverActivation(); f.adapter.deliveryGuard = guard;
      const precondition = f.seat.stopPrecondition(f.session.sessionName);
      if (!("expected" in precondition)) throw new Error(JSON.stringify(precondition));
      f.kill.mockImplementation(async (_name, before) => {
        await before?.();
        return { ok: false, code, message: "Final target check refused the effect.", stopPhase: "detach_attempted" };
      });
      expect(await f.seat.stopSeat({ seatRef: f.session.sessionName, reason: "test", stopScopes: true,
        ...(checked ? { expected: precondition.expected } : {}) }))
        .toMatchObject({ ok: false, code: checked ? checkedCode : plainCode, scopeStop: { state: "unverified", unit: UNIT } });
      expect(f.effects).toEqual([]);
    });
  it.each(["guard_target_changed", "guard_target_unknown", "selection_changed", "seat_target_unproven", "guard_unavailable", "future_target_refusal"] as const)(
    "down leaves the scope alone after the final %s refusal", async code => {
      const f = fixture();
      f.kill.mockImplementation(async (_name, before) => {
        await before?.();
        return { ok: false, code, message: "Final target check refused the effect.", stopPhase: "detach_attempted" };
      });
      const result = await f.down.teardown(f.rig.id, { force: true, stopScopes: true });
      expect(result).toMatchObject({ sessionsKilled: 0, scopeStops: [{ state: "unverified", unit: UNIT }] });
      expect(result.errors.length).toBeGreaterThan(0);
      expect(f.effects).toEqual([]);
    });
  it("starts independent scope stops together rather than adding their wait windows", async () => {
    const f = fixture();
    const captured = await f.adapter.captureSeatScope("%1", f.node.id);
    if (captured.state !== "captured") throw new Error(JSON.stringify(captured));
    const sibling = f.sessionRegistry.registerSession(f.sibling.id, "b@scope-fixture");
    f.sessionRegistry.updateStatus(sibling.id, "running");
    f.sessionRegistry.updateStartupStatus(sibling.id, "ready");
    f.sessionRegistry.updateBinding(f.sibling.id, { attachmentType: "tmux", tmuxSession: sibling.sessionName, tmuxPane: "%2" });
    vi.spyOn(f.adapter, "captureSeatScope").mockImplementation(async (pane, nodeId) => ({ ...captured, pane, nodeId,
      unit: nodeId === f.node.id ? UNIT : "openrig-seat-b_scope-fixture-1234abcd.scope" }));
    vi.spyOn(f.adapter, "checkSeatScope").mockResolvedValue(true);
    vi.mocked(f.adapter.probeSession).mockResolvedValue({ state: "present" });
    const started: string[] = [];
    let release!: () => void;
    let firstStarted!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const first = new Promise<void>(resolve => { firstStarted = resolve; });
    vi.spyOn(f.adapter, "stopSeatScope").mockImplementation(async scope => {
      started.push(scope.unit); firstStarted();
      await gate;
      return { state: "stopped", unit: scope.unit, message: "fixture scope stopped" };
    });
    const stopping = f.down.teardown(f.rig.id, { force: true, stopScopes: true });
    try {
      await first;
      await vi.waitFor(() => expect(started).toHaveLength(2));
    } finally {
      release();
      const result = await stopping;
      expect(result.scopeStops).toHaveLength(2);
      expect(result.errors).toEqual([]);
    }
  });
  it("stops an earlier seat's scope even when a later session stop throws", async () => {
    const f = fixture();
    const captured = await f.adapter.captureSeatScope("%1", f.node.id);
    if (captured.state !== "captured") throw new Error(JSON.stringify(captured));
    const sibling = f.sessionRegistry.registerSession(f.sibling.id, "b@scope-fixture");
    f.sessionRegistry.updateStatus(sibling.id, "running");
    f.sessionRegistry.updateStartupStatus(sibling.id, "ready");
    f.sessionRegistry.updateBinding(f.sibling.id, { attachmentType: "tmux", tmuxSession: sibling.sessionName, tmuxPane: "%2" });
    vi.spyOn(f.adapter, "captureSeatScope").mockResolvedValue(captured);
    vi.spyOn(f.adapter, "checkSeatScope").mockResolvedValue(true);
    vi.mocked(f.adapter.probeSession).mockResolvedValue({ state: "present" });
    const stopScope = vi.spyOn(f.adapter, "stopSeatScope").mockResolvedValue({ state: "stopped", unit: UNIT, message: "scope stopped" });
    f.kill.mockImplementation(async (name, before) => {
      if (name === sibling.sessionName) throw new Error("later session stop failed");
      await before?.();
      return { ok: true };
    });
    const response = await http(f).request("/api/down", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ rigId: f.rig.id, force: true, stopScopes: true }) });
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.scopeStops).toEqual([
      expect.objectContaining({ session: f.session.sessionName, state: "stopped", unit: UNIT }),
      expect.objectContaining({ session: sibling.sessionName, state: "unverified", unit: UNIT }),
    ]);
    expect(result.errors.join(" ")).toContain("later session stop failed");
    expect(stopScope).toHaveBeenCalledExactlyOnceWith(captured);
  });
  it.each(["session bookkeeping", "final rig notification"])("returns started scope reports after %s throws", async phase => {
    const f = fixture();
    if (phase === "session bookkeeping") vi.spyOn(f.sessionRegistry, "clearBinding").mockImplementation(() => { throw new Error(phase); });
    else vi.spyOn(f.eventBus, "emit").mockImplementation(() => { throw new Error(phase); });
    const result = JSON.parse(JSON.stringify(await f.down.teardown(f.rig.id, { force: true, stopScopes: true })));
    expect(result.scopeStops).toEqual([expect.objectContaining({ state: "stopped", unit: UNIT })]);
    expect(result.errors.join(" ")).toContain(phase);
  });
  it.each(["bookkeeping", "probe throws", "probe unavailable"])("reports a later native-exit capture without stopping it after %s", async phase => {
    const f = fixture();
    const captured = await f.adapter.captureSeatScope("%1", f.node.id);
    if (captured.state !== "captured") throw new Error(JSON.stringify(captured));
    const laterNode = f.rigRepo.addNode(f.rig.id, "later", { runtime: "claude-code" });
    const later = f.sessionRegistry.registerSession(laterNode.id, "later@scope-fixture");
    f.sessionRegistry.updateStatus(later.id, "running");
    f.sessionRegistry.updateStartupStatus(later.id, "ready");
    f.sessionRegistry.updateBinding(laterNode.id, { attachmentType: "tmux", tmuxSession: later.sessionName, tmuxPane: "%2" });
    const laterUnit = "openrig-seat-later_scope-fixture-1234abcd.scope";
    const pane = new Pane([{ ...claude(), ppid: 1 }], 200);
    pane.session = later.sessionName;
    Object.assign(f.adapter, pane.tmux());
    vi.spyOn(f.adapter, "getSessionEnv").mockResolvedValue(laterNode.id);
    vi.spyOn(f.adapter, "captureSeatScope").mockImplementation(async (target, nodeId) => ({ ...captured, pane: target, nodeId,
      unit: nodeId === laterNode.id ? laterUnit : UNIT }));
    vi.spyOn(f.adapter, "checkSeatScope").mockResolvedValue(true);
    vi.mocked(f.adapter.probeSession).mockImplementation(async name => {
      if (name === later.sessionName) {
        if (phase === "probe throws") throw new Error("probe failed");
        if (phase === "probe unavailable") return { state: "transport_unavailable", cause: "missing_socket" };
      }
      return { state: "present" };
    });
    if (phase === "bookkeeping") vi.spyOn(f.sessionRegistry, "clearBinding").mockImplementation(() => { throw new Error("bookkeeping failed"); });
    const stopScope = vi.spyOn(f.adapter, "stopSeatScope").mockImplementation(async scope => ({
      state: "stopped", unit: scope.unit, message: "scope stopped",
    }));
    const result = await new RigTeardownOrchestrator({ ...f, listProcesses: pane.list, runtimeExitTiming: timing })
      .teardown(f.rig.id, { stopScopes: true });
    expect(result.runtimeExits).toContainEqual(expect.objectContaining({ session: later.sessionName, path: "graceful" }));
    expect(result.scopeStops).toEqual([
      expect.objectContaining({ session: f.session.sessionName, state: "stopped", unit: UNIT }),
      expect.objectContaining({ session: later.sessionName, state: "unverified", unit: laterUnit }),
    ]);
    expect(result.errors.join(" ")).toContain(laterUnit);
    expect(result.errors.join(" ")).not.toContain("stop failed");
    expect(stopScope).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ unit: UNIT }));
    expect(f.kill).toHaveBeenCalledExactlyOnceWith(f.session.sessionName, expect.any(Function));
  });
  it("keeps the original down exception without scope cleanup", async () => {
    const f = fixture(), error = new Error("plain down failure");
    f.kill.mockRejectedValue(error);
    await expect(f.down.teardown(f.rig.id, { force: true })).rejects.toBe(error);
  });
  it("preserves scope reports in JSON if response enrichment fails after teardown", async () => {
    const f = fixture(), teardown = f.down.teardown.bind(f.down);
    vi.spyOn(f.down, "teardown").mockImplementation(async (...args) => {
      const result = await teardown(...args);
      vi.spyOn(f.rigRepo, "getRig").mockImplementation(() => { throw new Error("response lookup failed"); });
      return result;
    });
    const response = await http(f).request("/api/down", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ rigId: f.rig.id, force: true, stopScopes: true }) });
    expect(response.status).toBe(500);
    const result = await response.json();
    expect(result.scopeStops).toEqual([expect.objectContaining({ state: "stopped", unit: UNIT })]);
    expect(result.errors.join(" ")).toContain("response lookup failed");
  });
  it("down retains scope cleanup after an ordinary session-stop failure", async () => {
    const f = fixture();
    f.kill.mockImplementation(async (_name, before) => {
      await before?.(); return { ok: false, code: "unknown", message: "ordinary session failure" };
    });
    const result = await f.down.teardown(f.rig.id, { force: true, stopScopes: true });
    expect(result).toMatchObject({ sessionsKilled: 0, scopeStops: [{ state: "stopped", unit: UNIT }] });
    expect(result.errors).toHaveLength(1);
    expect(f.effects).toHaveLength(1);
    expect(f.effects[0]).toContain(UNIT);
  });
  it.each(["guard_target_changed", "seat_target_unproven", "guard_unavailable", "future_target_refusal"])("down leaves even a proven native-exit capture alone after %s", async code => {
    const f = fixture("claude-code");
    const pane = new Pane([{ ...claude(), ppid: 1 }], 200);
    pane.session = f.session.sessionName;
    Object.assign(f.adapter, pane.tmux());
    vi.spyOn(f.adapter, "getSessionEnv").mockResolvedValue(f.node.id);
    vi.spyOn(f.adapter, "killSession").mockImplementation(async (_name, before): Promise<TmuxResult> => {
      await before?.(); return { ok: false, code, message: "Final terminal changed", stopPhase: "detach_attempted" };
    });
    const result = await new RigTeardownOrchestrator({ ...f, tmuxAdapter: f.adapter, listProcesses: pane.list, runtimeExitTiming: timing })
      .teardown(f.rig.id, { stopScopes: true });
    expect(result.runtimeExits?.[0]).toMatchObject({ path: "graceful" });
    expect(result.scopeStops?.[0]).toMatchObject({ state: "unverified", unit: UNIT });
    expect(f.effects).toEqual([]);
  });
  for (const scopeFailed of [false, true]) it.each(["persistence", "finalization"])(`returns the scope report after a %s error (scopeFailed=${scopeFailed})`, async phase => {
    const f = fixture();
    const error = new Error(`post-kill ${phase} failed`);
    if (phase === "persistence") vi.spyOn(f.eventBus, "persistWithinTransaction").mockImplementation(() => { throw error; });
    else vi.spyOn(f.eventBus, "notifySubscribers").mockImplementation(() => { throw error; });
    if (scopeFailed) vi.spyOn(f.adapter, "stopSeatScope").mockResolvedValue({ state: "failed", unit: UNIT, message: "scope stop failed" });
    const response = await http(f).request(`/api/seat/stop/${encodeURIComponent(f.session.sessionName)}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason: "test", stopScopes: true }) });
    expect(response.status).toBe(409);
    const result = await response.json();
    expect(result).toMatchObject({ ok: false, code: "stop_uncertain", partialEffect: true,
      scopeStop: { state: scopeFailed ? "failed" : "stopped", unit: UNIT } });
    expect(result.message).toContain(error.message);
    expect(f.effects[0]).toBe("session stopped");
    if (!scopeFailed) {
      expect(f.effects).toHaveLength(2);
      expect(f.effects[1]).toContain(`stop -- ${UNIT}`);
    }
  });
  it.each(["persistence", "finalization"])("keeps the original unscoped %s exception", async phase => {
    const f = fixture(), error = new Error(phase);
    if (phase === "persistence") vi.spyOn(f.eventBus, "persistWithinTransaction").mockImplementation(() => { throw error; });
    else vi.spyOn(f.eventBus, "notifySubscribers").mockImplementation(() => { throw error; });
    await expect(f.seat.stopSeat({ seatRef: f.session.sessionName, reason: "test" })).rejects.toBe(error);
  });
  it("leaves the scope alone when the terminal stop throws without confirming its target", async () => {
    const f = fixture();
    f.kill.mockImplementation(async (_name, before) => { await before?.(); throw new Error("terminal stop threw"); });
    const result = JSON.parse(JSON.stringify(await f.seat.stopSeat({ seatRef: f.session.sessionName, reason: "test", stopScopes: true })));
    expect(result).toMatchObject({ ok: false, code: "stop_uncertain", scopeStop: { state: "unverified", unit: UNIT } });
    expect(result.message).toContain("terminal stop threw");
    expect(f.effects).toEqual([]);
  });
  it.each(["selection", "guard_target_changed", "guard_target_unknown", "guard_lease_required"] as const)("leaves the scope alone after post-kill %s changes independently of the public code", async changed => {
    const f = fixture();
    const guard = new SeatDeliveryGuard(f.db, target => resolveGuardTarget(f.db, target));
    guard.recoverActivation(); f.adapter.deliveryGuard = guard;
    const selected = f.seat.stopPrecondition(f.session.sessionName);
    if (!("expected" in selected)) throw new Error(JSON.stringify(selected));
    let killed = false;
    const check = guard.checkInput.bind(guard);
    vi.spyOn(guard, "checkInput").mockImplementation(target => {
      if (killed && changed !== "selection") throw new DeliveryGuardError(changed, "changed after kill");
      return check(target);
    });
    f.kill.mockImplementation(async (_name, before) => {
      await before?.(); killed = true; f.effects.push("session stopped");
      if (changed === "selection") f.sessionRegistry.registerSession(f.node.id, "replacement@scope-fixture");
      return { ok: true };
    });
    const result = await f.seat.stopSeat({ seatRef: f.session.sessionName, reason: "test", stopScopes: true, expected: selected.expected });
    expect(result).toMatchObject({ ok: false, code: changed === "selection" || changed === "guard_target_changed" ? "selection_changed" : "stop_uncertain",
      partialEffect: true, scopeStop: { state: "unverified", unit: UNIT } });
    expect(f.effects).toEqual(["session stopped"]);
  });
  it.each([false, true])("leaves the scope alone after a finalization target refusal (checked=%s)", async checked => {
    const f = fixture();
    const guard = new SeatDeliveryGuard(f.db, target => resolveGuardTarget(f.db, target));
    guard.recoverActivation(); f.adapter.deliveryGuard = guard;
    const selected = f.seat.stopPrecondition(f.session.sessionName);
    if (!("expected" in selected)) throw new Error(JSON.stringify(selected));
    vi.spyOn(guard, "rebindLifecycle").mockImplementation(() => { throw new DeliveryGuardError("guard_target_unknown", "finalization target unknown"); });
    const result = await f.seat.stopSeat({ seatRef: f.session.sessionName, reason: "test", stopScopes: true,
      ...(checked ? { expected: selected.expected } : {}) });
    expect(result).toMatchObject({ ok: false, code: "stop_uncertain", scopeStop: { state: "unverified", unit: UNIT } });
    expect(f.effects).toEqual(["session stopped"]);
  });
  it("returns a failed report if the scope operation itself throws", async () => {
    const f = fixture();
    vi.spyOn(f.adapter, "stopSeatScope").mockRejectedValue(new Error("scope operation threw"));
    const result = JSON.parse(JSON.stringify(await f.seat.stopSeat({ seatRef: f.session.sessionName, reason: "test", stopScopes: true })));
    expect(result).toMatchObject({ ok: false, code: "scope_stop_failed", scopeStop: { state: "failed", unit: UNIT } });
    expect(result.message).toContain("scope operation threw");
  });
  it("collects a thrown scope operation as a failed report on down", async () => {
    const f = fixture();
    vi.spyOn(f.adapter, "stopSeatScope").mockRejectedValue(new Error("scope operation threw"));
    const result = JSON.parse(JSON.stringify(await f.down.teardown(f.rig.id, { force: true, stopScopes: true })));
    expect(result.scopeStops).toEqual([expect.objectContaining({ state: "failed", unit: UNIT })]);
    expect(result.errors.join(" ")).toContain("scope operation threw");
  });
  it.each(["persistence", "finalization"])("a checked post-kill %s failure needs no second stop-intent write", async phase => {
    const f = fixture();
    const guard = new SeatDeliveryGuard(f.db, target => resolveGuardTarget(f.db, target));
    guard.recoverActivation(); f.adapter.deliveryGuard = guard;
    const precondition = f.seat.stopPrecondition(f.session.sessionName);
    if (!("expected" in precondition)) throw new Error(JSON.stringify(precondition));
    const record = f.sessionRegistry.requestStop.bind(f.sessionRegistry);
    const request = vi.spyOn(f.sessionRegistry, "requestStop").mockImplementationOnce((...args) => record(...args))
      .mockImplementation(() => { throw new Error("bookkeeping unavailable after kill"); });
    if (phase === "persistence") vi.spyOn(f.eventBus, "persistWithinTransaction").mockImplementation(() => { throw new Error("persist failed"); });
    else vi.spyOn(f.eventBus, "notifySubscribers").mockImplementation(() => { throw new Error("finalize failed"); });
    const result = await f.seat.stopSeat({ seatRef: f.session.sessionName, reason: "test", stopScopes: true, expected: precondition.expected });
    expect(result).toMatchObject({ ok: false, code: "stop_uncertain", scopeStop: { state: "stopped", unit: UNIT } });
    expect(request).toHaveBeenCalledTimes(1);
    expect(f.effects[1]).toContain(`stop -- ${UNIT}`);
  });
  it.each(["session", "scope"])("reports partial failure of the %s separately", async failure => {
    const f = fixture();
    if (failure === "session") f.kill.mockImplementation(async (_name, before) => {
      await before?.(); return { ok: false, code: "unknown", message: "session failure" };
    });
    else vi.spyOn(f.adapter, "stopSeatScope").mockResolvedValue({ state: "failed", unit: UNIT, message: `Scope ${UNIT} failed` });
    const result = await f.seat.stopSeat({ seatRef: f.session.sessionName, reason: "test", stopScopes: true });
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ scopeStop: { state: failure === "scope" ? "failed" : "stopped", unit: UNIT } });
    if (!result.ok) expect(result.message).toContain(failure === "scope" ? "Session stopped" : "Session stop failed");
    expect(f.db.prepare("SELECT intentionally_stopped FROM sessions WHERE id=?").get(f.session.id)).toEqual({ intentionally_stopped: 1 });
  });
  it("reports an unscoped seat without touching a shared scope", async () => {
    const f = fixture();
    f.adapter.procRead = async path => path.endsWith("/stat") ? `42 (shell) S ${Array(18).fill("0").join(" ")} 100 0`
      : "0::/user.slice/openrig-tmux-server.scope\n";
    expect(await f.seat.stopSeat({ seatRef: f.session.sessionName, reason: "test", stopScopes: true }))
      .toMatchObject({ ok: true, scopeStop: { state: "not_scoped" } });
    expect(f.effects).toEqual(["session stopped"]);
  });
  it("keeps default down unchanged and reports scopes only when requested", async () => {
    const f = fixture();
    expect(await f.down.teardown(f.rig.id, { force: true })).not.toHaveProperty("scopeStops");
    expect(f.effects).toEqual(["session stopped"]);
  });
  it("reports an empty scope result when all session probes fail before cleanup", async () => {
    const f = fixture();
    vi.mocked(f.adapter.probeSession).mockRejectedValue(new Error("fixture probe unavailable"));
    const result = await f.down.teardown(f.rig.id, { force: true, stopScopes: true });
    expect(result.scopeStops).toEqual([]);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(f.effects).toEqual([]);
  });
  it.each(["external_cli", "claimed"])("reports no scope cleanup when the only live seat is %s", async kind => {
    const f = fixture();
    if (kind === "external_cli") f.sessionRegistry.updateBinding(f.node.id, { attachmentType: "external_cli" });
    else f.db.prepare("UPDATE sessions SET origin='claimed' WHERE id=?").run(f.session.id);
    const release = vi.fn(async () => ({ ok: true as const }));
    const down = new RigTeardownOrchestrator({ ...f, releaseClaimedSession: release });
    const result = await down.teardown(f.rig.id, { force: true, stopScopes: true });
    expect(result).toMatchObject({ scopeStops: [], errors: [], sessionsKilled: 0 });
    expect(f.effects).toEqual([]);
    expect(release).toHaveBeenCalledTimes(kind === "claimed" ? 1 : 0);
  });
  it("down cleans only its stopped sessions and reports a repeated down without rediscovery", async () => {
    const f = fixture();
    expect(await f.down.teardown(f.rig.id, { force: true, stopScopes: true }))
      .toMatchObject({ sessionsKilled: 1, errors: [], scopeStops: [{ session: f.session.sessionName, state: "stopped", unit: UNIT }] });
    expect(await f.down.teardown(f.rig.id, { stopScopes: true })).toMatchObject({ alreadyStopped: true, errors: [] });
    expect(f.effects).toHaveLength(2);
  });
  it.each([false, true])("carries a graceful root exit's scope only when its process was unchanged (changed=%s)", async changed => {
    const f = fixture("claude-code");
    const pane = new Pane([{ ...claude(), ppid: 1 }], 200);
    pane.session = f.session.sessionName;
    Object.assign(f.adapter, pane.tmux());
    vi.spyOn(f.adapter, "getSessionEnv").mockResolvedValue(f.node.id);
    // Model the same final callback boundary as the real adapter's guarded kill.
    vi.spyOn(f.adapter, "killSession").mockImplementation(async (_name, before): Promise<TmuxResult> => {
      await before?.(); f.effects.push("session stopped"); return { ok: true };
    });
    if (changed) pane.beforeRuntimeEffect = () => { pane.rows = [{ ...claude(T("59")), ppid: 1 }]; };
    const down = new RigTeardownOrchestrator({ ...f, tmuxAdapter: f.adapter, listProcesses: pane.list, runtimeExitTiming: timing });
    const result = await down.teardown(f.rig.id, { stopScopes: true });
    expect(result.scopeStops?.[0]).toMatchObject({ state: changed ? "unverified" : "stopped", unit: UNIT });
    expect(f.effects.filter(effect => effect.includes("systemctl"))).toHaveLength(changed ? 0 : 1);
    if (!changed) expect(pane.dead).toBe(true);
  });
  it.each(["unrecognised", "shell"])("uses guarded pane cleanup when no native exit was sent (%s)", async kind => {
    const f = fixture("claude-code");
    const pane = new Pane([{ ...claude(), ppid: 1,
      command: kind === "shell" ? "-bash" : "/bin/sleep 120", executableName: kind === "shell" ? "bash" : "sleep" }], 200);
    pane.session = f.session.sessionName;
    Object.assign(f.adapter, pane.tmux());
    vi.spyOn(f.adapter, "getSessionEnv").mockResolvedValue(f.node.id);
    vi.spyOn(f.adapter, "killSession").mockImplementation(async (_name, before): Promise<TmuxResult> => {
      await before?.(); f.effects.push("session stopped"); return { ok: true };
    });
    const result = await new RigTeardownOrchestrator({ ...f, tmuxAdapter: f.adapter, listProcesses: pane.list, runtimeExitTiming: timing })
      .teardown(f.rig.id, { stopScopes: true });
    expect(result).toMatchObject({ sessionsKilled: 1, errors: [], scopeStops: [{ state: "stopped", unit: UNIT }] });
    expect(result.runtimeExits?.[0]).toMatchObject({ path: kind === "shell" ? "graceful" : "unverified",
      detail: expect.stringContaining(kind === "shell" ? "only its shell" : "couldn't be identified") });
    expect(pane.effects).toEqual([]);
    expect(f.effects.filter(effect => effect.includes("systemctl"))).toHaveLength(1);
  });
  it("does not recapture from the pane after sending a native exit whose end is unproven", async () => {
    const f = fixture("claude-code");
    const pane = new Pane([{ ...claude(), ppid: 1 }], 200);
    pane.session = f.session.sessionName;
    pane.runtimeIgnores.add("TERM"); pane.runtimeIgnores.add("KILL");
    Object.assign(f.adapter, pane.tmux());
    vi.spyOn(f.adapter, "getSessionEnv").mockResolvedValue(f.node.id);
    vi.spyOn(f.adapter, "killSession").mockImplementation(async (_name, before): Promise<TmuxResult> => {
      await before?.(); f.effects.push("session stopped"); return { ok: true };
    });
    const result = await new RigTeardownOrchestrator({ ...f, tmuxAdapter: f.adapter, listProcesses: pane.list, runtimeExitTiming: timing })
      .teardown(f.rig.id, { stopScopes: true });
    expect(result.scopeStops?.[0]).toMatchObject({ state: "unverified", unit: UNIT });
    expect(result.errors).toHaveLength(1);
    expect(pane.effects).toContain("TERM 200");
    expect(f.effects.filter(effect => effect.includes("systemctl"))).toHaveLength(0);
  });
  it.each(["twice", "catch after capture", "catch after refusal"])("keeps a known unit when native-exit verification fails (%s)", async phase => {
    const f = fixture(phase === "catch after capture" ? "claude-code" : "codex");
    const captured = await f.adapter.captureSeatScope("%1", f.node.id);
    if (captured.state !== "captured") throw new Error(JSON.stringify(captured));
    const pane = phase === "catch after capture" ? new Pane([{ ...claude(), ppid: 1 }], 200) : codexPane();
    pane.session = f.session.sessionName;
    Object.assign(f.adapter, pane.tmux());
    vi.spyOn(f.adapter, "getSessionEnv").mockResolvedValue(f.node.id);
    vi.spyOn(f.adapter, "captureSeatScope").mockImplementation(async () => {
      if (phase !== "catch after capture") pane.server = null;
      return captured;
    });
    if (phase !== "twice") vi.spyOn(f.adapter, "signalPaneRuntime").mockRejectedValue(new Error("native exit failed"));
    const stopScope = vi.spyOn(f.adapter, "stopSeatScope");
    const result = await new RigTeardownOrchestrator({ ...f, listProcesses: pane.list, runtimeExitTiming: timing })
      .teardown(f.rig.id, { stopScopes: true });
    expect(result.runtimeExits?.[0]).toMatchObject({ path: "unverified" });
    expect(result.scopeStops).toEqual([expect.objectContaining({ session: f.session.sessionName, state: "unverified", unit: UNIT })]);
    expect(result.errors.join(" ")).toContain(UNIT);
    expect(stopScope).not.toHaveBeenCalled();
    if (phase === "twice") expect(pane.effects).toEqual(["refused type /exit", "refused TERM 300"]);
  });
  for (const stopScopes of [false, true]) it.each([1, 2])("contains native-exit precheck %s errors only with scope reports (stopScopes=" + stopScopes + ")", async read => {
    const f = fixture("claude-code");
    const laterNode = f.rigRepo.addNode(f.rig.id, "later", { runtime: "claude-code" });
    const later = f.sessionRegistry.registerSession(laterNode.id, "later@scope-fixture");
    f.sessionRegistry.updateStatus(later.id, "running");
    f.sessionRegistry.updateStartupStatus(later.id, "ready");
    f.sessionRegistry.updateBinding(laterNode.id, { attachmentType: "tmux", tmuxSession: later.sessionName, tmuxPane: "%2" });
    const pane = new Pane([{ ...claude(), ppid: 1 }], 200);
    pane.session = f.session.sessionName;
    Object.assign(f.adapter, pane.tmux());
    vi.spyOn(f.adapter, "getSessionEnv").mockResolvedValue(f.node.id);
    let nativeExitStarted = false, laterReads = 0;
    const terminal = pane.tmux().paneTerminal;
    vi.spyOn(f.adapter, "paneTerminal").mockImplementation(async target => { nativeExitStarted = true; return terminal(target); });
    const binding = f.sessionRegistry.getBindingForNode.bind(f.sessionRegistry);
    const error = new Error("native precheck failed");
    vi.spyOn(f.sessionRegistry, "getBindingForNode").mockImplementation(nodeId => {
      if (nodeId === laterNode.id && nativeExitStarted && ++laterReads === read) throw error;
      return binding(nodeId);
    });
    const stopScope = vi.spyOn(f.adapter, "stopSeatScope");
    const stopping = new RigTeardownOrchestrator({ ...f, listProcesses: pane.list, runtimeExitTiming: timing })
      .teardown(f.rig.id, { stopScopes });
    if (!stopScopes) {
      await expect(stopping).rejects.toBe(error);
      await vi.waitFor(() => expect(pane.dead).toBe(true));
      expect(stopScope).not.toHaveBeenCalled();
      return;
    }
    const result = await stopping;
    expect(result.runtimeExits).toContainEqual(expect.objectContaining({ session: later.sessionName, path: "unverified", detail: expect.stringContaining(error.message) }));
    expect(result.scopeStops).toContainEqual(expect.objectContaining({ session: f.session.sessionName, state: "stopped", unit: UNIT }));
    expect(result.scopeStops).toContainEqual(expect.objectContaining({ session: later.sessionName, state: "unverified" }));
    expect(stopScope).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ unit: UNIT }));
  });
});
