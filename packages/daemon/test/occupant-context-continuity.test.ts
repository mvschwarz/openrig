import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { ContextMonitor } from "../src/domain/context-monitor.js";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { buildRebuildPrimingChain } from "../src/domain/rebuild-priming-chain.js";

describe("context samples belong to the continuing occupant", () => {
  let db: Database.Database;
  let store: ContextUsageStore;
  let registry: SessionRegistry;
  let watchdog: WatchdogJobsRepository;
  let nodeId: string;
  let oldGeneration: string;
  let currentGeneration: string;
  const seat = "worker@test";
  beforeEach(() => {
    db = createAllMigrationsTestDb();
    const rigs = new RigRepository(db);
    nodeId = rigs.addNode(rigs.createRig("test").id, "worker", { runtime: "claude-code" }).id;
    registry = new SessionRegistry(db);
    registry.registerSession(nodeId, seat);
    oldGeneration = registry.currentOccupantTenure(nodeId)!.generationUuid;
    registry.registerSession(nodeId, seat, "handover");
    currentGeneration = registry.currentOccupantTenure(nodeId)!.generationUuid;
    db.prepare("UPDATE sessions SET status = 'running', resume_type = 'claude_id', resume_token = 'current-conversation' WHERE node_id = ?").run(nodeId);
    db.prepare("UPDATE occupant_tenures SET boot_at = ? WHERE node_id = ?").run(new Date(Date.now() - 60_000).toISOString(), nodeId);
    store = new ContextUsageStore(db, { stateDir: "/unused", resolveOccupantBootAt: id => registry.currentOccupantTenure(id)?.bootAt ?? null,
      resolveOccupantGeneration: id => registry.currentOccupantTenure(id)?.generationUuid ?? null });
    watchdog = new WatchdogJobsRepository(db);
  });
  afterEach(() => db.close());
  function sample(percent: number, generation: string | undefined = currentGeneration, sessionId = "current-conversation") {
    return store.normalizeSample({ session_name: seat, session_id: sessionId,
      ...(generation === undefined ? {} : { occupant_generation: generation }), sampled_at: new Date().toISOString(),
      context_window: { context_window_size: 200000, used_percentage: percent, remaining_percentage: 100 - percent } });
  }
  function values() {
    return [store.getForNode(nodeId, seat).usedPercentage,
      store.getForNodes([{ nodeId, currentSessionName: seat }]).get(nodeId)?.usedPercentage,
      watchdog.findContextUsageForSession(seat, registry.currentOccupantTenure(nodeId)!.generationUuid)?.usedPercentage];
  }
  it.each([[30, 95], [95, 5]])("a late old %s/%s sample cannot replace the current one", (current, old) => {
    store.persist(nodeId, sample(current));
    store.persist(nodeId, sample(old, oldGeneration, "old-conversation"));
    expect(values()).toEqual([current, current, current]);
  });
  it("a foreign seat name cannot erase the current reading", () => {
    store.persist(nodeId, sample(30));
    store.persist(nodeId, { ...sample(95, oldGeneration), sessionName: "retired@test" });
    expect(values()).toEqual([30, 30, 30]);
  });
  it.each([true, false])("the monitor forwards only an owned sample (previous reading: %s)", async hasPrevious => {
    if (hasPrevious) store.persist(nodeId, sample(30));
    vi.spyOn(store, "readAndNormalize").mockReturnValue(sample(95, oldGeneration, "old-conversation"));
    const maybeAutoCompact = vi.fn();
    const appendContextSample = vi.fn();
    const drainPendingPreparedCompact = vi.fn(async () => ({ triggered: false, reason: "no_pending_stage" }));
    const monitor = new ContextMonitor(db, store, undefined, { maybeAutoCompact, drainPendingPreparedCompact } as never,
      undefined, { appendContextSample } as never);
    await monitor.pollOnce();
    if (hasPrevious) {
      expect(maybeAutoCompact).toHaveBeenCalledWith(expect.objectContaining({ usedPercentage: 30, sessionId: "current-conversation" }));
      expect(appendContextSample).toHaveBeenCalledWith(expect.objectContaining({ usedPercentage: 30, nativeSessionId: "current-conversation" }), expect.any(String));
    } else {
      expect(maybeAutoCompact).not.toHaveBeenCalled();
      expect(appendContextSample).not.toHaveBeenCalled();
      expect(drainPendingPreparedCompact).toHaveBeenCalledWith(expect.objectContaining({ sessionId: null }));
    }
    vi.restoreAllMocks();
  });
  it("does not trust a generation after the current registration failed to establish tenure", () => {
    db.prepare("UPDATE sessions SET occupant_tenure_unknown = 1 WHERE node_id = ?").run(nodeId);
    store.persist(nodeId, sample(95));
    expect(store.getForNode(nodeId, seat)).toMatchObject({ availability: "unknown", reason: "ownership_unknown" });
    expect(watchdog.findContextUsageForSession(seat, currentGeneration)).toBeNull();
  });
  it.each(["known", "unknown"])("reads a pre-existing foreign %s row as unknown even when its timestamp is new", availability => {
    store.persist(nodeId, sample(95));
    db.prepare("UPDATE context_usage SET availability = ?, occupant_generation = ?, session_id = 'old-conversation' WHERE node_id = ?").run(availability, oldGeneration, nodeId);
    expect(store.getForNode(nodeId, seat)).toMatchObject({ availability: "unknown", sessionId: null });
    expect(store.getForNodes([{ nodeId, currentSessionName: seat }]).get(nodeId)?.availability).toBe("unknown");
    expect(watchdog.findContextUsageForSession(seat, currentGeneration)).toBeNull();
  });
  it("the watchdog binds only the current writer's transcript, including after adoption", () => {
    store.persist(nodeId, { ...sample(45), transcriptPath: "/current.jsonl" });
    expect(watchdog.findTranscriptPath(seat, currentGeneration)).toBe("/current.jsonl");
    registry.mintOccupantTenure(nodeId, "adopt", "current-conversation");
    const adopted = registry.currentOccupantTenure(nodeId)!.generationUuid;
    expect(watchdog.findTranscriptPath(seat, adopted)).toBe("/current.jsonl");
    db.prepare("UPDATE context_usage SET occupant_generation = ?, transcript_path = '/retired.jsonl' WHERE node_id = ?").run(oldGeneration, nodeId);
    expect(watchdog.findTranscriptPath(seat, adopted)).toBeNull();
  });
  it("a foreign generation does not win by naming the current conversation", () => {
    store.persist(nodeId, sample(95, oldGeneration));
    expect(store.getForNode(nodeId, seat).availability).toBe("unknown");
    expect(watchdog.findContextUsageForSession(seat, currentGeneration)).toBeNull();
  });
  it("keeps the same writer through an adoption with no launch", () => {
    registry.mintOccupantTenure(nodeId, "adopt", "current-conversation");
    store.persist(nodeId, sample(45));
    expect(values()).toEqual([45, 45, 45]);
  });
  it("accepts a current writer's legitimate clear before the resume record catches up", () => {
    store.persist(nodeId, sample(4, currentGeneration, "cleared-conversation"));
    expect(values()).toEqual([4, 4, 4]);
    expect(store.getForNode(nodeId, seat).sessionId).toBe("cleared-conversation");
  });
  it("keeps writer identity in the first clear sample even without a percentage", () => {
    expect(store.normalizeSample({ session_name: seat, session_id: "cleared-conversation", occupant_generation: currentGeneration }))
      .toMatchObject({ availability: "unknown", sessionId: "cleared-conversation", occupantGeneration: currentGeneration });
  });
  it("keeps an accepted clear identity with unknown percentage across a late foreign write", () => {
    store.persist(nodeId, store.normalizeSample({ session_name: seat, session_id: "cleared-conversation",
      occupant_generation: currentGeneration, transcript_path: "/cleared.jsonl", sampled_at: new Date().toISOString() }));
    const accepted = store.persist(nodeId, sample(95, oldGeneration, "old-conversation"));
    expect(accepted).toMatchObject({ availability: "unknown", usedPercentage: null,
      sessionId: "cleared-conversation", occupantGeneration: currentGeneration });
    expect(store.getForNode(nodeId, seat)).toMatchObject({ availability: "unknown", sessionId: "cleared-conversation" });
    expect(watchdog.findTranscriptPath(seat, currentGeneration)).toBe("/cleared.jsonl");
  });
  it("does not infer ownership for a generationless sample from its seat filename", () => {
    const usage = sample(95); delete usage.occupantGeneration; usage.sessionId = "unidentified-conversation";
    store.persist(nodeId, usage);
    expect(store.getForNode(nodeId, seat).availability).toBe("unknown");
    expect(watchdog.findContextUsageForSession(seat, currentGeneration)).toBeNull();
  });
  it("accepts a legacy writer when its native conversation matches the current record", () => {
    const usage = sample(40); delete usage.occupantGeneration;
    store.persist(nodeId, usage);
    expect(values()).toEqual([40, 40, 40]);
  });
});

