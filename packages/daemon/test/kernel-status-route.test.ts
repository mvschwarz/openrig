// V0.3.1 slice 05 kernel-rig-as-default — forward-fix #3 architectural.
//
// GET /api/kernel/status route tests. Verifies the route surfaces the
// tracker's state via a stable JSON envelope and 503s cleanly when no
// tracker is wired.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kernelStatusRoutes } from "../src/routes/kernel-status.js";
import { KernelBootTracker } from "../src/domain/kernel-boot-tracker.js";
import { kernelBootRetry, type KernelBootRetry } from "../src/domain/kernel-boot.js";
import type { BootstrapOrchestrator } from "../src/domain/bootstrap-orchestrator.js";
import type { EventBus } from "../src/domain/event-bus.js";
import type { SessionRegistry } from "../src/domain/session-registry.js";
import type { RigRepository } from "../src/domain/rig-repository.js";

function mountWithTracker(tracker: KernelBootTracker | undefined) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("kernelBootTracker" as never, tracker);
    await next();
  });
  app.route("/api/kernel", kernelStatusRoutes);
  return app;
}

function makeTracker(opts: {
  rigs?: Array<{ id: string; name: string }>;
  sessionsByRig?: Record<string, Array<{ sessionName: string; runtime: string; startupStatus: string; logicalId?: string }>>;
  tmuxServerNote?: string;
} = {}) {
  const eventBus = { emit: () => undefined } as unknown as EventBus;
  // One node per session name; the runtime and the spec's `pod.member` (logicalId) live on the node row.
  const sessionRegistry = {
    getSessionsForRig: (rigId: string) => (opts.sessionsByRig?.[rigId] ?? []).map((s, i) => ({
      ...s, nodeId: s.sessionName, id: `session-${i}`, createdAt: `2026-10-08T00:00:0${i}Z`,
    })),
  } as unknown as SessionRegistry;
  const rigRepo = {
    listRigs: () => opts.rigs ?? [],
    findRigsByName: (name: string) => (opts.rigs ?? []).filter((r) => r.name === name),
    findUnarchivedRigsByName: (name: string) => (opts.rigs ?? []).filter((r) => r.name === name),
    getRig: (rigId: string) => ({
      nodes: (opts.sessionsByRig?.[rigId] ?? []).map((s) => ({ id: s.sessionName, logicalId: s.logicalId ?? s.sessionName, runtime: s.runtime })),
    }),
  } as unknown as RigRepository;
  return new KernelBootTracker({ eventBus, sessionRegistry, rigRepo, degradedTimeoutMs: 0,
    ...(opts.tmuxServerNote ? { tmuxServerNote: opts.tmuxServerNote } : {}) } as ConstructorParameters<typeof KernelBootTracker>[0]);
}

