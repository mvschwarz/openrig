import { afterAll, beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { startupRevision } from "../src/routes/startup.js";
import { bootKernelIfNeeded, defaultProbeRuntimes, kernelBootRetry, type KernelBootDeps } from "../src/domain/kernel-boot.js";
import { KernelBootTracker } from "../src/domain/kernel-boot-tracker.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import type { EventBus } from "../src/domain/event-bus.js";
import type { BootstrapOrchestrator } from "../src/domain/bootstrap-orchestrator.js";
import { fileURLToPath } from "node:url";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyCodexPaneProcess, verifyPaneIdleShell } from "../src/domain/native-process-lineage.js";
vi.mock("../src/domain/native-process-lineage.js", async (original) => {
  const actual = await original<typeof import("../src/domain/native-process-lineage.js")>();
  return { ...actual, verifyCodexPaneProcess: vi.fn(actual.verifyCodexPaneProcess), verifyPaneIdleShell: vi.fn(actual.verifyPaneIdleShell) };
});
vi.mock("../src/domain/kernel-boot.js", async (original) => ({ ...await original<typeof import("../src/domain/kernel-boot.js")>(), defaultProbeRuntimes: vi.fn(async () => ({ codex: "ok", claudeCode: "ok" })) }));

describe("startup consent and effect boundary", () => {
  let db: ReturnType<typeof createFullTestDb>;
  let setup: ReturnType<typeof createTestApp>;
  beforeEach(() => { db = createFullTestDb(); setup = createTestApp(db); vi.mocked(defaultProbeRuntimes).mockResolvedValue({ codex: "ok", claudeCode: "ok" }); });
  afterEach(() => { vi.restoreAllMocks(); db.close(); });
  function seat() {
    const rig = setup.rigRepo.createRig("selected");
    const node = setup.rigRepo.addNode(rig.id, "operator.agent", { runtime: "codex", model: "configured-model" });
    const session = setup.sessionRegistry.registerSession(node.id, "operator-agent@selected");
    setup.sessionRegistry.updateBinding(node.id, { tmuxSession: session.sessionName, tmuxPane: "%1" });
    setup.tmuxAdapter.probeSession = vi.fn(async () => ({ state: "absent" as const }));
    return { rig, node, session };
  }
  function post(rigId: string, revision: string, action = "fresh") {
    return setup.app.request(`/api/startup/${rigId}/operator.agent`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, revision }) });
  }
  it("prepares the installed kernel definition once without launching any occupant", async () => {
    setup = createTestApp(db, { podInstantiatorFsOps: { exists: existsSync, readFile: (path) => readFileSync(path, "utf8") } });
    const request = () => setup.app.request("/api/startup/kernel", { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ runtime: "codex" }) });
    const first = await request();
    const body = await first.json();
    expect(body).toMatchObject({ ok: true, rigId: expect.any(String) });
    expect(first.status).toBe(200);
    expect(setup.rigRepo.getRig(body.rigId)!.nodes.map((node) => node.logicalId).sort())
      .toEqual(["advisor.lead", "operator.agent", "operator.human", "queue.worker"]);
    expect(setup.sessionRegistry.getSessionsForRig(body.rigId)).toEqual([]);
    expect(setup.tmuxAdapter.createSession).not.toHaveBeenCalled();
    const second = await request();
    expect(await second.json()).toMatchObject({ ok: true, rigId: body.rigId, reused: true });
  });
  it("prepares a new kernel in the workspace's own kernel folder, outside its projects", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "startup-kernel-ws-"));
    const saved = process.env["OPENRIG_WORKSPACE_ROOT"];
    process.env["OPENRIG_WORKSPACE_ROOT"] = workspace;
    try {
      setup = createTestApp(db, { podInstantiatorFsOps: { exists: existsSync, readFile: (path) => readFileSync(path, "utf8") } });
      const response = await setup.app.request("/api/startup/kernel", { method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ runtime: "claude-code" }) });
      const body = await response.json();
      expect(body).toMatchObject({ ok: true, rigId: expect.any(String) });
      // Every seat works in `<workspace.root>/kernel`, beside `<workspace.root>/projects` rather than above it, so the
      // guidance a seat writes in its directory isn't read by project seats. Nothing else is written in the workspace.
      const cwds = setup.rigRepo.getRig(body.rigId)!.nodes.map((node) => node.cwd);
      expect(new Set(cwds)).toEqual(new Set([join(workspace, "kernel")]));
      expect(statSync(join(workspace, "kernel")).isDirectory()).toBe(true);
      expect(readdirSync(workspace)).toEqual(["kernel"]);
    } finally {
      if (saved === undefined) delete process.env["OPENRIG_WORKSPACE_ROOT"]; else process.env["OPENRIG_WORKSPACE_ROOT"] = saved;
      rmSync(workspace, { recursive: true, force: true });
    }
  });
  /** The daemon's boot stopped at auth_blocked (nobody signed in at start), on the tracker and retry the app is given. Its
   *  bootstrap, once a sign-in lets the boot run again, is held until `settle`: it creates no rig while it runs. */
  async function authBlockedDaemon() {
    let signedIn = false;
    let settle: ((result: { errors: string[] }) => void) | undefined;
    const bootstrap = { bootstrap: vi.fn(() => new Promise((resolve) => { settle = resolve; })) } as unknown as BootstrapOrchestrator;
    const rigRepo = new RigRepository(db), sessionRegistry = new SessionRegistry(db);
    const eventBus = { emit: () => undefined } as unknown as EventBus;
    const tracker = new KernelBootTracker({ eventBus, sessionRegistry, rigRepo, degradedTimeoutMs: 0 });
    const workspace = mkdtempSync(join(tmpdir(), "startup-kernel-boot-"));
    bootDirs.push(workspace);
    const deps: KernelBootDeps & { tracker: KernelBootTracker } = { tracker, rigRepo, sessionRegistry, eventBus, bootstrapOrchestrator: bootstrap,
      specsDir: fileURLToPath(new URL("../specs", import.meta.url)), cwdOverride: workspace, log: () => {}, degradedTimeoutMs: 0,
      probeRuntimes: async () => signedIn ? { claudeCode: "unavailable", codex: "ok" } : { claudeCode: "unavailable", codex: "unavailable" } };
    await bootKernelIfNeeded(deps);
    expect(tracker.getStatus().kernelState).toBe("auth_blocked");
    return { tracker, deps, bootstrap: (bootstrap as unknown as { bootstrap: ReturnType<typeof vi.fn> }).bootstrap,
      signIn: () => { signedIn = true; }, settle: (result: { errors: string[] }) => settle!(result) };
  }
  const bootDirs: string[] = [];
  afterAll(() => { for (const dir of bootDirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  const prepareKernel = () => setup.app.request("/api/startup/kernel", { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ runtime: "codex" }) });
  const withDaemon = (appDeps: Record<string, unknown>) => {
    setup = createTestApp(db, { podInstantiatorFsOps: { exists: existsSync, readFile: (path) => readFileSync(path, "utf8") }, appDeps });
  };
  it("while the boot run again after a sign-in is still creating its kernel, the TUI's kernel setup waits and prepares no second one", async () => {
    const daemon = await authBlockedDaemon();
    withDaemon({ kernelBootTracker: daemon.tracker, retryKernelBoot: kernelBootRetry(daemon.deps) });
    daemon.signIn();
    // The boot answers at once with booting; its bootstrap goes on after the request (and its lock) ended.
    expect(await (await setup.app.request("/api/kernel/boot", { method: "POST" })).json()).toMatchObject({ started: true, kernel_state: "booting" });
    expect(daemon.bootstrap).toHaveBeenCalledOnce();
    const during = await prepareKernel();
    expect(during.status).toBe(409);
    expect(await during.json()).toMatchObject({ ok: false, code: "operation_in_progress" });
    expect(setup.rigRepo.findRigsByName("kernel")).toEqual([]);
    // Once that bootstrap returns (here without a kernel), the setup goes ahead and prepares the one kernel.
    daemon.settle({ errors: ["fixture: the bootstrap created no rig"] });
    await vi.waitFor(() => expect(daemon.tracker.getStatus().kernelState).toBe("bootstrap_failed"));
    const after = await prepareKernel();
    expect(await after.json()).toMatchObject({ ok: true, rigId: expect.any(String) });
    expect(setup.rigRepo.findRigsByName("kernel")).toHaveLength(1);
  });
  it("while the daemon start's own kernel bootstrap is running, the TUI's kernel setup waits", async () => {
    const tracker = new KernelBootTracker({ eventBus: { emit: () => undefined } as unknown as EventBus, sessionRegistry: new SessionRegistry(db),
      rigRepo: new RigRepository(db), degradedTimeoutMs: 0 });
    tracker.startBooting("rig-codex-only.yaml", new Promise(() => {}));
    withDaemon({ kernelBootTracker: tracker });
    const response = await prepareKernel();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "operation_in_progress" });
    expect(setup.rigRepo.findRigsByName("kernel")).toEqual([]);
  });
  it("after preparing a kernel, the kernel status follows its seats as they start", async () => {
    const { tracker, deps } = await authBlockedDaemon();
    withDaemon({ kernelBootTracker: tracker, retryKernelBoot: kernelBootRetry(deps) });
    const body = await (await prepareKernel()).json();
    expect(tracker.getStatus().kernelState).toBe("skipped");
    const node = setup.rigRepo.getRig(body.rigId)!.nodes.find((entry) => entry.logicalId === "operator.agent")!;
    const session = setup.sessionRegistry.registerSession(node.id, "operator-agent@kernel");
    setup.sessionRegistry.updateStatus(session.id, "running");
    setup.sessionRegistry.updateStartupStatus(session.id, "ready");
    // One of its four seats is up: the status follows it, instead of staying skipped until the daemon restarts.
    expect((await (await setup.app.request("/api/kernel/status")).json()).kernel_state).toBe("partial_ready");
  });
  it("a Claude kernel prepared on a sign-in check that couldn't decide is followed with that note", async () => {
    const note = "Claude's sign-in wasn't confirmed: this daemon was started by a command Claude Code ran.";
    vi.mocked(defaultProbeRuntimes).mockResolvedValue({ codex: "unavailable", claudeCode: "unconfirmed", claudeCodeNote: note });
    const { tracker, deps } = await authBlockedDaemon();
    withDaemon({ kernelBootTracker: tracker, retryKernelBoot: kernelBootRetry(deps) });
    const prepared = await setup.app.request("/api/startup/kernel", { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ runtime: "claude-code" }) });
    expect(await prepared.json()).toMatchObject({ ok: true, rigId: expect.any(String) });
    // Red before: the status followed the new kernel with nothing to say its Claude sign-in wasn't confirmed, so it could read
    // ready once its seats did.
    expect(await (await setup.app.request("/api/kernel/status")).json()).toMatchObject({ kernel_state: "skipped", sign_in_unconfirmed: note });
  });
  it("a Codex kernel the TUI prepares carries no Claude sign-in note", async () => {
    vi.mocked(defaultProbeRuntimes).mockResolvedValue({ codex: "ok", claudeCode: "unconfirmed", claudeCodeNote: "Claude's sign-in wasn't confirmed." });
    const { tracker, deps } = await authBlockedDaemon();
    withDaemon({ kernelBootTracker: tracker, retryKernelBoot: kernelBootRetry(deps) });
    expect(await (await prepareKernel()).json()).toMatchObject({ ok: true });
    expect(await (await setup.app.request("/api/kernel/status")).json()).not.toHaveProperty("sign_in_unconfirmed");
  });
  it("after preparing a kernel, the daemon's kernel status no longer reads auth_blocked", async () => {
    const { tracker, deps, bootstrap } = await authBlockedDaemon();
    setup = createTestApp(db, { podInstantiatorFsOps: { exists: existsSync, readFile: (path) => readFileSync(path, "utf8") },
      appDeps: { kernelBootTracker: tracker, retryKernelBoot: kernelBootRetry(deps) } });
    const response = await setup.app.request("/api/startup/kernel", { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ runtime: "codex" }) });
    expect(await response.json()).toMatchObject({ ok: true, rigId: expect.any(String) });
    // The boot ran again and found the prepared kernel: it isn't booted a second time, and nothing reads auth_blocked.
    expect(tracker.getStatus()).toMatchObject({ kernelState: "skipped", detail: "kernel rig already managed" });
    expect((await (await setup.app.request("/api/kernel/status")).json()).kernel_state).toBe("skipped");
    expect(bootstrap).not.toHaveBeenCalled();
  });
  it("the kernel boot again and the TUI's kernel setup share one lock", async () => {
    const { tracker } = await authBlockedDaemon();
    let finish!: () => void;
    const retry = vi.fn(() => new Promise<{ started: boolean }>((resolve) => { finish = () => resolve({ started: true }); }));
    setup = createTestApp(db, { podInstantiatorFsOps: { exists: existsSync, readFile: (path) => readFileSync(path, "utf8") },
      appDeps: { kernelBootTracker: tracker, retryKernelBoot: retry } });
    const boot = setup.app.request("/api/kernel/boot", { method: "POST" });
    await vi.waitFor(() => expect(retry).toHaveBeenCalledOnce());
    const setupWhileBooting = await setup.app.request("/api/startup/kernel", { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ runtime: "codex" }) });
    expect(setupWhileBooting.status).toBe(409);
    expect(await setupWhileBooting.json()).toMatchObject({ code: "operation_in_progress" });
    expect(setup.rigRepo.findRigsByName("kernel")).toEqual([]);
    finish();
    expect((await boot).status).toBe(200);
  });
  it("rejects a changed occupant or model before invoking fresh launch", async () => {
    const { rig, node } = seat(); const revision = startupRevision(db, node);
    db.prepare("UPDATE nodes SET model = ? WHERE id = ?").run("changed-model", node.id);
    const launch = vi.spyOn(SeatLifecycleService.prototype, "launchFresh");
    const response = await post(rig.id, revision);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "selection_changed" });
    expect(launch).not.toHaveBeenCalled();
  });
  it("does not replace an unprobeable pane", async () => {
    const { rig, node } = seat();
    vi.mocked(setup.tmuxAdapter.probeSession).mockRejectedValue(new Error("tmux unavailable"));
    const launch = vi.spyOn(SeatLifecycleService.prototype, "launchFresh");
    const response = await post(rig.id, startupRevision(db, node));
    expect(await response.json()).toMatchObject({ ok: false, code: "unverified" });
    expect(launch).not.toHaveBeenCalled();
  });
  it("checks provider prerequisite before fresh and keeps stored model/history", async () => {
    const { rig, node, session } = seat();
    vi.mocked(defaultProbeRuntimes).mockResolvedValue({ codex: "unavailable", claudeCode: "ok" });
    const launch = vi.spyOn(SeatLifecycleService.prototype, "launchFresh");
    const response = await post(rig.id, startupRevision(db, node));
    expect(await response.json()).toMatchObject({ code: "provider_prerequisite", freshAllowed: false });
    expect(launch).not.toHaveBeenCalled();
    expect(setup.rigRepo.getRig(rig.id)!.nodes[0]!.model).toBe("configured-model");
    expect(setup.sessionRegistry.getSessionsForRig(rig.id).map((s) => s.id)).toEqual([session.id]);
    const readback = await setup.app.request(`/api/startup/${rig.id}`);
    expect((await readback.json()).seats[0]).toMatchObject({ freshAllowed: false, prerequisite: expect.stringContaining("unauthenticated") });
  });
  it("lets a start go on when the provider's sign-in check couldn't decide, refusing only a confirmed unavailable one", async () => {
    const { rig, node } = seat();
    vi.mocked(defaultProbeRuntimes).mockResolvedValue({ codex: "unconfirmed", claudeCode: "unavailable" });
    const launch = vi.spyOn(SeatLifecycleService.prototype, "launchFresh").mockResolvedValue({ ok: true } as never);
    const response = await post(rig.id, startupRevision(db, node));
    expect(await response.json()).not.toMatchObject({ code: "provider_prerequisite" });
    expect(launch).toHaveBeenCalledTimes(1);
    const readback = await setup.app.request(`/api/startup/${rig.id}`);
    expect((await readback.json()).seats[0]).not.toHaveProperty("prerequisite");
  });
  it("shares one in-flight provider probe between concurrent reads and keeps a fresh probe on the start choice", async () => {
    const { rig, node } = seat();
    let settle!: () => void;
    vi.mocked(defaultProbeRuntimes).mockClear().mockImplementationOnce(() => new Promise((resolve) => {
      settle = () => resolve({ codex: "ok", claudeCode: "ok" });
    }));
    const reads = [setup.app.request(`/api/startup/${rig.id}`), setup.app.request(`/api/startup/${rig.id}`),
      setup.app.request("/api/startup/prerequisites")];
    await vi.waitFor(() => expect(settle).toBeTypeOf("function"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(defaultProbeRuntimes).toHaveBeenCalledTimes(1);
    settle();
    const bodies = await Promise.all((await Promise.all(reads)).map((response) => response.json()));
    expect(bodies[0].seats[0]).toMatchObject({ freshAllowed: true });
    expect(bodies[1].seats[0]).toMatchObject({ freshAllowed: true });
    expect(bodies[2]).toEqual({ codex: "ok", claudeCode: "ok" });
    // Nothing is kept once the probe settles: the next read and the start choice each probe again.
    await setup.app.request(`/api/startup/${rig.id}`);
    expect(defaultProbeRuntimes).toHaveBeenCalledTimes(2);
    vi.spyOn(SeatLifecycleService.prototype, "launchFresh").mockResolvedValue({ ok: true } as never);
    await post(rig.id, startupRevision(db, node));
    expect(defaultProbeRuntimes).toHaveBeenCalledTimes(3);
  });
  it("observes a rig's seats concurrently, a few at a time", async () => {
    const rig = setup.rigRepo.createRig("wide");
    for (let i = 0; i < 9; i++) setup.rigRepo.addNode(rig.id, `pod.seat${i}`, { runtime: "terminal" });
    let inFlight = 0, peak = 0;
    setup.tmuxAdapter.probeSession = vi.fn(async () => {
      inFlight++; peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return { state: "absent" as const };
    });
    const body = await (await setup.app.request(`/api/startup/${rig.id}`)).json();
    expect(body.seats).toHaveLength(9);
    expect(body.seats.map((entry: { observed: { state: string } }) => entry.observed.state)).toEqual(Array(9).fill("stopped"));
    expect(setup.tmuxAdapter.probeSession).toHaveBeenCalledTimes(9);
    expect(peak).toBe(4);
  });
  // After `rig seat stop` or `rig seat clean` (no binding row), the review looks for the seat where restore would launch it: the
  // name its newest OpenRig-launched session ran under. An adopted newest session names nothing to keep, so it still derives.
  it("looks for a seat with no binding under the name it last ran under; an adopted newest session still derives", async () => {
    const { rig, node, session } = seat();
    setup.sessionRegistry.updateStatus(session.id, "exited");
    setup.sessionRegistry.clearBinding(node.id);
    const chosen = setup.sessionRegistry.registerSession(node.id, "desk@selected");
    setup.sessionRegistry.updateStatus(chosen.id, "exited");
    const observed = async () => (await (await setup.app.request(`/api/startup/${rig.id}`)).json()).seats[0].observed;
    expect(await observed()).toMatchObject({ state: "stopped", sessionName: "desk@selected" });
    expect(setup.tmuxAdapter.probeSession).toHaveBeenLastCalledWith("desk@selected");
    setup.sessionRegistry.registerClaimedSession(node.id, "found-terminal");
    setup.sessionRegistry.clearBinding(node.id);
    expect(await observed()).toMatchObject({ state: "stopped", sessionName: "r00-selected-operator_agent" });
  });
  // The fresh and continue actions find the seat by its own address in its current rig. A kept name can be any name the seat
  // was given, another rig's spelling included, and the seat lookup reads a name by its rig.
  it("starts a seat fresh by its own address, not by a kept name spelled for another rig", async () => {
    const { rig, node, session } = seat();
    setup.sessionRegistry.updateStatus(session.id, "exited");
    setup.sessionRegistry.clearBinding(node.id);
    const kept = setup.sessionRegistry.registerSession(node.id, "agent@previous");
    setup.sessionRegistry.updateStatus(kept.id, "exited");
    const other = setup.rigRepo.addNode(setup.rigRepo.createRig("previous").id, "agent", { runtime: "codex" });
    let resolved: string | undefined;
    vi.spyOn(SeatLifecycleService.prototype, "launchFresh").mockImplementation(async function (this: unknown, input: { seatRef: string }) {
      resolved = (this as { resolveSeat(ref: string): { nodeId?: string } }).resolveSeat(input.seatRef).nodeId;
      return { ok: false, code: "launch_unavailable", message: "Stopped here by the test." } as never;
    });
    expect((await post(rig.id, startupRevision(db, node))).status).toBe(409);
    expect(resolved).toBe(node.id);
    expect(resolved).not.toBe(other.id);
  });
  // A seat with no pod is found by its logical id at its rig (agent@selected). Its derived terminal name (r00-selected-agent)
  // isn't a reference the lifecycle resolves to it: a reference with no rig matches only seats' latest session names.
  describe("a seat with no pod is found by its logical id at its rig", () => {
    function flatSeat(variant: "kept" | "taken") {
      const rig = setup.rigRepo.createRig("selected");
      const node = setup.rigRepo.addNode(rig.id, "agent", { runtime: "codex" });
      if (variant === "kept") {
        const kept = setup.sessionRegistry.registerSession(node.id, "r41-kept");
        setup.sessionRegistry.updateStatus(kept.id, "exited");
      } else {
        const other = setup.rigRepo.addNode(setup.rigRepo.createRig("elsewhere").id, "worker", { runtime: "codex" });
        setup.sessionRegistry.registerSession(other.id, "r00-selected-agent");
      }
      setup.tmuxAdapter.probeSession = vi.fn(async () => ({ state: "absent" as const }));
      return { rig, node };
    }
    it.each([
      ["fresh", "kept", "when it last ran under another name"],
      ["fresh", "taken", "when another seat last ran under its derived terminal name"],
      ["continue", "kept", "when it last ran under another name"],
      ["continue", "taken", "when another seat last ran under its derived terminal name"],
    ] as const)("%s, %s: %s", async (action, variant) => {
      const { rig, node } = flatSeat(variant);
      let resolved: string | null | undefined = null;
      vi.spyOn(SeatLifecycleService.prototype, action === "fresh" ? "launchFresh" : "continueStartup").mockImplementation(async function (this: unknown, input: unknown) {
        const ref = typeof input === "string" ? input : (input as { seatRef: string }).seatRef;
        resolved = (this as { resolveSeat(ref: string): { nodeId?: string } }).resolveSeat(ref).nodeId;
        return { ok: false, code: "launch_unavailable", message: "Stopped here by the test." } as never;
      });
      const response = await setup.app.request(`/api/startup/${rig.id}/agent`, { method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, revision: startupRevision(db, node) }) });
      expect(response.status).toBe(409);
      expect(resolved).toBe(node.id);
    });
  });
  // Another seat may take a stopped seat's kept name. Its terminal is then that seat's: the review says so, the other seat's
  // terminal is never probed for this one, and resume and continue start nothing there. A fresh start doesn't use the kept
  // name: the lifecycle launches it under the seat's own address, so it goes on while that address has no terminal, and is
  // refused while one is there. Red before: continue answered a generic "continuation unavailable", and fresh was refused.
  it("reports a kept name another seat now runs under as a conflict; resume and continue start nothing, and fresh goes on at its own address", async () => {
    const { rig, node, session } = seat();
    setup.sessionRegistry.updateStatus(session.id, "exited");
    setup.sessionRegistry.clearBinding(node.id);
    const kept = setup.sessionRegistry.registerSession(node.id, "reader@selected");
    setup.sessionRegistry.updateStatus(kept.id, "exited");
    const taker = setup.rigRepo.addNode(rig.id, "other.agent", { runtime: "codex" });
    const taken = setup.sessionRegistry.registerSession(taker.id, "reader@selected");
    setup.sessionRegistry.updateStatus(taken.id, "running");
    setup.sessionRegistry.updateBinding(taker.id, { tmuxSession: "reader@selected", tmuxPane: "%2" });
    const seats = (await (await setup.app.request(`/api/startup/${rig.id}`)).json()).seats;
    expect(seats.find((entry: { nodeId: string }) => entry.nodeId === node.id)).toMatchObject({ freshAllowed: true,
      observed: { state: "address_conflict", sessionName: "reader@selected", freshFree: true,
        detail: expect.stringMatching(/other-agent@selected now runs under reader@selected.*start this seat fresh under its own address operator-agent@selected/) } });
    // The review observes the other seat too, at its own name; from here only this seat's actions probe.
    vi.mocked(setup.tmuxAdapter.probeSession).mockClear();
    const launch = vi.spyOn(SeatLifecycleService.prototype, "launchFresh")
      .mockResolvedValue({ ok: false, code: "launch_unavailable", message: "Stopped here by the test." } as never);
    const resumeContinuation = vi.spyOn(SeatLifecycleService.prototype, "continueStartup");
    const restore = vi.spyOn(RestoreOrchestrator.prototype, "launchSingleNode");
    for (const action of ["resume", "continue"]) {
      const response = await post(rig.id, startupRevision(db, node), action);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ ok: false, code: "address_conflict", message: expect.stringContaining("other-agent@selected") });
    }
    expect(resumeContinuation).not.toHaveBeenCalled();
    expect(restore).not.toHaveBeenCalled();
    await post(rig.id, startupRevision(db, node), "fresh");
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ seatRef: "operator-agent@selected", fresh: true }));
    expect(setup.tmuxAdapter.probeSession).not.toHaveBeenCalledWith("reader@selected");
    // A terminal at its own address: fresh is refused, as for any present pane, and isn't offered.
    vi.mocked(setup.tmuxAdapter.probeSession).mockImplementation(async (name: string) => ({ state: name === "operator-agent@selected" ? "present" : "absent" }) as never);
    launch.mockClear();
    const refused = await post(rig.id, startupRevision(db, node), "fresh");
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "address_conflict" });
    expect(launch).not.toHaveBeenCalled();
    const again = (await (await setup.app.request(`/api/startup/${rig.id}`)).json()).seats;
    expect(again.find((entry: { nodeId: string }) => entry.nodeId === node.id)).toMatchObject({ freshAllowed: false, observed: { freshFree: false } });
  });
  describe("a seat whose pane command reads as a shell", () => {
    function shellPane(runtime: "claude-code" | "codex", proven: boolean) {
      const { rig, node } = seat();
      db.prepare("UPDATE nodes SET runtime = ? WHERE id = ?").run(runtime, node.id);
      vi.mocked(setup.tmuxAdapter.probeSession).mockResolvedValue({ state: "present" } as never);
      setup.tmuxAdapter.listPanes = vi.fn(async () => [{ id: "%1", index: 0, cwd: "/p", width: 80, height: 24, active: true }]) as never;
      setup.tmuxAdapter.getPaneCommand = vi.fn(async () => "sh");
      setup.tmuxAdapter.capturePaneContent = vi.fn(async () => "booting wrapper...");
      vi.mocked(verifyPaneIdleShell).mockResolvedValue(proven);
      return rig;
    }
    async function observed(rigId: string) {
      const response = await setup.app.request(`/api/startup/${rigId}`);
      return (await response.json()).seats[0].observed as { state: string; detail: string };
    }
    it("does not call a Claude pane a returned shell when no idle shell is proven", async () => {
      const seen = await observed(shellPane("claude-code", false).id);
      expect(seen.state).toBe("attention_required");
      expect(seen.detail).toBe("The pane shows a shell that is not a proven idle shell; a launch script may still be starting Claude.");
    });
    it("keeps the returned-to-shell wording when the idle shell is proven", async () => {
      const seen = await observed(shellPane("claude-code", true).id);
      expect(seen).toMatchObject({ state: "attention_required", detail: "The probe pane returned to a shell instead of staying inside the runtime." });
    });
  });
  it("observes the current Codex sign-in chooser with the action the person can take", async () => {
    const { rig } = seat();
    setup.tmuxAdapter.probeSession = vi.fn(async () => ({ state: "present" } as never));
    setup.tmuxAdapter.listPanes = vi.fn(async () => [{ id: "%1", index: 0, cwd: "/p", width: 80, height: 24, active: true }]) as never;
    setup.tmuxAdapter.getPaneCommand = vi.fn(async () => "codex");
    const frame = readFileSync(new URL("./fixtures/codex-first-login-0.171.0.txt", import.meta.url), "utf8");
    setup.tmuxAdapter.capturePaneContent = vi.fn(async () => frame);
    const response = await setup.app.request(`/api/startup/${rig.id}`);
    expect((await response.json()).seats[0].observed).toMatchObject({ state: "attention_required",
      detail: "Codex needs you to sign in or configure provider credentials. Open this seat's terminal and complete Codex's sign-in prompt." });
    expect(setup.tmuxAdapter.sendKeys).not.toHaveBeenCalled();
  });
  it("re-probes a Codex status footer after the foreground process is verified", async () => {
    setup = createTestApp(db, {
      appDeps: {
        listProcesses: async () => [
          { pid: 900, ppid: 1, command: "/bin/zsh", pgid: 900, tpgid: 901, executableName: "zsh", startedAt: "Sat Jan  1 12:00:00 2000" },
          { pid: 901, ppid: 900, command: "codex --model anthropic/claude-3.5-sonnet",
            argv: ["codex", "--model", "anthropic/claude-3.5-sonnet"], pgid: 901, tpgid: 901, executableName: "codex", startedAt: "Sat Jan  1 12:00:01 2000" },
        ],
      },
    });
    const { rig, node } = seat();
    setup.tmuxAdapter.probeSession = vi.fn(async () => ({ state: "present" } as never));
    setup.tmuxAdapter.listPanes = vi.fn(async () => [{ id: "%1", index: 0, cwd: "/p", width: 80, height: 24, active: true }]) as never;
    setup.tmuxAdapter.getPaneCommand = vi.fn(async () => "zsh");
    setup.tmuxAdapter.getPanePid = vi.fn(async () => 900);
    let captures = 0;
    setup.tmuxAdapter.capturePaneContent = vi.fn(async () => {
      captures++;
      if (captures === 1) return "  project2 · main\n› codex resume 019a136b-0000-7000-8000-000000000001";
      return [
        "› ",
        "  Ready · Context 13% used · anthropic/claude-3.5-sonnet         ⚠ 2 warnings · f2 to view",
      ].join("\n");
    });

    const response = await setup.app.request(`/api/startup/${rig.id}`);
    expect((await response.json()).seats[0].observed).toMatchObject({ state: "running" });
    expect(captures).toBe(2);
  });
  it("reports unavailable transport without authorizing fresh replacement", async () => {
    const { rig, node } = seat();
    vi.mocked(setup.tmuxAdapter.probeSession).mockResolvedValue({ state: "transport_unavailable", cause: "no server" });
    const launch = vi.spyOn(SeatLifecycleService.prototype, "launchFresh");
    const response = await post(rig.id, startupRevision(db, node));
    expect(await response.json()).toMatchObject({ ok: false, code: "transport_unavailable" });
    expect(launch).not.toHaveBeenCalled();
  });
  it("serializes repeated fresh requests and passes exact scope to the existing lifecycle", async () => {
    const { rig, node } = seat(); const revision = startupRevision(db, node);
    let finish!: (value: never) => void;
    const launch = vi.spyOn(SeatLifecycleService.prototype, "launchFresh").mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const first = post(rig.id, revision);
    await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
    const second = await post(rig.id, revision);
    expect(await second.json()).toMatchObject({ code: "operation_in_progress" });
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ seatRef: "operator-agent@selected", fresh: true, stop: false, reason: expect.stringContaining(revision) }));
    finish({ ok: false, code: "startup_context_missing", message: "fixture refuses launch" } as never);
    await first;
    expect(launch).toHaveBeenCalledTimes(1);
  });
});