describe("rebuild restore packets name the predecessor", () => {
  let root: string;
  const seat = "worker@test";
  const predecessor = { sessionId: "departing-conversation", transcriptPath: "/records/departing.jsonl" };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "occupant-priming-"));
    mkdirSync(join(root, "compaction/restore-pending"), { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  function marker(identity: object) {
    writeFileSync(join(root, "compaction/restore-pending", `${seat}.json`), JSON.stringify({ outputDir: "/packet", ...identity }));
  }
  async function chain(identity = predecessor) {
    const result = await buildRebuildPrimingChain(seat, { topologyRoot: root, openrigHome: root }, undefined, identity);
    if (!("artifacts" in result)) throw new Error("expected durable chain");
    return result;
  }
  it("includes the predecessor's matching packet", async () => {
    marker({ sessionId: predecessor.sessionId, transcriptPath: predecessor.transcriptPath });
    expect((await chain()).artifacts.map(a => a.address)).toContain("/packet");
  });
  it("uses the transcript premise before an otherwise matching session id", async () => {
    marker({ sessionId: predecessor.sessionId, transcriptPath: "/records/retired.jsonl" });
    expect((await chain()).artifacts.map(a => a.address)).not.toContain("/packet");
  });
  it("accepts the matching transcript premise without a session id", async () => {
    marker({ transcriptPath: predecessor.transcriptPath });
    expect((await chain()).artifacts.map(a => a.address)).toContain("/packet");
  });
  it("omits a retired conversation's packet and names the gap", async () => {
    marker({ sessionId: "retired-conversation", transcriptPath: "/records/retired.jsonl" });
    const result = await chain();
    expect(result.artifacts.map(a => a.address)).not.toContain("/packet");
    expect(result).toMatchObject({ packetGap: expect.stringContaining("predecessor") });
    expect(result.artifacts.map(a => a.label)).toEqual(["authored seat recap (highest trust)", "seat lineage lessons"]);
  });
  it("omits a legacy marker whose owner cannot be established", async () => {
    marker({});
    const result = await chain();
    expect(result.artifacts.map(a => a.address)).not.toContain("/packet");
    expect(result).toMatchObject({ packetGap: expect.stringContaining("identity") });
  });
  it("does not substitute a timestamp for missing predecessor identity", async () => {
    marker({ sessionId: predecessor.sessionId, createdAt: new Date().toISOString() });
    const result = await chain({ sessionId: "", transcriptPath: "" });
    expect(result.artifacts.map(a => a.address)).not.toContain("/packet");
    expect(result).toMatchObject({ packetGap: expect.stringContaining("identity") });
  });
});
