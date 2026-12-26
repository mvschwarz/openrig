import Database from "better-sqlite3";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { bootKernelIfNeeded, type KernelBootDeps } from "../src/domain/kernel-boot.js";
import { restoreExistingRigUnattended } from "../src/domain/existing-rig-restore.js";
import { Reconciler } from "../src/domain/reconciler.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { external, heldRestore, kernelRuntimeFixture, name, released, token } from "./helpers/held-kernel-restore.js";
import { createTestApp } from "./helpers/test-app.js";

const advisor = "advisor-agent@kernel";

async function snapshotAtInterruption({ afterLaunchFailure = false, afterAdvisorReady = false, others = {} as { external?: boolean; released?: boolean } } = {}) {
  const first = await heldRestore({ at: "create", sibling: true, ...others,
    heldSeat: afterLaunchFailure || afterAdvisorReady ? name : advisor,
    ...(afterLaunchFailure ? { launchFails: advisor } : {}) });
  try {
    // The restore is held before tmux creates the selected replacement.
    expect([...first.live]).toEqual(afterAdvisorReady ? [advisor] : []);
    if (afterLaunchFailure) {
      const restored = first.sessionRegistry.getSessionsForRig(first.rig.id).find(session => session.sessionName === advisor);
      if (!restored) throw new Error("The failed seat no longer has its original session");
      expect(restored.status).toBe("detached");
      expect(first.sessionRegistry.getBindingForNode(restored.nodeId)?.tmuxSession).toBe(advisor);
      expect(first.restoresCompleted()).toBe(0);
    }
    return { image: first.db.serialize(), rigId: first.rig.id, snapshotId: first.snapshot.id, terminals: [...first.live] };
  } finally {
    try {
      await first.finish();
    } finally {
      first.close();
    }
  }
}

async function snapshotAfterExplicitStop() {
  const first = await heldRestore({ at: "create" });
  try {
    const stop = first.post("/api/down", { rigId: first.rig.id });
    await first.finish();
    expect((await stop).status).toBe(200);
    expect(first.live.size).toBe(0);
    return { image: first.db.serialize(), rigId: first.rig.id, snapshotId: first.snapshot.id, terminals: [...first.live] };
  } finally {
    first.close();
  }
}

type SavedKernel = Awaited<ReturnType<typeof snapshotAtInterruption>>;
async function stopWhileTerminalIsUnreadable(saved: SavedKernel): Promise<SavedKernel> {
  const db = new Database(saved.image);
  const { tmux, live } = kernelRuntimeFixture();
  live.clear();
  tmux.probeSession = vi.fn(async () => ({ state: "transport_unavailable", cause: "fixture unavailable" }));
  const app = createTestApp(db, { tmux });
  try {
    const response = await app.app.request("/api/down", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rigId: saved.rigId }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ alreadyStopped: true });
    expect(db.prepare("SELECT DISTINCT intentionally_stopped FROM sessions").all()).toEqual([{ intentionally_stopped: 0 }]);
    return { ...saved, image: db.serialize() };
  } finally {
    db.close();
  }
}

