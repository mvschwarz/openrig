import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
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
    // A fallback is owned history, but a rejected poll cannot authorize fresh compaction.
    expect(maybeAutoCompact).not.toHaveBeenCalled();
    expect(appendContextSample).not.toHaveBeenCalled();
    expect(drainPendingPreparedCompact).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: hasPrevious ? "current-conversation" : null,
      lastUsedPercentage: null, conversationChangeOnly: true,
    }));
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

describe("a refused sample is reported beside the reading it can't replace", () => {
  let db: Database.Database;
  let store: ContextUsageStore;
  let registry: SessionRegistry;
  let nodeId: string;
  let earlierLaunch: string;
  let currentLaunch: string;
  const seat = "worker@test";
  beforeEach(() => {
    db = createAllMigrationsTestDb();
    const rigs = new RigRepository(db);
    nodeId = rigs.addNode(rigs.createRig("test").id, "worker", { runtime: "claude-code" }).id;
    registry = new SessionRegistry(db);
    registry.registerSession(nodeId, seat);
    earlierLaunch = registry.currentOccupantTenure(nodeId)!.generationUuid;
    registry.registerSession(nodeId, seat);
    currentLaunch = registry.currentOccupantTenure(nodeId)!.generationUuid;
    db.prepare("UPDATE sessions SET status = 'running', resume_type = 'claude_id', resume_token = 'conversation' WHERE node_id = ?").run(nodeId);
    store = new ContextUsageStore(db, { stateDir: "/unused",
      resolveOccupantGeneration: id => registry.currentOccupantTenure(id)?.generationUuid ?? null });
  });
  afterEach(() => db.close());
  function sample(percent: number, generation: string, sampledAt = new Date().toISOString()) {
    return store.normalizeSample({ session_name: seat, session_id: "conversation", occupant_generation: generation, sampled_at: sampledAt,
      context_window: { context_window_size: 200000, used_percentage: percent, remaining_percentage: 100 - percent } });
  }
  const read = () => [store.getForNode(nodeId, seat), store.getForNodes([{ nodeId, currentSessionName: seat }]).get(nodeId)!];

  it("keeps the accepted reading, names the refused writer, and clears it once an owned sample arrives", () => {
    store.persist(nodeId, sample(30, currentLaunch));
    const refused = sample(95, earlierLaunch);
    expect(store.persist(nodeId, refused)).not.toBe(refused);
    for (const usage of read()) {
      expect(usage).toMatchObject({ availability: "known", usedPercentage: 30, occupantGeneration: currentLaunch,
        rejectedSample: { reason: "stale_generation", sampledAt: refused.sampledAt, sampleSessionName: seat,
          sampleGeneration: earlierLaunch, currentGeneration: currentLaunch } });
    }
    store.persist(nodeId, sample(35, currentLaunch));
    for (const usage of read()) {
      expect(usage.usedPercentage).toBe(35);
      expect(usage).not.toHaveProperty("rejectedSample");
    }
  });

  it("names the refused writer when there is no accepted reading to keep", () => {
    store.persist(nodeId, sample(95, earlierLaunch));
    for (const usage of read()) {
      expect(usage).toMatchObject({ availability: "unknown", reason: "stale_generation", usedPercentage: null,
        rejectedSample: { reason: "stale_generation", sampleGeneration: earlierLaunch, currentGeneration: currentLaunch } });
    }
  });

  // The refusal decision falls back to the registry when no resolver is passed, so its explanation does too.
  it("a store built without a generation resolver names the registry's current generation beside the refusal", () => {
    const plain = new ContextUsageStore(db, { stateDir: "/unused" });
    plain.persist(nodeId, plain.normalizeSample({ session_name: seat, session_id: "conversation", occupant_generation: earlierLaunch,
      sampled_at: new Date().toISOString(), context_window: { context_window_size: 200000, used_percentage: 95, remaining_percentage: 5 } }));
    for (const usage of [plain.getForNode(nodeId, seat), plain.getForNodes([{ nodeId, currentSessionName: seat }]).get(nodeId)!]) {
      expect(usage).toMatchObject({ rejectedSample: { reason: "stale_generation", sampleGeneration: earlierLaunch, currentGeneration: currentLaunch } });
    }
  });

  it("doesn't show a refusal once a new occupant is registered before the next poll", () => {
    store.persist(nodeId, sample(30, currentLaunch));
    store.persist(nodeId, sample(95, earlierLaunch));
    expect(read()[0]).toMatchObject({ rejectedSample: { currentGeneration: currentLaunch } });
    // A handover registers the next occupant; the refusal named a generation that is no longer the seat's.
    registry.registerSession(nodeId, seat, "handover");
    expect(registry.currentOccupantTenure(nodeId)!.generationUuid).not.toBe(currentLaunch);
    for (const usage of read()) expect(usage).not.toHaveProperty("rejectedSample");
  });

  it("accepts a fresh sample from a resumed process after reconcile binds it, and still refuses an earlier launch's writer", () => {
    store.persist(nodeId, sample(40, currentLaunch, new Date(Date.now() - 120_000).toISOString()));
    // The process keeps running; reconcile supersedes its row and binds it again as a no-launch adoption.
    db.prepare("UPDATE sessions SET status = 'superseded' WHERE node_id = ?").run(nodeId);
    registry.registerClaimedSession(nodeId, seat);
    db.prepare("UPDATE sessions SET resume_type = 'claude_id', resume_token = 'conversation' WHERE node_id = ? AND status = 'running'").run(nodeId);
    const adopted = registry.currentOccupantTenure(nodeId)!;
    expect(adopted.kind).toBe("adopt");
    expect(adopted.generationUuid).not.toBe(currentLaunch);
    // Its collector still carries the generation its launch set, taken after the adoption.
    const fresh = sample(41, currentLaunch);
    expect(store.persist(nodeId, fresh)).toBe(fresh);
    for (const usage of read()) {
      expect(usage).toMatchObject({ availability: "known", usedPercentage: 41, sampledAt: fresh.sampledAt, fresh: true });
      expect(usage).not.toHaveProperty("rejectedSample");
    }
    // An adoption doesn't revive an earlier launch: a generation inherited from a stale shell or tmux environment stays refused.
    store.persist(nodeId, sample(90, earlierLaunch));
    expect(read()[0]).toMatchObject({ usedPercentage: 41,
      rejectedSample: { reason: "stale_generation", sampleGeneration: earlierLaunch, currentGeneration: adopted.generationUuid } });
  });

  it("refuses the generation a stale environment gives the real collector, and says which", () => {
    store.persist(nodeId, sample(30, currentLaunch));
    const dir = mkdtempSync(join(tmpdir(), "refused-collector-"));
    try {
      const sidecar = join(dir, `${seat}.json`);
      const statusLine = JSON.stringify({ session_id: "conversation", session_name: seat,
        context_window: { context_window_size: 200000, used_percentage: 88, remaining_percentage: 12 } });
      // Claude runs its status line with the environment its settings `env` produced over what Claude inherited.
      const run = spawnSync(process.execPath, [join(import.meta.dirname, "../assets/claude-statusline-context.cjs"), sidecar], {
        input: statusLine, encoding: "utf-8",
        env: { ...process.env, OPENRIG_SESSION_NAME: seat, OPENRIG_OCCUPANT_GENERATION: earlierLaunch },
      });
      expect(run.status).toBe(0);
      const written = store.normalizeSample(JSON.parse(readFileSync(sidecar, "utf-8")));
      expect(written.occupantGeneration).toBe(earlierLaunch);
      store.persist(nodeId, written);
      expect(read()[0]).toMatchObject({ usedPercentage: 30,
        rejectedSample: { reason: "stale_generation", sampleGeneration: earlierLaunch, currentGeneration: currentLaunch } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