describe("GET /api/kernel/status", () => {
  it("returns 503 with a clear error when no tracker is wired", async () => {
    const app = mountWithTracker(undefined);
    const res = await app.request("/api/kernel/status");
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error).toBe("kernel_boot_tracker_unavailable");
    expect(body.message).toContain("Kernel-boot tracker not wired");
  });

  it("returns 200 with skipped envelope for a fresh tracker", async () => {
    const app = mountWithTracker(makeTracker());
    const res = await app.request("/api/kernel/status");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.kernel_state).toBe("skipped");
    expect(body.agents).toEqual([]);
    expect(body.first_unready_since).toBeNull();
    expect(body.variant).toBeNull();
    expect(body.detail).toBeNull();
    expect(body.last_boot_failure).toBeNull();
  });

  it("returns 200 with auth_blocked envelope when tracker is auth-blocked", async () => {
    const tracker = makeTracker();
    tracker.setAuthBlocked("Error: ...\nReason: ...\nFix: ...");
    const app = mountWithTracker(tracker);
    const res = await app.request("/api/kernel/status");
    const body = await res.json();
    expect(body.kernel_state).toBe("auth_blocked");
    expect(body.detail).toContain("Error:");
  });

  it("projects agents[] with snake_case keys from tracker getStatus()", async () => {
    const rigId = "rig-kernel-route-1";
    const tracker = makeTracker({
      rigs: [{ id: rigId, name: "kernel" }],
      sessionsByRig: {
        [rigId]: [
          { sessionName: "advisor-lead@kernel", runtime: "claude-code", startupStatus: "ready" },
          { sessionName: "operator-agent@kernel", runtime: "codex", startupStatus: "pending" },
        ],
      },
    });
    tracker.startBooting("rig.yaml", Promise.resolve({
      runId: "t", status: "ok", stages: [], errors: [], warnings: [],
    } as never));
    await new Promise<void>((r) => setImmediate(r));
    const app = mountWithTracker(tracker);
    const res = await app.request("/api/kernel/status");
    const body = await res.json();
    expect(body.kernel_state).toBe("partial_ready");
    expect(body.variant).toBe("rig.yaml");
    expect(body.agents).toHaveLength(2);
    expect(body.agents[0]).toMatchObject({
      session_name: "advisor-lead@kernel",
      runtime: "claude-code",
      startup_status: "ready",
    });
    expect(body.first_unready_since).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    tracker.stop();
  });

  it("carries why a started runtime's sign-in wasn't confirmed, and nothing when it was", async () => {
    const note = "Claude's sign-in wasn't confirmed: test.";
    const unconfirmed = makeTracker();
    unconfirmed.startBooting("rig-claude-only.yaml", new Promise(() => {}), null, { signInUnconfirmed: note });
    expect((await (await mountWithTracker(unconfirmed).request("/api/kernel/status")).json()).sign_in_unconfirmed).toBe(note);
    unconfirmed.stop();
    const confirmed = makeTracker();
    confirmed.startBooting("rig-claude-only.yaml", new Promise(() => {}), null);
    expect(await (await mountWithTracker(confirmed).request("/api/kernel/status")).json()).not.toHaveProperty("sign_in_unconfirmed");
    confirmed.stop();
  });

  it("carries why this home chose a tmux server of its own at its first kernel boot, and nothing for a home that didn't", async () => {
    const note = "This home runs its seats on a tmux server of its own (/tmp/tmux-1000/openrig-x), chosen by itself at its first kernel boot.";
    const isolated = makeTracker({ tmuxServerNote: note });
    isolated.startBooting("rig-claude-only.yaml", new Promise(() => {}), null);
    expect((await (await mountWithTracker(isolated).request("/api/kernel/status")).json()).tmux_server_note).toBe(note);
    isolated.stop();
    const plain = makeTracker();
    plain.startBooting("rig-claude-only.yaml", new Promise(() => {}), null);
    expect(await (await mountWithTracker(plain).request("/api/kernel/status")).json()).not.toHaveProperty("tmux_server_note");
    plain.stop();
  });

  it("reports ready with last_boot_failure once a failed boot's expected seats are all ready (#1042)", async () => {
    const rigId = "rig-kernel-route-recovered";
    const sessions = [
      { sessionName: "operator-agent@kernel", runtime: "claude-code", startupStatus: "ready", logicalId: "operator.agent" },
      { sessionName: "queue-worker@kernel", runtime: "codex", startupStatus: "ready", logicalId: "queue.worker" },
    ];
    const tracker = makeTracker({ rigs: [{ id: rigId, name: "kernel" }], sessionsByRig: { [rigId]: sessions } });
    tracker.startBooting("rig.yaml", Promise.resolve({
      runId: "t", status: "failed", stages: [], errors: ["startup gate timed out after 30s"], warnings: [],
    } as never), ["operator.agent", "queue.worker"]);
    await new Promise<void>((r) => setImmediate(r));
    const body = await (await mountWithTracker(tracker).request("/api/kernel/status")).json();
    expect(body.kernel_state).toBe("ready");
    expect(body.detail).toBeNull();
    expect(body.last_boot_failure).toMatchObject({ state: "bootstrap_failed", detail: "startup gate timed out after 30s" });
    tracker.stop();
  });
});