async function observeNextBoot({ image, rigId, snapshotId, terminals }: SavedKernel, change?:
  "stop-request" | "release" | "replacement" | "present" | "unknown" | "invalid-progress" | "legacy" | "interrupt-again",
  probeRuntimes: KernelBootDeps["probeRuntimes"] = async () => ({ claudeCode: "ok", codex: "ok" })) {
  const db = new Database(image);
  const fixture = kernelRuntimeFixture(change === "interrupt-again" ? { at: "create", heldSeat: advisor } : undefined);
  const { tmux, adapter, listProcesses, live } = fixture;
  live.clear();
  for (const terminal of terminals) live.add(terminal);
  (tmux as { deliveryGuard?: SeatDeliveryGuard }).deliveryGuard = new SeatDeliveryGuard(db, target => resolveGuardTarget(db, target));
  const runtimeAdapters = { "claude-code": adapter };
  const app = createTestApp(db, { tmux, listProcesses, adapters: runtimeAdapters });
  const restore = vi.fn<NonNullable<KernelBootDeps["restoreLostKernel"]>>(
    (id, interrupted) => restoreExistingRigUnattended({ ...app, runtimeAdapters, tmuxAdapter: tmux }, id, () => true, interrupted));
  try {
    const peer = app.sessionRegistry.getSessionsForRig(rigId).find(session => session.sessionName === name)!;
    if (change === "stop-request") app.sessionRegistry.requestStop(peer.id, "fixture-stop");
    if (change === "release") {
      app.sessionRegistry.markSuperseded(peer.id);
      const claimed = app.sessionRegistry.registerClaimedSession(peer.nodeId, name);
      const response = await app.app.request(`/api/sessions/${claimed.id}/unclaim`, { method: "POST" });
      expect(response.status).toBe(200);
      expect(app.sessionRegistry.getBindingForNode(peer.nodeId)).toBeNull();
    }
    if (change === "replacement") {
      app.sessionRegistry.markSuperseded(peer.id);
      const replacement = app.sessionRegistry.registerSession(peer.nodeId, name, "fresh");
      app.sessionRegistry.updateResumeToken(replacement.id, "claude_id", token, "scrape");
      app.sessionRegistry.markDetached(replacement.id);
    }
    if (change === "present") live.add(advisor);
    if (change === "unknown") tmux.probeSession = vi.fn(async () => ({ state: "transport_unavailable", cause: "fixture unavailable" }));
    if (change === "invalid-progress") {
      const progress = db.prepare("UPDATE events SET payload = '{}' WHERE type = 'restore.kernel_seat_cleared'").run();
      expect(progress.changes).toBeGreaterThan(0);
    }
    if (change === "legacy") db.prepare("UPDATE events SET payload = json_remove(payload, '$.kernelRecovery') WHERE type = 'restore.started'").run();
    const reconcile = await new Reconciler({
      db,
      sessionRegistry: app.sessionRegistry,
      eventBus: app.eventBus,
      tmuxAdapter: tmux,
    }).reconcile(rigId);
    const before = app.sessionRegistry.getSessionsForRig(rigId).map(session => ({
      name: session.sessionName,
      status: session.status,
      binding: app.sessionRegistry.getBindingForNode(session.nodeId)?.tmuxSession ?? null,
    }));
    const log = vi.fn<NonNullable<KernelBootDeps["log"]>>();
    const tracker = await bootKernelIfNeeded({
      rigRepo: app.rigRepo,
      sessionRegistry: app.sessionRegistry,
      eventBus: app.eventBus,
      bootstrapOrchestrator: app.bootstrapOrchestrator,
      detachedAtStart: new Set(reconcile.detachedSessionIds),
      specsDir: tmpdir(),
      cwdOverride: tmpdir(),
      probeRuntimes,
      log,
      restoreLostKernel: restore,
      probeKernelSession: name => tmux.probeSession(name),
    });
    try {
      const { kernelState: state, detail, signInUnconfirmed } = tracker.getStatus();
      let nextInterruption: SavedKernel | undefined;
      if (change === "interrupt-again" && restore.mock.calls.length > 0) {
        await fixture.atGate;
        nextInterruption = { image: db.serialize(), rigId, snapshotId, terminals: [...live] };
        fixture.release();
      }
      const outcome = await restore.mock.results[0]?.value;
      const attempts = db.prepare(
        "SELECT type, json_extract(payload, '$.snapshotId') AS snapshotId FROM events WHERE rig_id = ? AND type IN ('restore.started', 'restore.completed') ORDER BY seq",
      ).all(rigId);
      const after = app.sessionRegistry.getSessionsForRig(rigId).map(session => ({
        name: session.sessionName, status: session.status, binding: app.sessionRegistry.getBindingForNode(session.nodeId)?.tmuxSession ?? null,
      }));
      return { before, after, attempts, state, detail, signInUnconfirmed, log, restore, outcome, live: [...live], nextInterruption };
    } finally {
      fixture.release();
      tracker.stop();
    }
  } finally {
    db.close();
  }
}

