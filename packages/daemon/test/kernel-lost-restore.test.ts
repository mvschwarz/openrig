// #1078 — daemon start restores a kernel a reboot left down, and only that kernel. Startup reconcile
// marks a seat whose tmux session is gone `detached`; `rig down` marks it `exited`. These tests run
// the real teardown and the real startup reconciler against a real database, then boot the kernel
// the way daemon start does, with the restore itself stubbed.

import { Hono } from "hono";
import { noServerTerminal } from "./helpers/no-server-terminal.js";
import { kernelStatusRoutes } from "../src/routes/kernel-status.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { BootstrapRepository } from "../src/domain/bootstrap-repository.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import { CheckpointStore } from "../src/domain/checkpoint-store.js";
import { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { Reconciler } from "../src/domain/reconciler.js";
import { bootKernelIfNeeded, classifyManagedKernel, type KernelBootDeps } from "../src/domain/kernel-boot.js";
import { restoreExistingRigUnattended } from "../src/domain/existing-rig-restore.js";
import type { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import type { BootstrapOrchestrator } from "../src/domain/bootstrap-orchestrator.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { SeatIdentityStore } from "../src/domain/seat-identity-store.js";
import type { ProcessTableRow } from "../src/domain/process-table.js";

const SEATS = ["kernel.operator", "kernel.advisor"];
const dbs: Database.Database[] = [];
const dirs: string[] = [];

afterEach(() => {
  delete process.env.OPENRIG_NO_KERNEL;
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function host(claimed = false) {
  const db = createFullTestDb(); dbs.push(db);
  const rigRepo = new RigRepository(db);
  const sessionRegistry = new SessionRegistry(db);
  const eventBus = new EventBus(db);
  const snapshotRepo = new SnapshotRepository(db);
  const snapshotCapture = new SnapshotCapture({ db, rigRepo, sessionRegistry, eventBus, snapshotRepo, checkpointStore: new CheckpointStore(db) });
  const live = new Set<string>();
  const tmux = {
    hasSession: vi.fn(async (name: string) => live.has(name)),
    probeSession: vi.fn(async (name: string) => ({ state: live.has(name) ? "present" : "absent" })),
    killSession: vi.fn(async (name: string) => { live.delete(name); return { ok: true }; }),
    listSessions: vi.fn(async () => [...live].map((name) => ({ name }))),
    listWindows: vi.fn(async () => []),
    listPanes: vi.fn(async () => []),
  } as unknown as TmuxAdapter;

  const rig = rigRepo.createRig("kernel");
  db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("kernel-pod", rig.id, "Kernel");
  const nodes = SEATS.map((logicalId) => {
    const node = rigRepo.addNode(rig.id, logicalId, { runtime: "claude-code", podId: "kernel-pod", cwd: "/workspace/stored" });
    const name = `${logicalId.replace(".", "-")}@kernel`;
    const session = claimed ? sessionRegistry.registerClaimedSession(node.id, name) : sessionRegistry.registerSession(node.id, name);
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateStartupStatus(session.id, "ready");
    sessionRegistry.updateBinding(node.id, { tmuxSession: name });
    live.add(name);
    return { node, name };
  });

  const specsDir = mkdtempSync(join(tmpdir(), "kernel-lost-restore-")); dirs.push(specsDir);
  mkdirSync(join(specsDir, "rigs/launch/kernel"), { recursive: true });
  for (const variant of ["rig.yaml", "rig-claude-only.yaml", "rig-codex-only.yaml"]) {
    writeFileSync(join(specsDir, "rigs/launch/kernel", variant), "name: kernel\n");
  }
  const bootstrap = { bootstrap: vi.fn(async () => ({ runId: "t", status: "ok", stages: [], errors: [], warnings: [] })) };

  /** What a reboot does: every tmux session is gone, the database still says running. */
  const reboot = () => live.clear();
  /** What `rig down kernel` does. */
  const down = () => new RigTeardownOrchestrator({ db, rigRepo, sessionRegistry, eventBus, snapshotCapture, tmuxAdapter: tmux }).teardown(rig.id);
  /** What daemon start does: reconcile every rig, then boot the kernel with the sessions that reconcile detached. */
  const reconcile = async (readProcesses?: () => Promise<ProcessTableRow[]>) => {
    const reconciler = new Reconciler({ db, sessionRegistry, eventBus, tmuxAdapter: tmux, ...(readProcesses ? { readProcesses } : {}) });
    const detached = new Set<string>();
    for (const r of rigRepo.listRigs()) for (const id of (await reconciler.reconcile(r.id)).detachedSessionIds) detached.add(id);
    return detached;
  };
  const daemonStart = async (restoreLostKernel?: (rigId: string) => Promise<{ errors: string[] }>, readProcesses?: () => Promise<ProcessTableRow[]>,
    probeRuntimes: KernelBootDeps["probeRuntimes"] = async () => ({ claudeCode: "ok", codex: "ok" })) => {
    const detachedAtStart = await reconcile(readProcesses);
    return bootKernelIfNeeded({
      detachedAtStart,
      rigRepo, sessionRegistry, eventBus,
      bootstrapOrchestrator: bootstrap as unknown as BootstrapOrchestrator,
      specsDir, cwdOverride: specsDir,
      probeRuntimes,
      log: () => {},
      degradedTimeoutMs: 0,
      ...(restoreLostKernel ? { restoreLostKernel } : {}),
    });
  };
  const statuses = () => (db.prepare(
    "SELECT status FROM sessions WHERE node_id IN (SELECT id FROM nodes WHERE rig_id = ?) ORDER BY created_at, id",
  ).all(rig.id) as Array<{ status: string }>).map((row) => row.status);
  return { db, rigRepo, sessionRegistry, eventBus, tmux, snapshotRepo, snapshotCapture, rig, nodes, live, reboot, down, reconcile, daemonStart, statuses, bootstrap, specsDir };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("daemon start with an existing kernel rig", () => {
  it("restores a kernel a reboot left down", async () => {
    const h = host();
    const history = new BootstrapRepository(h.db);
    const run = history.createRun("rig_spec", join(h.specsDir, "rigs/launch/kernel/rig-claude-only.yaml"));
    history.updateRunStatus(run.id, "completed", { rigId: h.rig.id });
    h.reboot();
    const restore = vi.fn(async () => ({ errors: [] }));
    const tracker = await h.daemonStart(restore);
    expect(h.statuses()).toEqual(["detached", "detached"]);
    expect(restore).toHaveBeenCalledTimes(1);
    expect(restore).toHaveBeenCalledWith(h.rig.id);
    expect(tracker.getStatus().kernelState).toBe("booting");
    expect(tracker.getStatus().variant).toBe("rig-claude-only.yaml");
    expect(h.bootstrap.bootstrap).not.toHaveBeenCalled();
    // An existing kernel comes back where it was created: no new kernel folder, and each seat's directory unchanged.
    expect(h.rigRepo.getRig(h.rig.id)!.nodes.map((node) => node.cwd)).toEqual(["/workspace/stored", "/workspace/stored"]);
    expect(existsSync(join(h.specsDir, "kernel"))).toBe(false);
  });

  it("restores a kernel a reboot left down when one of its seats is an external CLI that is still attached", async () => {
    // Reconcile never touches a seat joined with `rig attach` as an external CLI, so its session still reads running
    // after a reboot. It isn't the daemon's to bring back, and it doesn't make the kernel live.
    const h = host();
    const node = h.rigRepo.addNode(h.rig.id, "kernel.remote", { runtime: "claude-code", podId: "kernel-pod", cwd: "/workspace/stored" });
    h.sessionRegistry.updateBinding(node.id, { attachmentType: "external_cli", externalSessionName: "kernel-remote@kernel" });
    h.sessionRegistry.registerClaimedSession(node.id, "kernel-remote@kernel");
    h.reboot();
    const restore = vi.fn(async () => ({ errors: [] }));
    const tracker = await h.daemonStart(restore);
    expect(h.statuses()).toEqual(["detached", "detached", "running"]);
    expect(restore).toHaveBeenCalledTimes(1);
    expect(restore).toHaveBeenCalledWith(h.rig.id);
    // The stubbed restore returns at once without launching anything, so the tracker reads its seats: the external one
    // runs and the two the restore owns aren't back.
    expect(tracker.getStatus().kernelState).toBe("partial_ready");
    expect(h.bootstrap.bootstrap).not.toHaveBeenCalled();
  });

  it("a kernel with only external CLI seats still reports ready", async () => {
    const h = host();
    for (const { node, name } of h.nodes) h.sessionRegistry.updateBinding(node.id, { attachmentType: "external_cli", externalSessionName: name });
    h.reboot();
    const restore = vi.fn(async () => ({ errors: [] }));
    expect((await h.daemonStart(restore)).getStatus().kernelState).toBe("ready");
    expect(restore).not.toHaveBeenCalled();
  });

  it("a kernel stopped with `rig down kernel` reads stopped, not live, while its external CLI seat still runs", async () => {
    const h = host();
    const node = h.rigRepo.addNode(h.rig.id, "kernel.remote", { runtime: "claude-code", podId: "kernel-pod", cwd: "/workspace/stored" });
    h.sessionRegistry.updateBinding(node.id, { attachmentType: "external_cli", externalSessionName: "kernel-remote@kernel" });
    h.sessionRegistry.registerClaimedSession(node.id, "kernel-remote@kernel");
    // A tmux seat with its own seat running stays live whatever the external one does.
    expect(classifyManagedKernel(h.rigRepo, h.sessionRegistry)).toMatchObject({ kind: "live" });
    // The tmux seats were stopped on purpose: stopped, not live because the external seat still runs.
    await h.down();
    expect(classifyManagedKernel(h.rigRepo, h.sessionRegistry, await h.reconcile())).toEqual({ kind: "stopped" });
  });

  it("a live external CLI seat alone never brings back tmux seats that were stopped or already down", async () => {
    const withExternal = () => {
      const h = host();
      const node = h.rigRepo.addNode(h.rig.id, "kernel.remote", { runtime: "claude-code", podId: "kernel-pod", cwd: "/workspace/stored" });
      h.sessionRegistry.updateBinding(node.id, { attachmentType: "external_cli", externalSessionName: "kernel-remote@kernel" });
      h.sessionRegistry.registerClaimedSession(node.id, "kernel-remote@kernel");
      return h;
    };
    // Stopped on purpose with `rig down kernel`, then a daemon start: they stay stopped.
    const stopped = withExternal();
    await stopped.down();
    const restoreStopped = vi.fn(async () => ({ errors: [] }));
    expect((await stopped.daemonStart(restoreStopped)).getStatus().kernelState).not.toBe("booting");
    expect(restoreStopped).not.toHaveBeenCalled();
    expect(stopped.statuses().at(-1)).toBe("running");

    // Already down before this start (an earlier --no-kernel start found them gone): this start detaches nothing of the
    // daemon's, so nothing is restored, whatever the external seat does.
    const stale = withExternal();
    stale.reboot();
    process.env.OPENRIG_NO_KERNEL = "1";
    await stale.daemonStart();
    delete process.env.OPENRIG_NO_KERNEL;
    const restoreStale = vi.fn(async () => ({ errors: [] }));
    await stale.daemonStart(restoreStale);
    expect(restoreStale).not.toHaveBeenCalled();
    expect(classifyManagedKernel(stale.rigRepo, stale.sessionRegistry, await stale.reconcile())).toEqual({ kind: "stale" });
    expect(stale.statuses()).toEqual(["detached", "detached", "running"]);
    expect(stale.bootstrap.bootstrap).not.toHaveBeenCalled();
  });

  it("doesn't bring back a kernel that was already down before this start, or its old conversations", async () => {
    const h = host();
    h.reboot();
    // An earlier start (here a --no-kernel one) found it down and left it: detached and still bound.
    process.env.OPENRIG_NO_KERNEL = "1";
    await h.daemonStart();
    delete process.env.OPENRIG_NO_KERNEL;
    expect(h.statuses()).toEqual(["detached", "detached"]);
    for (const { node, name } of h.nodes) expect(h.sessionRegistry.getBindingForNode(node.id)?.tmuxSession).toBe(name);
    // A later start with the restore wired: its reconcile detaches nothing, so the kernel stays down.
    const restore = vi.fn(async () => ({ errors: [] }));
    const tracker = await h.daemonStart(restore);
    expect(restore).not.toHaveBeenCalled();
    // The person is told why it stayed down and how to bring it back.
    expect(tracker.getStatus()).toMatchObject({
      kernelState: "skipped",
      detail: "kernel rig already managed; it was already down before this daemon start, so it was not restored. Bring it back with: rig up kernel --existing",
    });
    expect(classifyManagedKernel(h.rigRepo, h.sessionRegistry, await h.reconcile())).toEqual({ kind: "stale" });
    expect(h.bootstrap.bootstrap).not.toHaveBeenCalled();
    expect(h.statuses()).toEqual(["detached", "detached"]);
  });

  it("restores a kernel this start found down, even with a seat an earlier start had already found down", async () => {
    const h = host();
    h.live.delete(h.nodes[1]!.name);
    process.env.OPENRIG_NO_KERNEL = "1";
    await h.daemonStart();
    delete process.env.OPENRIG_NO_KERNEL;
    expect([...h.statuses()].sort()).toEqual(["detached", "running"]);
    h.reboot();
    const restore = vi.fn(async () => ({ errors: [] }));
    await h.daemonStart(restore);
    expect(restore).toHaveBeenCalledWith(h.rig.id);
  });

  it("doesn't restore a kernel whose seats still run on a tmux server this daemon can't see", async () => {
    const h = host();
    // The seats' processes, as the identity reconciler last recorded them, are still running; this daemon's tmux server
    // (it didn't inherit the seats' TMUX) shows none of their sessions.
    const observedAt = new Date();
    const started = new Date(observedAt.getTime() - 60_000);
    const lstart = (d: Date) => `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()]} `
      + `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getMonth()]} `
      + `${String(d.getDate()).padStart(2, " ")} ${[d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":")} ${d.getFullYear()}`;
    h.nodes.forEach(({ node, name }, i) => new SeatIdentityStore(h.db).upsert({
      nodeId: node.id, verdict: "verified", evidenceSource: null, reason: null,
      evidence: { registeredPane: `%${i}`, observedPid: 5000 + i, observedPanePid: 5000 + i, observedCommand: "claude", matchedLayer: 1 },
      sessionName: name, observedAt: observedAt.toISOString(),
    }));
    const processes = async () => h.nodes.map((_, i): ProcessTableRow =>
      ({ pid: 5000 + i, ppid: 900, pgid: 5000 + i, tpgid: -1, executableName: "claude", startedAt: lstart(started), command: "claude" }));
    h.reboot();
    const restore = vi.fn(async () => ({ errors: [] }));
    await h.daemonStart(restore, processes);
    expect(h.statuses()).toEqual(["running", "running"]);
    expect(restore).not.toHaveBeenCalled();
    expect(h.bootstrap.bootstrap).not.toHaveBeenCalled();
  });

  it.each([
    "no server running on /tmp/tmux-1000/default",
    "error connecting to /tmp/tmux-1000/default (No such file or directory)",
    "error connecting to /tmp/tmux-1000/default (Connection refused)",
  ])("reboot, explicit down, next start stays stopped with real no-server probe: %s", async cause => {
    const h = host();
    const terminal = noServerTerminal(cause);
    h.tmux.probeSession = terminal.probeSession;
    h.tmux.startServer = terminal.startServer;
    h.reboot();
    await h.reconcile();
    expect(h.statuses()).toEqual(["detached", "detached"]);
    expect(await terminal.probeSession(h.nodes[0]!.name)).toEqual({ state: "transport_unavailable", cause });
    const down = await h.down();
    expect(down).toMatchObject({ alreadyStopped: true, sessionsKilled: 0, errors: [] });
    expect(h.statuses()).toEqual(["exited", "exited"]);
    expect(h.db.prepare("SELECT intentionally_stopped FROM sessions").all()).toEqual([{ intentionally_stopped: 1 }, { intentionally_stopped: 1 }]);
    for (const { node } of h.nodes) expect(h.sessionRegistry.getBindingForNode(node.id)).toBeNull();
    expect(terminal.startServer).toHaveBeenCalledTimes(1);
    expect(terminal.serverRunning()).toBe(true);
    expect(await terminal.probeSession(h.nodes[0]!.name)).toEqual({ state: "absent" });
    expect(terminal.commands.some(command => /new-session|send-keys|kill-session/.test(command))).toBe(false);
    const restore = vi.fn(async () => ({ errors: [] }));
    const tracker = await h.daemonStart(restore);
    expect(tracker.getStatus().kernelState).toBe("skipped");
    expect(restore).not.toHaveBeenCalled();
    expect(h.bootstrap.bootstrap).not.toHaveBeenCalled();
    expect(h.tmux.killSession).not.toHaveBeenCalled();
    tracker.stop();
  });

  it("a kernel stopped with `rig down kernel` stays stopped across daemon restarts", async () => {
    const h = host();
    const history = new BootstrapRepository(h.db);
    const run = history.createRun("rig_spec", join(h.specsDir, "rigs/launch/kernel/rig-claude-only.yaml"));
    history.updateRunStatus(run.id, "completed", { rigId: h.rig.id });
    const down = await h.down();
    expect(down.errors).toEqual([]);
    expect(h.statuses()).toEqual(["exited", "exited"]);
    const restore = vi.fn(async () => ({ errors: [] }));
    for (let restart = 0; restart < 3; restart++) {
      if (restart === 1) h.reboot();
      const tracker = await h.daemonStart(restore);
      expect(tracker.getStatus()).toMatchObject({
        kernelState: "skipped", detail: "kernel rig already managed", variant: "rig-claude-only.yaml",
      });
    }
    expect(restore).not.toHaveBeenCalled();
    expect(h.bootstrap.bootstrap).not.toHaveBeenCalled();
    expect(h.statuses()).toEqual(["exited", "exited"]);
  });

  // `rig down kernel` on a kernel startup already marked detached reports it already stopped; it
  // must still count as the request to keep it down.
  it.each(["a failed automatic restore", "a --no-kernel start", "a start without the restore wired"] as const)(
    "`rig down kernel` after a reboot and %s keeps the next start skipped", async (before) => {
      const h = host();
      h.reboot();
      if (before === "a --no-kernel start") process.env.OPENRIG_NO_KERNEL = "1";
      const failed = vi.fn(async () => ({ errors: ["restore failed"] }));
      await h.daemonStart(before === "a failed automatic restore" ? failed : undefined);
      await flush();
      delete process.env.OPENRIG_NO_KERNEL;
      expect(h.statuses()).toEqual(["detached", "detached"]);
      const down = await h.down();
      expect(down).toMatchObject({ alreadyStopped: true, errors: [] });
      expect(h.statuses()).toEqual(["exited", "exited"]);
      for (const { node } of h.nodes) expect(h.sessionRegistry.getBindingForNode(node.id)).toBeNull();
      const restore = vi.fn(async () => ({ errors: [] }));
      const tracker = await h.daemonStart(restore);
      expect(tracker.getStatus()).toMatchObject({ kernelState: "skipped", detail: "kernel rig already managed" });
      expect(restore).not.toHaveBeenCalled();
    });

  it("`rig down` records intentional stops for absent seats, including an unclaimed one", async () => {
    const h = host();
    h.reboot();
    await h.reconcile();
    // Unclaim releases the operator's seat: detached with no binding. The advisor stays lost.
    const [operator, advisor] = h.nodes;
    h.sessionRegistry.clearBinding(operator!.node.id);
    await h.down();
    expect(h.statuses()).toEqual(["exited", "exited"]);
    expect(h.sessionRegistry.getBindingForNode(advisor!.node.id)).toBeNull();
  });

  it("OPENRIG_NO_KERNEL=1 never restores one", async () => {
    const h = host();
    const history = new BootstrapRepository(h.db);
    const run = history.createRun("rig_spec", join(h.specsDir, "rigs/launch/kernel/rig-codex-only.yaml"));
    history.updateRunStatus(run.id, "completed", { rigId: h.rig.id });
    h.reboot();
    process.env.OPENRIG_NO_KERNEL = "1";
    const restore = vi.fn(async () => ({ errors: [] }));
    const tracker = await h.daemonStart(restore);
    expect(tracker.getStatus()).toMatchObject({ kernelState: "skipped", detail: "OPENRIG_NO_KERNEL=1", variant: "rig-codex-only.yaml" });
    expect(restore).not.toHaveBeenCalled();
  });

  // A kernel brought back after this daemon started (`rig up kernel --existing`) is reported from its seats, like one that was
  // running at start: kernel_state doesn't stay `skipped`, and the "bring it back" hint doesn't outlive the restore.
  const bringBack = (h: ReturnType<typeof host>) => {
    for (const { node, name } of h.nodes) {
      const session = h.sessionRegistry.registerSession(node.id, name);
      h.sessionRegistry.updateStatus(session.id, "running");
      h.sessionRegistry.updateStartupStatus(session.id, "ready");
      h.live.add(name);
    }
  };

  it("a kernel that was already down at start follows its seats once it is brought back", async () => {
    const h = host();
    h.reboot();
    process.env.OPENRIG_NO_KERNEL = "1";
    await h.daemonStart();
    delete process.env.OPENRIG_NO_KERNEL;
    const tracker = await h.daemonStart(vi.fn(async () => ({ errors: [] })));
    expect(tracker.getStatus().kernelState).toBe("skipped");
    bringBack(h);
    expect(tracker.getStatus()).toMatchObject({ kernelState: "ready", detail: "kernel rig already managed" });
  });

  it("a kernel stopped with `rig down kernel` before this start follows its seats once it is brought back", async () => {
    const h = host();
    await h.down();
    const tracker = await h.daemonStart(vi.fn(async () => ({ errors: [] })));
    expect(tracker.getStatus().kernelState).toBe("skipped");
    bringBack(h);
    expect(tracker.getStatus().kernelState).toBe("ready");
  });

  it("a kernel brought back with no seat ready yet still reads skipped", async () => {
    const h = host();
    await h.down();
    const tracker = await h.daemonStart(vi.fn(async () => ({ errors: [] })));
    for (const { node, name } of h.nodes) {
      const session = h.sessionRegistry.registerSession(node.id, name);
      h.sessionRegistry.updateStatus(session.id, "running");
      h.live.add(name);
    }
    expect(tracker.getStatus().kernelState).toBe("skipped");
  });

  it("a running kernel is left alone and reported from its seats", async () => {
    const h = host();
    // Its current seats are Claude-only, but the original selection is still the dual-runtime template.
    const history = new BootstrapRepository(h.db);
    const run = history.createRun("rig_spec", join(h.specsDir, "rigs/launch/kernel/rig.yaml"));
    history.updateRunStatus(run.id, "completed", { rigId: h.rig.id });
    const restore = vi.fn(async () => ({ errors: [] }));
    const tracker = await h.daemonStart(restore);
    expect(restore).not.toHaveBeenCalled();
    expect(tracker.getStatus()).toMatchObject({ kernelState: "ready", detail: "kernel rig already managed", variant: "rig.yaml" });
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("kernelBootTracker" as never, tracker); await next(); });
    app.route("/api/kernel", kernelStatusRoutes);
    const response = await app.request("/api/kernel/status");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      variant: "rig.yaml",
      agents: h.nodes.map(({ name }) => expect.objectContaining({ session_name: name, runtime: "claude-code" })),
    });
  });

  it("a running kernel with no seat ready stays skipped rather than reporting a new failure", async () => {
    const h = host();
    for (const { node } of h.nodes) {
      const session = h.sessionRegistry.getSessionsForRig(h.rig.id).find((s) => s.nodeId === node.id)!;
      h.sessionRegistry.updateStartupStatus(session.id, "attention_required");
    }
    const tracker = await h.daemonStart(vi.fn(async () => ({ errors: [] })));
    expect(tracker.getStatus().kernelState).toBe("skipped");
  });

  it("one seat stopped and one lost counts as stopped", async () => {
    const h = host();
    const [first] = h.nodes;
    const session = h.sessionRegistry.getSessionsForRig(h.rig.id).find((s) => s.nodeId === first!.node.id)!;
    h.sessionRegistry.updateStatus(session.id, "exited");
    h.reboot();
    const restore = vi.fn(async () => ({ errors: [] }));
    const tracker = await h.daemonStart(restore);
    expect(restore).not.toHaveBeenCalled();
    expect(tracker.getStatus().kernelState).toBe("skipped");
  });

  it("a restore that fails reports bootstrap_failed with its reason", async () => {
    const h = host();
    h.reboot();
    const tracker = await h.daemonStart(async () => ({ errors: ["kernel.operator: resume refused"] }));
    await flush();
    expect(tracker.getStatus()).toMatchObject({ kernelState: "bootstrap_failed", detail: "kernel.operator: resume refused" });
  });

  it("without a restore dependency a lost kernel is skipped as before", async () => {
    const h = host();
    h.reboot();
    const tracker = await h.daemonStart();
    expect(tracker.getStatus()).toMatchObject({ kernelState: "skipped", detail: "kernel rig already managed" });
  });
});

describe("classifyManagedKernel", () => {
  it("is unknown when a seat has no session", async () => {
    const h = host();
    h.rigRepo.addNode(h.rig.id, "kernel.queue", { runtime: "claude-code", podId: "kernel-pod" });
    h.reboot();
    await h.reconcile();
    expect(classifyManagedKernel(h.rigRepo, h.sessionRegistry)).toEqual({ kind: "unknown" });
  });

  it("reads each seat's newest session", async () => {
    const h = host();
    await h.down();
    // A later occupant of each seat, lost to a reboot, outranks the stopped one before it.
    const lost = new Set<string>();
    for (const { node, name } of h.nodes) {
      const next = h.sessionRegistry.registerSession(node.id, name);
      h.sessionRegistry.updateStatus(next.id, "detached");
      h.sessionRegistry.updateBinding(node.id, { tmuxSession: name });
      lost.add(next.id);
    }
    const managed = classifyManagedKernel(h.rigRepo, h.sessionRegistry, lost);
    expect(managed.kind).toBe("lost");
    expect("seats" in managed ? [...managed.seats].sort() : []).toEqual([...SEATS].sort());
  });
});

describe("restoreExistingRigUnattended", () => {
  const outcome = (rigResult: string, nodes: Array<{ logicalId: string; status: string; error?: string }>) => ({
    ok: true, result: { snapshotId: "s", preRestoreSnapshotId: null, rigResult, warnings: [],
      nodes: nodes.map((node) => ({ nodeId: node.logicalId, ...node })) },
  });
  async function run(result: unknown, opts: { snapshot?: boolean } = {}) {
    const h = host();
    if (opts.snapshot !== false) h.snapshotCapture.captureSnapshot(h.rig.id, "auto-pre-down");
    h.reboot();
    await h.reconcile();
    const restore = vi.fn(async () => result);
    const errors = await restoreExistingRigUnattended({
      rigRepo: h.rigRepo, snapshotRepo: h.snapshotRepo, snapshotCapture: h.snapshotCapture,
      restoreOrchestrator: { restore } as unknown as RestoreOrchestrator,
    }, h.rig.id, () => false);
    return { errors, restore };
  }

  it("restores from the rig's restore snapshot and reports no errors when it comes back", async () => {
    const { errors, restore } = await run(outcome("fully_restored", [{ logicalId: "kernel.operator", status: "resumed" }]));
    expect(errors).toEqual({ errors: [] });
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it("a partial restore is not a failure", async () => {
    const { errors } = await run(outcome("partially_restored", [
      { logicalId: "kernel.operator", status: "resumed" },
      { logicalId: "kernel.advisor", status: "failed", error: "resume refused" },
    ]));
    expect(errors).toEqual({ errors: [] });
  });

  it("a failed restore reports each seat's error", async () => {
    const { errors } = await run(outcome("failed", [
      { logicalId: "kernel.operator", status: "failed", error: "resume refused" },
      { logicalId: "kernel.advisor", status: "failed" },
    ]));
    expect(errors).toEqual({ errors: ["kernel.operator: resume refused"] });
  });

  it("a restore that was not attempted says so", async () => {
    expect((await run(outcome("not_attempted", []))).errors).toEqual({ errors: ["restore not_attempted"] });
  });

  it("a refused restore reports its message", async () => {
    const { errors } = await run({ ok: false, code: "rig_locked", message: "Rig is being restored" });
    expect(errors).toEqual({ errors: ["Rig is being restored"] });
  });

  it("reports the reason when the rig cannot be restored at all", async () => {
    const h = host();
    const errors = await restoreExistingRigUnattended({
      rigRepo: h.rigRepo, snapshotRepo: h.snapshotRepo, snapshotCapture: h.snapshotCapture,
    }, "no-such-rig", () => false);
    expect(errors).toEqual({ errors: ["Rig no-such-rig not found"] });
  });
});

// Boundaries from dev-review's review of ed95ff48.
describe("existing-kernel boundaries", () => {
  it("does not auto-restore intentionally unclaimed seats", async () => {
    const h = host(true);
    const setup = createTestApp(h.db, { tmux: h.tmux });
    for (const { name } of h.nodes) {
      const released = await setup.rigLifecycleService.unclaimSession(name);
      expect(released.ok).toBe(true);
    }
    expect(h.live.size).toBe(2);
    expect(h.statuses()).toEqual(["detached", "detached"]);
    expect(h.rigRepo.getRig(h.rig.id)!.nodes.every(node => node.binding === null)).toBe(true);
    const restore = vi.fn(async () => ({ errors: [] }));
    const tracker = await h.daemonStart(restore);
    tracker.stop();
    expect(restore).not.toHaveBeenCalled();
  });

  it("an unclaimed seat neither hides a running external CLI seat nor keeps a lost seat down", async () => {
    const withExternal = async (release: number) => {
      const h = host(true);
      const node = h.rigRepo.addNode(h.rig.id, "kernel.remote", { runtime: "claude-code", podId: "kernel-pod" });
      h.sessionRegistry.updateBinding(node.id, { attachmentType: "external_cli", externalSessionName: "kernel-remote@kernel" });
      h.sessionRegistry.registerClaimedSession(node.id, "kernel-remote@kernel");
      const { rigLifecycleService } = createTestApp(h.db, { tmux: h.tmux });
      for (const { name } of h.nodes.slice(0, release)) expect((await rigLifecycleService.unclaimSession(name)).ok).toBe(true);
      return h;
    };
    // Every tmux seat unclaimed: what is left of the kernel is the external seat, and it runs.
    const external = await withExternal(2);
    expect(classifyManagedKernel(external.rigRepo, external.sessionRegistry)).toMatchObject({ kind: "live" });
    // One unclaimed, the other lost to a reboot: the lost one comes back.
    const lost = await withExternal(1);
    lost.reboot();
    const restore = vi.fn(async () => ({ errors: [] }));
    (await lost.daemonStart(restore)).stop();
    expect(restore).toHaveBeenCalledOnce();
  });

  it("a missing kernel seat does not project full readiness", async () => {
    const h = host();
    h.rigRepo.addNode(h.rig.id, "kernel.queue", { runtime: "claude-code", podId: "kernel-pod" });
    const restore = vi.fn(async () => ({ errors: [] }));
    const tracker = await h.daemonStart(restore);
    tracker.stop();
    expect(restore).not.toHaveBeenCalled();
    expect(tracker.getStatus().kernelState).not.toBe("ready");
  });
});

describe("kernel status public response", () => {
  it("preserves the down flag for a gone seat", async () => {
    const h = host();
    h.live.delete(h.nodes[0]!.name);
    const tracker = await h.daemonStart(vi.fn(async () => ({ errors: [] })));
    const app = new Hono();
    app.use("*", async (c,next) => { c.set("kernelBootTracker" as never, tracker as never); await next(); });
    app.route("/api/kernel", kernelStatusRoutes);
    const response = await app.request("/api/kernel/status");
    const body = await response.json();
    tracker.stop();
    expect(body).toMatchObject({ kernel_state: "partial_ready", agents: expect.arrayContaining([
      expect.objectContaining({ session_name: h.nodes[0]!.name, down: true }),
    ]) });
  });
});

describe("a seat whose newest session was superseded", () => {
  it("reads down, so the kernel is not ready with nothing running", async () => {
    const h = host();
    const tracker = await h.daemonStart(vi.fn(async () => ({ errors: [] })));
    expect(tracker.getStatus().kernelState).toBe("ready");
    const rolledBack = h.sessionRegistry.registerSession(h.nodes[0]!.node.id, h.nodes[0]!.name);
    h.sessionRegistry.updateStartupStatus(rolledBack.id, "ready");
    h.sessionRegistry.updateStatus(rolledBack.id, "superseded");
    const status = tracker.getStatus();
    tracker.stop();
    expect(status.kernelState).toBe("partial_ready");
    expect(status.agents.find((agent) => agent.sessionName === h.nodes[0]!.name)).toMatchObject({ down: true });
  });
});

describe("kernel status names an existing-kernel restore", () => {
  const status = async (tracker: Awaited<ReturnType<ReturnType<typeof host>["daemonStart"]>>) => {
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("kernelBootTracker" as never, tracker as never); await next(); });
    app.route("/api/kernel", kernelStatusRoutes);
    return (await app.request("/api/kernel/status")).json();
  };

  it("in progress while the restore runs, finished once it returns, and absent on any other boot", async () => {
    const h = host();
    h.reboot();
    let finish!: (result: { errors: string[] }) => void;
    const tracker = await h.daemonStart(() => new Promise((resolve) => { finish = resolve; }));
    expect(await status(tracker)).toMatchObject({ kernel_state: "booting", existing_restore: "in_progress" });
    finish({ errors: ["restore failed"] });
    await flush();
    expect(await status(tracker)).toMatchObject({ kernel_state: "bootstrap_failed", existing_restore: "finished" });
    tracker.stop();

    const running = host();
    const live = await running.daemonStart(vi.fn(async () => ({ errors: [] })));
    expect(await status(live)).not.toHaveProperty("existing_restore");
    live.stop();
  });
});

// #5275: a restored kernel's Claude seats resume in new terminals. The restore runs the first boot's Claude sign-in check, so a
// sign-in it can't confirm (a daemon Claude Code started can't see a token login) is reported as the first boot reports it.
describe("#5275: a kernel restored after a reboot gets the first boot's Claude sign-in check", () => {
  const note = "Claude's sign-in wasn't confirmed: this daemon was started by a command Claude Code ran.";

  it("reports the sign-in as unconfirmed, with the check's reason, and restores the kernel", async () => {
    const h = host();
    h.reboot();
    let finish!: (result: { errors: string[] }) => void;
    const restore = vi.fn(() => new Promise<{ errors: string[] }>((resolve) => { finish = resolve; }));
    const tracker = await h.daemonStart(restore, undefined, async () => ({ claudeCode: "unconfirmed", codex: "unavailable", claudeCodeNote: note }));
    expect(restore).toHaveBeenCalledTimes(1);
    expect(tracker.getStatus()).toMatchObject({ kernelState: "booting", existingRestore: "in_progress", signInUnconfirmed: note });
    finish({ errors: [] });
    await flush();
    expect(tracker.getStatus()).toMatchObject({ existingRestore: "finished", signInUnconfirmed: note });
    tracker.stop();
  });

  it("a confirmed sign-in reports nothing, and a check that fails still restores, with the sign-in unconfirmed", async () => {
    const confirmed = host();
    confirmed.reboot();
    const ok = await confirmed.daemonStart(vi.fn(async () => ({ errors: [] })));
    expect(ok.getStatus()).not.toHaveProperty("signInUnconfirmed");
    ok.stop();

    const failing = host();
    failing.reboot();
    const restore = vi.fn(async () => ({ errors: [] }));
    const tracker = await failing.daemonStart(restore, undefined, async () => { throw new Error("probe failed"); });
    expect(restore).toHaveBeenCalledTimes(1);
    expect(tracker.getStatus().signInUnconfirmed).toBe("Claude's sign-in wasn't confirmed.");
    tracker.stop();
  });

  it("a kernel with no Claude seat isn't checked", async () => {
    const h = host();
    h.db.prepare("UPDATE nodes SET runtime = 'codex' WHERE rig_id = ?").run(h.rig.id);
    h.reboot();
    const probe = vi.fn(async () => ({ claudeCode: "unconfirmed" as const, codex: "ok" as const, claudeCodeNote: note }));
    const tracker = await h.daemonStart(vi.fn(async () => ({ errors: [] })), undefined, probe);
    expect(probe).not.toHaveBeenCalled();
    expect(tracker.getStatus()).not.toHaveProperty("signInUnconfirmed");
    tracker.stop();
  });

  it("the kernel status carries it as sign_in_unconfirmed", async () => {
    const h = host();
    h.reboot();
    const tracker = await h.daemonStart(vi.fn(() => new Promise<{ errors: string[] }>(() => {})), undefined,
      async () => ({ claudeCode: "unconfirmed", codex: "unavailable", claudeCodeNote: note }));
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("kernelBootTracker" as never, tracker as never); await next(); });
    app.route("/api/kernel", kernelStatusRoutes);
    expect(await (await app.request("/api/kernel/status")).json()).toMatchObject({ existing_restore: "in_progress", sign_in_unconfirmed: note });
    tracker.stop();
  });
});