// After a sign-in: the boot again on the running daemon, the same tracker, the TUI kernel setup's lock.
describe("POST /api/kernel/boot", () => {
  let specsDir: string;
  beforeEach(() => {
    specsDir = mkdtempSync(join(tmpdir(), "kernel-boot-route-"));
    mkdirSync(join(specsDir, "rigs/launch/kernel"), { recursive: true });
    for (const variant of ["rig.yaml", "rig-claude-only.yaml", "rig-codex-only.yaml"]) writeFileSync(join(specsDir, "rigs/launch/kernel", variant), "name: kernel\n");
  });
  afterEach(() => { rmSync(specsDir, { recursive: true, force: true }); });

  // The route takes its lock on the daemon's database, as the startup routes do, so the context carries a rigRepo.
  const lockDb = {};
  function mount(tracker: KernelBootTracker | undefined, retry: KernelBootRetry | undefined, terminalBearerToken: string | null = null) {
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("kernelBootTracker" as never, tracker);
      c.set("retryKernelBoot" as never, retry);
      c.set("rigRepo" as never, { db: lockDb });
      c.set("terminalBearerToken" as never, terminalBearerToken);
      await next();
    });
    app.route("/api/kernel", kernelStatusRoutes);
    return app;
  }

  /** A tracker the daemon booted at auth_blocked, and the retry wired to it, with a probe the test controls. */
  async function authBlocked(probe: () => Promise<{ claudeCode: "ok" | "unavailable"; codex: "ok" | "unavailable" }>) {
    const bootstrap = { bootstrap: vi.fn(() => new Promise(() => {})) } as unknown as BootstrapOrchestrator;
    const tracker = makeTracker();
    tracker.setAuthBlocked("Error: Kernel rig cannot boot — no AI runtime is authenticated.");
    const retry = kernelBootRetry({
      tracker, rigRepo: { listRigs: () => [], findUnarchivedRigsByName: () => [], getKernelVariantFromBootstrap: () => null } as unknown as RigRepository,
      sessionRegistry: { getSessionsForRig: () => [] } as unknown as SessionRegistry, eventBus: { emit: () => undefined } as unknown as EventBus,
      bootstrapOrchestrator: bootstrap, specsDir, cwdOverride: specsDir, probeRuntimes: probe, log: () => {}, degradedTimeoutMs: 0,
    });
    return { tracker, retry, bootstrap: (bootstrap as unknown as { bootstrap: ReturnType<typeof vi.fn> }).bootstrap };
  }
  const post = (app: Hono, headers: Record<string, string> = {}) => app.request("/api/kernel/boot", { method: "POST", headers });

  it("from auth_blocked, runs the boot again and answers 200 with the status it moved to", async () => {
    const { tracker, retry, bootstrap } = await authBlocked(async () => ({ claudeCode: "ok", codex: "unavailable" }));
    const res = await post(mount(tracker, retry));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ started: true, kernel_state: "booting", variant: "rig-claude-only.yaml", detail: null });
    expect(bootstrap).toHaveBeenCalledOnce();
    // The status read is the same tracker's.
    expect((await (await mount(tracker, retry).request("/api/kernel/status")).json()).kernel_state).toBe("booting");
    tracker.stop();
  });

  it("answers Core's reason when the probe still finds no one signed in", async () => {
    const { tracker, retry, bootstrap } = await authBlocked(async () => ({ claudeCode: "unavailable", codex: "unavailable" }));
    const body = await (await post(mount(tracker, retry))).json();
    expect(body).toMatchObject({ started: true, kernel_state: "auth_blocked" });
    expect(body.detail).toMatch(/^Error: Kernel rig cannot boot/);
    expect(bootstrap).not.toHaveBeenCalled();
  });

  it("when the kernel isn't auth_blocked, answers its status with started: false and runs nothing", async () => {
    const probe = vi.fn(async () => ({ claudeCode: "ok", codex: "ok" } as const));
    const { tracker, retry, bootstrap } = await authBlocked(probe);
    tracker.startBooting("rig.yaml", new Promise(() => {}));
    const res = await post(mount(tracker, retry));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ started: false, kernel_state: "booting" });
    expect(probe).not.toHaveBeenCalled();
    expect(bootstrap).not.toHaveBeenCalled();
    tracker.stop();
  });

  it("a second request while one runs gets 409, and only one boot runs", async () => {
    let answer!: () => void;
    const { tracker, retry, bootstrap } = await authBlocked(() => new Promise((resolve) => {
      answer = () => resolve({ claudeCode: "ok", codex: "ok" });
    }));
    const app = mount(tracker, retry);
    const first = post(app);
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    const second = await post(app);
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ ok: false, code: "operation_in_progress" });
    answer();
    expect(await (await first).json()).toMatchObject({ started: true, kernel_state: "booting" });
    expect(bootstrap).toHaveBeenCalledOnce();
    tracker.stop();
  });

  it("is gated by the terminal bearer check, like the startup writes", async () => {
    const { tracker, retry } = await authBlocked(async () => ({ claudeCode: "unavailable", codex: "unavailable" }));
    const app = mount(tracker, retry, "terminal-token");
    expect((await post(app)).status).toBe(401);
    expect((await post(app, { Authorization: "Bearer terminal-token" })).status).toBe(200);
  });

  it("returns 503 with a clear error when no tracker is wired", async () => {
    const res = await post(mount(undefined, undefined));
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe("kernel_boot_tracker_unavailable");
  });
});