describe("a second daemon start after kernel recovery is interrupted", () => {
  it("continues an interrupted automatic attempt", async () => {
    const saved = await snapshotAtInterruption();
    const result = await observeNextBoot(saved);
    expect(result.before).toHaveLength(2);
    expect(result.before).toEqual(expect.arrayContaining([
      { name: advisor, status: "superseded", binding: null },
      { name, status: "detached", binding: name },
    ]));
    expect(result.state).toBe("booting");
    expect(result.restore).toHaveBeenCalledOnce();
    expect(result.outcome).toEqual({ errors: [] });
    expect(result.live.toSorted()).toEqual([advisor, name]);
    const { snapshotId } = saved;
    expect(result.attempts).toEqual([
      { type: "restore.started", snapshotId }, { type: "restore.started", snapshotId }, { type: "restore.completed", snapshotId },
    ]);
    expect(result.signInUnconfirmed).toBeUndefined();
  });

  it("#5275: a continued attempt gets the first boot's Claude sign-in check, and reports a sign-in it can't confirm", async () => {
    const note = "Claude's sign-in wasn't confirmed: this daemon was started by a command Claude Code ran.";
    const result = await observeNextBoot(await snapshotAtInterruption(), undefined,
      async () => ({ claudeCode: "unconfirmed", codex: "unavailable", claudeCodeNote: note }));
    expect(result.restore).toHaveBeenCalledOnce();
    expect(result.outcome).toEqual({ errors: [] });
    expect(result.signInUnconfirmed).toBe(note);
  });

  it.each([
    ["an external CLI seat is attached", { external: true }],
    ["one seat was unclaimed", { released: true }],
    ["an external CLI seat is attached and one seat was unclaimed", { external: true, released: true }],
  ])("continues an interrupted automatic attempt while %s, and leaves that seat alone", async (_label, others) => {
    const result = await observeNextBoot(await snapshotAtInterruption({ others }));
    const untouched = [
      ...("external" in others ? [{ name: external, status: "running", binding: null }] : []),
      ...("released" in others ? [{ name: released, status: "detached", binding: null }] : []),
    ];
    expect(result.before).toHaveLength(2 + untouched.length);
    expect(result.before).toEqual(expect.arrayContaining([{ name: advisor, status: "superseded", binding: null }, ...untouched]));
    expect(result.restore).toHaveBeenCalledOnce();
    expect(result.outcome).toEqual({ errors: [] });
    expect(result.live.toSorted()).toEqual([advisor, name]);
    expect(result.after).toEqual(expect.arrayContaining(untouched));
  });

  it("continues when both seats were cleared before the interruption and an external CLI seat still runs", async () => {
    // Nothing the restore owns is bound any more; the external seat alone must not make the kernel read live.
    const saved = await snapshotAtInterruption({ others: { external: true } });
    const db = new Database(saved.image);
    const app = createTestApp(db);
    const seat = app.sessionRegistry.getSessionsForRig(saved.rigId).find(session => session.sessionName === name)!;
    const attemptId = (db.prepare("SELECT MAX(seq) AS seq FROM events WHERE type = 'restore.started'").get() as { seq: number }).seq;
    app.sessionRegistry.markSuperseded(seat.id);
    app.sessionRegistry.clearBinding(seat.nodeId);
    app.eventBus.emit({ type: "restore.kernel_seat_cleared", rigId: saved.rigId, nodeId: seat.nodeId, attemptId });
    const image = db.serialize();
    db.close();
    const result = await observeNextBoot({ ...saved, image });
    expect(result.outcome).toEqual({ errors: [] });
    expect(result.live.toSorted()).toEqual([advisor, name]);
  });

  it("keeps an explicitly stopped kernel down", async () => {
    const result = await observeNextBoot(await snapshotAfterExplicitStop());
    expect(result.before).toEqual(expect.arrayContaining([
      { name, status: "exited", binding: null },
    ]));
    expect(result.state).toBe("skipped");
    expect(result.restore).not.toHaveBeenCalled();
  });

  it("keeps the kernel down when a stop during tmux transport loss followed the interrupted restore", async () => {
    const stopped = await stopWhileTerminalIsUnreadable(await snapshotAtInterruption());
    const result = await observeNextBoot(stopped);
    expect(result.state).toBe("skipped");
    expect(result.restore).not.toHaveBeenCalled();
    expect(result.live).toEqual([]);
  });

  it("retries both seats after one launch was compensated and the next was interrupted", async () => {
    const result = await observeNextBoot(await snapshotAtInterruption({ afterLaunchFailure: true }));
    expect(result.state).toBe("booting");
    expect(result.outcome).toEqual({ errors: [] });
    expect(result.live.toSorted()).toEqual([advisor, name]);
  });

  it.each([
    ["release", "recorded seats or occupants changed", "rig ps --nodes -A"],
    ["replacement", "recorded seats or occupants changed", "rig ps --nodes -A"],
    ["present", "a recorded tmux session still exists", "rig launch kernel <logical id> --plan"],
    ["unknown", "tmux could not confirm session absence", "rig ps --nodes -A"],
    ["invalid-progress", "recorded restore progress changed", "rig ps --nodes -A"],
  ] as const)("explains why the interrupted restore remains parked with %s evidence", async (change, reason, nextStep) => {
    const result = await observeNextBoot(await snapshotAtInterruption(), change);
    expect(result.state).toBe("skipped");
    expect(result.detail).toContain("Interrupted kernel restore");
    expect(result.detail).toContain(reason);
    expect(result.detail).toContain(nextStep);
    expect(result.restore).not.toHaveBeenCalled();
    expect(result.live).toEqual(change === "present" ? [advisor] : []);
  });

  it("explains a parked restore after the advisor came back but the operator did not", async () => {
    const result = await observeNextBoot(await snapshotAtInterruption({ afterAdvisorReady: true }));
    expect(result.before).toEqual(expect.arrayContaining([
      { name: advisor, status: "running", binding: advisor },
      { name, status: "superseded", binding: null },
    ]));
    expect(result.live).toEqual([advisor]);
    expect(result.state).toBe("partial_ready");
    expect(result.restore).not.toHaveBeenCalled();
    expect(result.detail).toContain("Interrupted kernel restore");
    expect(result.detail).toContain("the recorded seats or occupants changed");
    expect(result.detail).toContain("rig launch kernel <logical id> --plan");
    expect(result.log).toHaveBeenCalledWith("info", expect.stringContaining(result.detail!));
  });

  it.each(["stop-request", "legacy"] as const)("preserves the existing skip for %s", async change => {
    const result = await observeNextBoot(await snapshotAtInterruption(), change);
    expect(result).toMatchObject({ state: "skipped", detail: "kernel rig already managed", live: [] });
    expect(result.restore).not.toHaveBeenCalled();
  });

  it("can retry again when the previous retry was interrupted before launch", async () => {
    const second = await observeNextBoot(await snapshotAtInterruption(), "interrupt-again");
    expect(second.nextInterruption).toBeDefined();
    const third = await observeNextBoot(second.nextInterruption!);
    expect(third.outcome).toEqual({ errors: [] });
    expect(third.live.toSorted()).toEqual([advisor, name]);
  });
});
