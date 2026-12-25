import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname } from "node:path";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type Database from "better-sqlite3";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";
import { ContextMonitor } from "../src/domain/context-monitor.js";
import { UsageSamplesStore } from "../src/domain/usage-samples-store.js";
import { ClaudeCompactionEnforcer } from "../src/domain/claude-compaction-enforcer.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { SessionTransport } from "../src/domain/session-transport.js";
import type { NodeBinding, ReadinessResult } from "../src/domain/runtime-adapter.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe("context observations retain their compaction target", () => {
  let db: Database.Database;
  let home: string;
  let repo: RigRepository;
  let registry: SessionRegistry;
  let store: ContextUsageStore;
  let guard: SeatDeliveryGuard;
  let enforcer: ClaudeCompactionEnforcer;
  let transport: SessionTransport;
  let send: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    home = mkdtempSync(join(tmpdir(), "context-compaction-race-"));
    repo = new RigRepository(db);
    registry = new SessionRegistry(db);
    store = new ContextUsageStore(db, { stateDir: home });
    guard = new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name));
    const settings = new SettingsStore(join(home, "settings.json"));
    settings.set("policies.claude_compaction.enabled", "true");
    settings.set("policies.claude_compaction.threshold_percent", "80");
    send = vi.fn(async (seat: string, _text: string) => guard.input(seat, async () => {
      guard.checkInput(seat);
      return { ok: true };
    }));
    transport = { deliveryGuard: guard, send } as unknown as SessionTransport;
    enforcer = new ClaudeCompactionEnforcer(settings, transport, {
      openrigHome: home,
      resolveOccupantGeneration: seat => registry.currentOccupantGenerationForSession(seat),
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    db.close();
    rmSync(home, { recursive: true, force: true });
  });

  function seed(name = "writer@fixture", startup: "ready" | "failed" = "failed") {
    const rig = repo.createRig(name);
    const node = repo.addNode(rig.id, "writer", { runtime: "claude-code", cwd: home });
    const session = registry.registerSession(node.id, name);
    registry.updateStatus(session.id, "running");
    registry.updateStartupStatus(session.id, startup);
    registry.updateBinding(node.id, { tmuxSession: name, tmuxPane: `%${node.id}` });
    usage(name, 90);
    return { rig, node, session, name };
  }
  function usage(name: string, percentage: number | null, sampledAt = new Date().toISOString(), sessionId = "native-fixture") {
    const dir = join(home, "state", "context-usage");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.json`), JSON.stringify({
      session_name: name, session_id: sessionId, sampled_at: sampledAt,
      occupant_generation: registry.currentOccupantGenerationForSession(name),
      context_window: { used_percentage: percentage, remaining_percentage: percentage === null ? null : 100 - percentage,
        total_input_tokens: 1000, total_output_tokens: 100, context_window_size: 200000 },
    }));
  }
  function monitor(checkReady: (binding: NodeBinding) => Promise<ReadinessResult>, samples?: UsageSamplesStore) {
    return new ContextMonitor(db, store, { ensureContextCollector: vi.fn(), checkReady }, enforcer, undefined, samples);
  }

  it.each(["generation", "replacement", "stopped", "pane", "retry"] as const)(
    "does not prepare compaction after %s changes during readiness observation", async change => {
      const { rig, node, session, name } = seed();
      const entered = deferred<void>();
      const probe = deferred<ReadinessResult>();
      const poller = monitor(() => { entered.resolve(); return probe.promise; });
      const poll = poller.pollOnce();
      await entered.promise;
      await guard.lifecycle([node.id], async () => {
        if (change === "generation") registry.mintOccupantTenure(node.id, "handover");
        if (change === "replacement") {
          const next = registry.registerSession(node.id, name);
          registry.updateStatus(next.id, "running");
          registry.updateStartupStatus(next.id, "ready");
        }
        if (change === "stopped") registry.updateStatus(session.id, "exited");
        if (change === "pane") registry.updateBinding(node.id, { tmuxPane: "%new" });
        if (change === "retry") {
          const events = new EventBus(db);
          events.emit({ type: "node.startup_pending", rigId: rig.id, nodeId: node.id });
          events.emit({ type: "node.startup_failed", rigId: rig.id, nodeId: node.id, sessionId: session.id, error: "fixture retry" });
        }
        guard.rebindLifecycle(node.id);
      });
      probe.resolve({ ready: true });
      await poll;
      expect(send).not.toHaveBeenCalled();
      expect(enforcer.getPreparationState(name)).toBeNull();
      if (change !== "stopped") {
        usage(name, 10);
        await poller.pollOnce();
        expect(send).not.toHaveBeenCalled();
        usage(name, 90);
        await poller.pollOnce();
        expect(send).toHaveBeenCalledTimes(1);
        expect(enforcer.getPreparationState(name)).toMatchObject({
          occupantGeneration: registry.currentOccupantGenerationForSession(name), status: "waiting",
        });
      }
    },
  );

  it("also rejects an obsolete observation when no delivery guard is supplied", async () => {
    Object.assign(transport, { deliveryGuard: undefined });
    const { node, name } = seed();
    const entered = deferred<void>();
    const probe = deferred<ReadinessResult>();
    const poll = monitor(() => { entered.resolve(); return probe.promise; }).pollOnce();
    await entered.promise;
    registry.mintOccupantTenure(node.id, "handover");
    probe.resolve({ ready: true });
    await poll;
    expect(send).not.toHaveBeenCalled();
    expect(enforcer.getPreparationState(name)).toBeNull();
  });

  it("does not read or compact a later seat retired while an earlier seat was observed", async () => {
    const seats = [seed("first@fixture"), seed("second@fixture")];
    const entered = deferred<NodeBinding>();
    const probe = deferred<ReadinessResult>();
    const read = vi.spyOn(store, "readAndNormalize");
    const poll = monitor(binding => { entered.resolve(binding); return probe.promise; }).pollOnce();
    const first = await entered.promise;
    const later = seats.find(seat => seat.node.id !== first.nodeId)!;
    await guard.lifecycle([later.node.id], async () => { registry.updateStatus(later.session.id, "exited"); });
    probe.resolve({ ready: true });
    await poll;
    expect(read.mock.calls.map(args => args[0])).not.toContain(later.name);
    expect(send.mock.calls.map(args => args[0])).not.toContain(later.name);
    expect(enforcer.getPreparationState(later.name)).toBeNull();
  });

  it("rechecks eligibility after waiting behind a lifecycle operation", async () => {
    const { node, session, name } = seed("writer@fixture", "ready");
    const entered = deferred<void>();
    const release = deferred<void>();
    const queued = deferred<void>();
    const compact = enforcer.maybeAutoCompact.bind(enforcer);
    vi.spyOn(enforcer, "maybeAutoCompact").mockImplementation(input => { queued.resolve(); return compact(input); });
    const lifecycle = guard.lifecycle([node.id], async () => {
      entered.resolve();
      await release.promise;
      registry.updateStatus(session.id, "exited");
    });
    await entered.promise;
    const poll = monitor(async () => ({ ready: true })).pollOnce();
    await queued.promise;
    release.resolve();
    await lifecycle;
    await poll;
    expect(send).not.toHaveBeenCalled();
    expect(enforcer.getPreparationState(name)).toBeNull();
  });

  it.each([
    { readiness: { ready: true }, expected: "ready" },
    { readiness: { ready: false, code: "trust_gate", reason: "fixture trust prompt" }, expected: "attention_required" },
  ])("allows its own $expected readiness normalization and the next current observation", async ({ readiness, expected }) => {
    const { session, name } = seed();
    const poller = monitor(async () => readiness);
    await poller.pollOnce();
    expect(db.prepare("SELECT startup_status FROM sessions WHERE id = ?").get(session.id)).toEqual({ startup_status: expected });
    expect(send).toHaveBeenCalledTimes(1);
    expect(enforcer.getPreparationState(name)).toMatchObject({ status: "waiting" });
  });

  it.each([
    { path: "sampled", field: "startup_status" },
    { path: "sampled", field: "startup_completed_at" },
    { path: "pending", field: "startup_status" },
    { path: "pending", field: "startup_completed_at" },
  ] as const)("rejects an independent $field change during readiness on the $path path", async ({ path, field }) => {
    const { session, name } = seed("writer@fixture", "ready");
    const entered = deferred<void>();
    const probe = deferred<ReadinessResult>();
    const poller = monitor(() => { entered.resolve(); return probe.promise; });
    if (path === "pending") {
      await poller.pollOnce();
      const prep = enforcer.getPreparationState(name)!;
      writeFileSync(`${prep.mapPath}.tmp`, `# Fixture restore map\n${prep.marker}\n`);
      await poller.pollOnce();
      expect(enforcer.hasPendingPostCompactStage(name)).toBe(true);
      rmSync(join(home, "state", "context-usage", `${name}.json`));
    }
    registry.updateStartupStatus(session.id, "failed");
    const sendsBefore = send.mock.calls.length;
    const poll = poller.pollOnce();
    await entered.promise;
    if (field === "startup_status") registry.updateStartupStatus(session.id, "attention_required");
    else registry.updateStartupStatus(session.id, "failed", "2026-01-01T00:00:00.000Z");
    probe.resolve({ ready: true });
    await poll;
    expect(send).toHaveBeenCalledTimes(sendsBefore);
    if (path === "sampled") expect(enforcer.getPreparationState(name)).toBeNull();
    else expect(enforcer.hasPendingPostCompactStage(name)).toBe(true);

    await poller.pollOnce();
    expect(send).toHaveBeenCalledTimes(sendsBefore + 1);
  });

  it.each([
    { path: "sampled", field: "startup_status" },
    { path: "sampled", field: "startup_completed_at" },
    { path: "pending", field: "startup_status" },
    { path: "pending", field: "startup_completed_at" },
  ] as const)("keeps a later seat's usage when its $field changes while an earlier seat is observed ($path)", async ({ path, field }) => {
    const samples = new UsageSamplesStore(db);
    const startup = path === "pending" ? "ready" : "failed";
    const seats = [seed("first@fixture", startup), seed("second@fixture", startup)];
    let blockNext = false;
    const entered = deferred<NodeBinding>();
    const probe = deferred<ReadinessResult>();
    const poller = monitor(binding => {
      if (!blockNext) return Promise.resolve({ ready: true });
      blockNext = false;
      entered.resolve(binding);
      return probe.promise;
    }, samples);
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    let sampledAt = minutesAgo(0);
    if (path === "pending") {
      await poller.pollOnce();
      for (const { name } of seats) {
        const prep = enforcer.getPreparationState(name)!;
        writeFileSync(`${prep.mapPath}.tmp`, `# Fixture restore map\n${prep.marker}\n`);
      }
      await poller.pollOnce();
      for (const { name } of seats) expect(enforcer.hasPendingPostCompactStage(name)).toBe(true);
      // A known but stale sample is still recorded, and leaves the pending stage to drain.
      sampledAt = minutesAgo(20);
      for (const { session } of seats) registry.updateStartupStatus(session.id, "failed");
    }
    for (const { name } of seats) usage(name, 90, sampledAt);
    const sendsTo = (name: string) => send.mock.calls.filter(args => args[0] === name).length;
    const sentBefore = new Map(seats.map(({ name }) => [name, sendsTo(name)]));

    blockNext = true;
    const poll = poller.pollOnce();
    const first = await entered.promise;
    const later = seats.find(seat => seat.node.id !== first.nodeId)!;
    if (field === "startup_status") registry.updateStartupStatus(later.session.id, "attention_required");
    else registry.updateStartupStatus(later.session.id, "failed", "2026-01-01T00:00:00.000Z");
    const readiness = () => db.prepare("SELECT startup_status, startup_completed_at FROM sessions WHERE id = ?").get(later.session.id);
    const changed = readiness();
    probe.resolve({ ready: true });
    await poll;

    const series = () => (db.prepare(
      "SELECT sampled_at FROM usage_samples WHERE lane = 'context' AND seat_session = ? ORDER BY id",
    ).all(later.name) as Array<{ sampled_at: string }>).map(row => row.sampled_at);
    expect(store.getForNode(later.node.id, later.name)).toMatchObject({ usedPercentage: 90, sampledAt });
    expect(series()).toContain(sampledAt);
    // The stale observation neither normalizes nor compacts or drains.
    expect(readiness()).toEqual(changed);
    expect(sendsTo(later.name)).toBe(sentBefore.get(later.name));
    if (path === "sampled") expect(enforcer.getPreparationState(later.name)).toBeNull();
    else expect(enforcer.hasPendingPostCompactStage(later.name)).toBe(true);

    const nextSampledAt = path === "pending" ? minutesAgo(19) : minutesAgo(0);
    usage(later.name, 91, nextSampledAt);
    await poller.pollOnce();
    expect(series().indexOf(sampledAt)).toBeGreaterThanOrEqual(0);
    expect(series().indexOf(nextSampledAt)).toBeGreaterThan(series().indexOf(sampledAt));
    expect(store.getForNode(later.node.id, later.name)).toMatchObject({ usedPercentage: 91, sampledAt: nextSampledAt });
  });

  it.each(["startup_status", "startup_completed_at"] as const)(
    "rejects a later %s change after its own normalization while waiting for the lease", async field => {
      const { node, session, name } = seed();
      const entered = deferred<void>();
      const release = deferred<void>();
      const queued = deferred<void>();
      const compact = enforcer.maybeAutoCompact.bind(enforcer);
      vi.spyOn(enforcer, "maybeAutoCompact").mockImplementation(input => { queued.resolve(); return compact(input); });
      const lifecycle = guard.lifecycle([node.id], async () => {
        entered.resolve();
        await release.promise;
        if (field === "startup_status") registry.updateStartupStatus(session.id, "attention_required");
        else registry.updateStartupStatus(session.id, "ready", "2026-01-01T00:00:00.000Z");
      });
      await entered.promise;
      const poller = monitor(async () => ({ ready: true }));
      const poll = poller.pollOnce();
      await queued.promise;
      expect(db.prepare("SELECT startup_status FROM sessions WHERE id = ?").get(session.id)).toEqual({ startup_status: "ready" });
      release.resolve();
      await lifecycle;
      await poll;
      expect(send).not.toHaveBeenCalled();
      expect(enforcer.getPreparationState(name)).toBeNull();
      await poller.pollOnce();
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it("does not advance an unsampled pending stage after a queued stop, then drains a current poll", async () => {
    const { node, session, name } = seed("writer@fixture", "ready");
    const poller = monitor(async () => ({ ready: true }));
    await poller.pollOnce();
    const prep = enforcer.getPreparationState(name)!;
    writeFileSync(`${prep.mapPath}.tmp`, `# Fixture restore map\n${prep.marker}\n`);
    await poller.pollOnce();
    expect(send).toHaveBeenCalledTimes(2);
    expect(enforcer.hasPendingPostCompactStage(name)).toBe(true);
    rmSync(join(home, "state", "context-usage", `${name}.json`));

    const entered = deferred<void>();
    const release = deferred<void>();
    const queued = deferred<void>();
    const drain = enforcer.drainPendingPostCompactStage.bind(enforcer);
    vi.spyOn(enforcer, "drainPendingPostCompactStage").mockImplementation(input => { queued.resolve(); return drain(input); });
    const lifecycle = guard.lifecycle([node.id], async () => {
      entered.resolve();
      await release.promise;
      registry.updateStatus(session.id, "exited");
    });
    await entered.promise;
    const poll = poller.pollOnce();
    await queued.promise;
    release.resolve();
    await lifecycle;
    await poll;
    expect(send).toHaveBeenCalledTimes(2);
    expect(enforcer.hasPendingPostCompactStage(name)).toBe(true);

    registry.updateStatus(session.id, "running");
    await poller.pollOnce();
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[2]?.[1]).toContain("OpenRig post-compaction turn boundary.");
  });

  // #2682: the monitor's drain for a stale or unknown sample carries the seat's newest usage and conversation, so a held
  // map whose context dropped (or whose conversation changed) while no fresh sample came never compacts.
  describe("a held map and the newest sample at the drain (#2682)", () => {
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const compacts = () => send.mock.calls.filter(args => String(args[1]).startsWith("/compact"));
    /** An automatic attempt whose map is complete and whose /compact found a draft in the box: it is held. */
    async function held() {
      const { name } = seed("writer@fixture", "ready");
      const poller = monitor(async () => ({ ready: true }));
      await poller.pollOnce();
      const prep = enforcer.getPreparationState(name)!;
      expect(prep).toMatchObject({ status: "waiting" });
      writeFileSync(`${prep.mapPath}.tmp`, `# Fixture restore map\n${prep.marker}\n`);
      send.mockImplementationOnce(async () => ({ ok: false, reason: "draft_input_busy", sent: false }));
      await poller.pollOnce();
      expect(enforcer.getPreparationState(name)).toMatchObject({ status: "waiting", prepared: true });
      expect(compacts()).toHaveLength(1);
      return { name, poller, prep };
    }

    it.each(["fresh", "stale"] as const)("r11 accepted low A clears a live non-prepared attempt before an identity-free drain (%s)", async freshness => {
      const { name } = seed("writer@fixture", "ready");
      const poller = monitor(async () => ({ ready: true }));
      await poller.pollOnce();
      const prep = enforcer.getPreparationState(name)!;
      expect(prep.prepared).toBeUndefined();
      const sidecar = join(home, "state", "context-usage", `${name}.json`);
      usage(name, 90, minutesAgo(0), "unproven-B");
      writeFileSync(sidecar, JSON.stringify({ ...JSON.parse(fs.readFileSync(sidecar, "utf8")), occupant_generation: null }));
      await poller.pollOnce();
      expect(enforcer.getPreparationState(name)?.conversationIdentityUnresolved).toBe(true);
      writeFileSync(`${prep.mapPath}.tmp`, `# Fixture restore map\n${prep.marker}\n`);
      const nodeId = guard.target(name).nodeId;
      await guard.set(nodeId, true, "owner@fixture", "pause");
      usage(name, 20, minutesAgo(freshness === "stale" ? 20 : 0));
      await poller.pollOnce();
      expect(enforcer.getPreparationState(name)).toMatchObject({ attemptId: prep.attemptId, status: "waiting" });
      expect(enforcer.getPreparationState(name)?.conversationIdentityUnresolved).toBeUndefined();
      const record = JSON.parse(fs.readFileSync(join(dirname(prep.mapPath), "COMPACTION-STATE.json"), "utf8"));
      expect(record.conversationIdentityUnresolved).toBeUndefined();
      expect(compacts()).toHaveLength(0);
      rmSync(sidecar);
      await guard.set(nodeId, false, "owner@fixture", "resume");
      await poller.pollOnce();
      expect(compacts()).toHaveLength(1);
    });

    it.each(["fresh", "unknown"] as const)("r11 B can prepare after retiring A's owed restore (%s)", async freshness => {
      const { name, poller, prep } = await held();
      await poller.pollOnce();
      expect(enforcer.hasPendingPostCompactStage(name)).toBe(true);
      usage(name, freshness === "fresh" ? 90 : null, minutesAgo(0), "accepted-B");
      await poller.pollOnce();
      expect(enforcer.hasPendingPostCompactStage(name)).toBe(false);
      expect(enforcer.getPreparationState(name)).toBeNull();
      const old = JSON.parse(fs.readFileSync(join(dirname(prep.mapPath), "COMPACTION-STATE.json"), "utf8"));
      expect(old.phase).toBe("ended");
      const before = send.mock.calls.length;
      // B re-arms through the existing low/high usage and time rules; A is no longer its current attempt.
      usage(name, 20, minutesAgo(0), "accepted-B");
      await poller.pollOnce();
      const later = Date.now() + 61_000;
      vi.spyOn(Date, "now").mockReturnValue(later);
      usage(name, 90, new Date(later).toISOString(), "accepted-B");
      await poller.pollOnce();
      expect(send).toHaveBeenCalledTimes(before + 1);
      const next = enforcer.getPreparationState(name)!;
      expect(next).toMatchObject({ status: "waiting", compact: "not_sent" });
      expect(next.attemptId).not.toBe(prep.attemptId);
      const current = JSON.parse(fs.readFileSync(join(dirname(next.mapPath), "COMPACTION-STATE.json"), "utf8"));
      expect(current.sessionId).toBe("accepted-B");
      expect(compacts()).toHaveLength(2); // Refused A call plus its actual /compact, never replayed for B.
    });

    const r10Changes = (["prepared", "post-compact"] as const).flatMap(stage =>
      (["fresh-known", "stale-known", "unknown"] as const).flatMap(sample =>
        [false, true].flatMap(priorConflict => (["missing", "parse"] as const).flatMap(gap =>
          (["absent", "older-A"] as const).map(hook => ({ stage, sample, priorConflict, gap, hook }))))));
    it.each(r10Changes)("r10 retires A before write admission: $stage/$sample/held=$priorConflict/$gap/$hook", async ({ stage, sample, priorConflict, gap, hook }) => {
      const { name, poller, prep } = await held();
      if (stage === "post-compact") await poller.pollOnce();
      const sidecar = join(home, "state", "context-usage", `${name}.json`);
      const nodeId = guard.target(name).nodeId;
      if (priorConflict) {
        usage(name, 90, minutesAgo(0), "unproven-B");
        writeFileSync(sidecar, JSON.stringify({ ...JSON.parse(fs.readFileSync(sidecar, "utf8")), occupant_generation: null }));
        await poller.pollOnce();
        expect(enforcer.getPreparationState(name)?.conversationIdentityUnresolved).toBe(true);
      }
      if (hook === "older-A") {
        const session = db.prepare("SELECT id FROM sessions WHERE node_id = ?").get(nodeId) as { id: string };
        registry.updateResumeToken(session.id, "claude_id", "native-fixture", "hook");
      }
      const before = send.mock.calls.length;
      await guard.set(nodeId, true, "owner@fixture", "pause");
      usage(name, sample === "unknown" ? null : 90, minutesAgo(sample === "stale-known" ? 20 : 0), "accepted-B");
      await poller.pollOnce();
      expect(send).toHaveBeenCalledTimes(before);
      // Proven B retirement removes an owed A attempt; waiting-map retirement keeps its normal cooldown state.
      if (stage === "post-compact") expect(enforcer.getPreparationState(name)).toBeNull();
      else expect(enforcer.getPreparationState(name)).toMatchObject({ attemptId: prep.attemptId, status: "stopped" });
      expect(enforcer.hasPendingPostCompactStage(name)).toBe(false);
      const record = JSON.parse(fs.readFileSync(join(dirname(prep.mapPath), "COMPACTION-STATE.json"), "utf8"));
      expect(record.phase).toBe("ended");
      if (gap === "missing") rmSync(sidecar); else writeFileSync(sidecar, "{");
      await poller.pollOnce();
      await guard.set(nodeId, false, "owner@fixture", "resume");
      await poller.pollOnce();
      expect(send).toHaveBeenCalledTimes(before);
    });

    it.each((["prepared", "post-compact"] as const).flatMap(stage =>
      (["fresh-known", "unknown"] as const).map(sample => ({ stage, sample }))))(
      "r10 accepted A resolves its own conflict while paused, then delivers: $stage/$sample", async ({ stage, sample }) => {
        const { name, poller } = await held();
        if (stage === "post-compact") await poller.pollOnce();
        const sidecar = join(home, "state", "context-usage", `${name}.json`);
        usage(name, 90, minutesAgo(0), "unproven-B");
        writeFileSync(sidecar, JSON.stringify({ ...JSON.parse(fs.readFileSync(sidecar, "utf8")), occupant_generation: null }));
        await poller.pollOnce();
        expect(enforcer.getPreparationState(name)?.conversationIdentityUnresolved).toBe(true);
        const before = send.mock.calls.length;
        const nodeId = guard.target(name).nodeId;
        await guard.set(nodeId, true, "owner@fixture", "pause");
        usage(name, sample === "unknown" ? null : 90);
        await poller.pollOnce();
        expect(enforcer.getPreparationState(name)?.conversationIdentityUnresolved).toBeUndefined();
        expect(send).toHaveBeenCalledTimes(before);
        rmSync(sidecar);
        await guard.set(nodeId, false, "owner@fixture", "resume");
        await poller.pollOnce();
        expect(send).toHaveBeenCalledTimes(before + 1);
      });

    it("r10 records a fresh accepted dip while typing is paused", async () => {
      const { name, poller, prep } = await held();
      const nodeId = guard.target(name).nodeId;
      await guard.set(nodeId, true, "owner@fixture", "pause");
      usage(name, 20);
      await poller.pollOnce();
      expect(enforcer.getPreparationState(name)).toMatchObject({ attemptId: prep.attemptId, status: "stopped" });
      rmSync(join(home, "state", "context-usage", `${name}.json`));
      await guard.set(nodeId, false, "owner@fixture", "resume");
      await poller.pollOnce();
      expect(compacts()).toHaveLength(1);
    });

    it("r9 records a confirmed conversation change while typing is paused", async () => {
      const { name, poller, prep } = await held();
      const nodeId = guard.target(name).nodeId;
      await guard.set(nodeId, true, "owner@fixture", "pause");
      usage(name, null, minutesAgo(0), "native-after-clear");
      await poller.pollOnce();
      expect(enforcer.getPreparationState(name)).toMatchObject({ attemptId: prep.attemptId, status: "stopped" });
      rmSync(join(home, "state", "context-usage", `${name}.json`));
      await guard.set(nodeId, false, "owner@fixture", "resume");
      await poller.pollOnce();
      expect(compacts()).toHaveLength(1); // The earlier refused call only.
    });

    it.each(["prepared", "post-compact"])("r9 records a rejected writer conflict while typing is paused (%s)", async stage => {
      const { name, poller } = await held();
      if (stage === "post-compact") await poller.pollOnce();
      const before = send.mock.calls.length;
      const nodeId = guard.target(name).nodeId;
      await guard.set(nodeId, true, "owner@fixture", "pause");
      const sidecar = join(home, "state", "context-usage", `${name}.json`);
      usage(name, 90, minutesAgo(0), "unproven-B");
      writeFileSync(sidecar, JSON.stringify({ ...JSON.parse(fs.readFileSync(sidecar, "utf8")), occupant_generation: null }));
      await poller.pollOnce();
      expect(enforcer.getPreparationState(name)?.conversationIdentityUnresolved).toBe(true);
      rmSync(sidecar);
      await guard.set(nodeId, false, "owner@fixture", "resume");
      await poller.pollOnce();
      expect(send).toHaveBeenCalledTimes(before);
    });

    it.each(["prepared", "post-compact"])("r9 absence alone does not add an identity hold while typing is paused (%s)", async stage => {
      const { name, poller } = await held();
      if (stage === "post-compact") await poller.pollOnce();
      const before = send.mock.calls.length;
      const nodeId = guard.target(name).nodeId;
      await guard.set(nodeId, true, "owner@fixture", "pause");
      rmSync(join(home, "state", "context-usage", `${name}.json`));
      await poller.pollOnce();
      expect(send).toHaveBeenCalledTimes(before);
      expect(enforcer.getPreparationState(name)?.conversationIdentityUnresolved).toBeUndefined();
      await guard.set(nodeId, false, "owner@fixture", "resume");
      await poller.pollOnce();
      expect(send).toHaveBeenCalledTimes(before + 1);
    });

    it.each(["prepared", "post-compact"])("r9 revalidates a queued identity observation before custody effects (%s)", async stage => {
      const { name, poller, prep } = await held();
      if (stage === "post-compact") await poller.pollOnce();
      const before = send.mock.calls.length;
      const nodeId = guard.target(name).nodeId;
      const entered = deferred<void>(), release = deferred<void>(), queued = deferred<void>();
      const custody = guard.custody.bind(guard);
      vi.spyOn(guard, "custody").mockImplementation((...args) => { queued.resolve(); return custody(...args); });
      const lifecycle = guard.lifecycle([nodeId], async () => {
        entered.resolve(); await release.promise;
        registry.mintOccupantTenure(nodeId, "handover");
        guard.rebindLifecycle(nodeId);
      });
      await entered.promise;
      usage(name, null, minutesAgo(0), "native-after-clear");
      const poll = poller.pollOnce();
      await queued.promise;
      release.resolve(); await lifecycle; await poll;
      expect(send).toHaveBeenCalledTimes(before);
      // The obsolete sample must neither stop the old map nor mark the replacement's identity as conflicted.
      expect(enforcer.getPreparationState(name)?.conversationIdentityUnresolved).toBeUndefined();
      const record = JSON.parse(fs.readFileSync(join(dirname(prep.mapPath), "COMPACTION-STATE.json"), "utf8"));
      expect(record.reason).not.toBe("below_threshold_while_prepared");
    });

    it("r12 retries a dirty retirement without pending work, then restart keeps it ended", async () => {
      const ended = vi.fn();
      enforcer = new ClaudeCompactionEnforcer(new SettingsStore(join(home, "settings.json")), transport, {
        openrigHome: home, onCompactionDebtEnded: ended,
        resolveOccupantGeneration: seat => registry.currentOccupantGenerationForSession(seat),
      });
      const { name, poller, prep } = await held();
      await poller.pollOnce();
      expect(enforcer.hasPendingPostCompactStage(name)).toBe(true);
      const file = join(dirname(prep.mapPath), "COMPACTION-STATE.json");
      const rename = fs.renameSync;
      let failing = true, journalWrites = 0;
      vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (String(to) === file) {
          journalWrites++;
          if (failing) throw new Error("fixture retirement write unavailable");
        }
        rename(from, to);
      });
      syncBuiltinESMExports();
      usage(name, 20, minutesAgo(0), "conversation-B");
      await poller.pollOnce();
      expect(enforcer.getPreparationState(name)).toBeNull();
      expect(enforcer.hasPendingPostCompactStage(name)).toBe(false);
      expect(ended).toHaveBeenCalledWith(expect.objectContaining({ attemptId: prep.attemptId, reason: "conversation_changed" }));
      expect(JSON.parse(fs.readFileSync(file, "utf8")).phase).toBe("turn_boundary");
      failing = false;
      const before = send.mock.calls.length;
      rmSync(join(home, "state", "context-usage", `${name}.json`));
      await poller.pollOnce();
      expect(JSON.parse(fs.readFileSync(file, "utf8")).phase).toBe("ended");
      const written = journalWrites;
      await poller.pollOnce();
      expect(journalWrites).toBe(written);
      enforcer = new ClaudeCompactionEnforcer(new SettingsStore(join(home, "settings.json")), transport, {
        openrigHome: home, daemonInstance: "restart-after-retirement-write",
        resolveOccupantGeneration: seat => registry.currentOccupantGenerationForSession(seat),
      });
      await monitor(async () => ({ ready: true })).pollOnce();
      expect(enforcer.hasPendingPostCompactStage(name)).toBe(false);
      expect(send).toHaveBeenCalledTimes(before);
    });

    it("r9 retries a failed hold journal write once and recovers that hold after restart", async () => {
      const { name, poller, prep } = await held();
      const file = join(dirname(prep.mapPath), "COMPACTION-STATE.json");
      const rename = fs.renameSync;
      let failing = true, journalWrites = 0;
      vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (String(to) === file) {
          journalWrites++;
          if (failing) throw new Error("fixture rename unavailable");
        }
        rename(from, to);
      });
      syncBuiltinESMExports();
      const sidecar = join(home, "state", "context-usage", `${name}.json`);
      usage(name, 90, minutesAgo(0), "unproven-B");
      writeFileSync(sidecar, JSON.stringify({ ...JSON.parse(fs.readFileSync(sidecar, "utf8")), occupant_generation: null }));
      await poller.pollOnce();
      expect(enforcer.getPreparationState(name)?.conversationIdentityUnresolved).toBe(true);
      expect(JSON.parse(fs.readFileSync(file, "utf8")).conversationIdentityUnresolved).toBeUndefined();
      failing = false;
      rmSync(sidecar);
      await poller.pollOnce();
      expect(JSON.parse(fs.readFileSync(file, "utf8")).conversationIdentityUnresolved).toBe(true);
      const written = journalWrites;
      await poller.pollOnce();
      expect(journalWrites).toBe(written); // Successful persistence is not repeated each poll.
      enforcer = new ClaudeCompactionEnforcer(new SettingsStore(join(home, "settings.json")), transport, {
        openrigHome: home, daemonInstance: "restart-after-hold-write",
        resolveOccupantGeneration: seat => registry.currentOccupantGenerationForSession(seat),
      });
      await monitor(async () => ({ ready: true })).pollOnce();
      expect(enforcer.getPreparationState(name)).toMatchObject({ attemptId: prep.attemptId, conversationIdentityUnresolved: true });
      expect(compacts()).toHaveLength(1);
    });

    it.each(["fresh", "stale", "rejected"])("r9 applies only accepted usage dips before an identity hold (%s)", async kind => {
      const { name, poller, prep } = await held();
      const sidecar = join(home, "state", "context-usage", `${name}.json`);
      usage(name, 90, minutesAgo(0), "unproven-B");
      writeFileSync(sidecar, JSON.stringify({ ...JSON.parse(fs.readFileSync(sidecar, "utf8")), occupant_generation: null }));
      await poller.pollOnce();
      expect(enforcer.getPreparationState(name)?.conversationIdentityUnresolved).toBe(true);
      usage(name, 20, minutesAgo(kind === "stale" ? 20 : 0), "");
      if (kind === "rejected") writeFileSync(sidecar, JSON.stringify({ ...JSON.parse(fs.readFileSync(sidecar, "utf8")), occupant_generation: "retired" }));
      await poller.pollOnce();
      expect(enforcer.getPreparationState(name)).toMatchObject({ attemptId: prep.attemptId,
        status: kind === "rejected" ? "waiting" : "stopped" });
      if (kind !== "rejected") {
        usage(name, 90);
        await poller.pollOnce();
        expect(compacts()).toHaveLength(1);
      }
    });

    it.each([
      { label: "an old known sample at 20%", percentage: 20, sessionId: "native-fixture", lastUsedPercentage: 20 },
      { label: "an old known sample from another conversation", percentage: 90, sessionId: "native-other", lastUsedPercentage: 90 },
    ])("$label: the drain gets the sample's usage and conversation, and no /compact goes", async ({ percentage, sessionId, lastUsedPercentage }) => {
      const { name, poller, prep } = await held();
      const drain = vi.spyOn(enforcer, "drainPendingPreparedCompact");
      usage(name, percentage, minutesAgo(20), sessionId);
      await poller.pollOnce();
      expect(drain).toHaveBeenCalledWith(expect.objectContaining({ sessionName: name, lastUsedPercentage, sessionId }));
      expect(compacts()).toHaveLength(1);
      expect(enforcer.getPreparationState(name)).toMatchObject({
        attemptId: prep.attemptId, status: "stopped", reason: "below_threshold_while_prepared",
      });
    });

    it("the first sample after a /clear, with no percentage yet, still names the new conversation: no /compact goes", async () => {
      const { name, poller, prep } = await held();
      const drain = vi.spyOn(enforcer, "drainPendingPreparedCompact");
      usage(name, null, minutesAgo(0), "native-after-clear");
      await poller.pollOnce();
      expect(drain).toHaveBeenCalledWith(expect.objectContaining({ lastUsedPercentage: null, sessionId: "native-after-clear" }));
      expect(compacts()).toHaveLength(1);
      expect(enforcer.getPreparationState(name)).toMatchObject({
        attemptId: prep.attemptId, status: "stopped", reason: "below_threshold_while_prepared",
      });
    });

    it("an old known sample still above, in the same conversation, lets the held /compact go", async () => {
      const { name, poller } = await held();
      usage(name, 90, minutesAgo(20));
      await poller.pollOnce();
      expect(compacts()).toHaveLength(2);
    });
  });
});
