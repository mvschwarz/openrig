import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";
import { PiUsageEntriesStore, validPiUsageFact } from "../src/domain/pi-usage-entries-store.js";
import { extractPiUsageFacts } from "../src/domain/pi-usage-facts.js";
import { claudeContextTokens, readObservedCompactions, recordPiCompactions, AFTER_BASIS_CLAUDE } from "../src/domain/compaction-observations.js";
import { Hono } from "hono";
import { activityRoutes } from "../src/routes/activity.js";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";

const T0 = "2026-04-24T12:00:00.000Z";
const usage = (n: number) => JSON.stringify({ input_tokens: n, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 });

describe("observed compactions (#4219)", () => {
  let db: Database.Database;
  let nodeId: string;
  let sessionName: string;
  let store: AgentActivityStore;
  let ctx: ContextUsageStore;
  let dir: string;

  beforeEach(() => {
    db = createFullTestDb();
    const rigRepo = new RigRepository(db), registry = new SessionRegistry(db);
    const rig = rigRepo.createRig("test-rig");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code" });
    nodeId = node.id; sessionName = "dev-impl@test-rig";
    const s = registry.registerSession(node.id, sessionName);
    registry.updateStatus(s.id, "running");
    store = new AgentActivityStore({ db, eventBus: new EventBus(db), now: () => new Date("2026-04-24T12:00:30.000Z") });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-obs-"));
    ctx = new ContextUsageStore(db, { stateDir: dir });
  });
  afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const sample = (n: number | null, sampledAt: string, generation = "g1") => ({
    availability: "known" as const, reason: null, source: "claude_statusline_json" as const, usedPercentage: 10, remainingPercentage: 90,
    contextWindowSize: 200000, totalInputTokens: 1, totalOutputTokens: 1, currentUsage: n === null ? null : usage(n), transcriptPath: null,
    sessionId: "s", sessionName, sampledAt, fresh: true, occupantGeneration: generation,
  });
  const hook = (hookEvent: string, subtype: string | null, occurredAt: string, generation = "g1") =>
    store.recordHookEvent({ runtime: "claude-code", sessionName, hookEvent, subtype, occurredAt, generation });
  const read = () => readObservedCompactions(db, nodeId, "claude-code");

  it("counts only the seat's own SessionStart(compact) report, once, and not other hooks", () => {
    hook("SessionStart", "startup", T0);
    hook("SessionStart", "resume", T0);
    hook("PreCompact", null, T0);
    expect(read()).toEqual({ status: "known", reader: "claude_session_start_compact", occupants: [] });
    hook("SessionStart", "compact", T0);
    hook("SessionStart", "compact", T0); // the same report again
    const r = read();
    expect(r.status === "known" && r.occupants).toMatchObject([{ occupantGeneration: "g1", count: 1 }]);
  });

  it("records tokens before from the last reading, unknown (NULL) when none; after only from a later reading, naming restore work", () => {
    ctx.persist(nodeId, sample(150000, "2026-04-24T11:59:00.000Z"));
    hook("SessionStart", "compact", T0);
    ctx.persist(nodeId, sample(null, "2026-04-24T12:00:05.000Z")); // right after a compaction: no reading yet
    let o = (read() as any).occupants[0].observations[0];
    expect(o).toMatchObject({ tokensBefore: 150000, tokensAfter: null, afterBasis: null });
    ctx.persist(nodeId, sample(30000, "2026-04-24T12:01:00.000Z"));
    o = (read() as any).occupants[0].observations[0];
    expect(o.tokensAfter).toBe(30000);
    expect(o.afterBasis).toBe(AFTER_BASIS_CLAUDE);
    expect(o.afterBasis).toContain("may_include_restore_work");
    ctx.persist(nodeId, sample(45000, "2026-04-24T12:05:00.000Z")); // a later reading never rewrites it
    expect((read() as any).occupants[0].observations[0].tokensAfter).toBe(30000);
  });

  it("two reports before one sample both take that sample; a sample between settles only the earlier one", () => {
    hook("SessionStart", "compact", "2026-04-24T12:00:00.000Z");
    hook("SessionStart", "compact", "2026-04-24T12:00:10.000Z");
    ctx.persist(nodeId, sample(30000, "2026-04-24T12:01:00.000Z"));
    let obs = (read() as any).occupants[0].observations;
    expect(obs.map((o: any) => o.tokensAfter)).toEqual([30000, 30000]);
    // sample in between: compaction A, a sample, then compaction B, then a later sample
    hook("SessionStart", "compact", "2026-04-24T12:10:00.000Z");
    ctx.persist(nodeId, sample(25000, "2026-04-24T12:11:00.000Z"));
    hook("SessionStart", "compact", "2026-04-24T12:20:00.000Z");
    ctx.persist(nodeId, sample(41000, "2026-04-24T12:21:00.000Z"));
    obs = (read() as any).occupants[0].observations;
    expect(obs.map((o: any) => o.tokensAfter)).toEqual([30000, 30000, 25000, 41000]);
  });

  it("a sample taken before a report is never that report's after", () => {
    hook("SessionStart", "compact", "2026-04-24T12:00:00.000Z");
    ctx.persist(nodeId, sample(9000, "2026-04-23T00:00:00.000Z"));
    expect((read() as any).occupants[0].observations[0].tokensAfter).toBeNull();
  });

  it("each field is unknown on its own: window and before come from the reading, after waits", () => {
    ctx.persist(nodeId, sample(150000, "2026-04-24T11:59:00.000Z"));
    hook("SessionStart", "compact", T0);
    expect((read() as any).occupants[0].observations[0]).toMatchObject({ tokensBefore: 150000, windowTokens: 200000, tokensAfter: null, afterBasis: null });
    hook("SessionStart", "compact", "2026-04-24T12:30:00.000Z"); // no reading held before this one? the stored one is older
    const second = (read() as any).occupants[0].observations[1];
    expect(second.tokensAfter).toBeNull();
  });

  it("a report from a native session that is provably not the seat's own is not counted; unknown ids still are", () => {
    db.prepare("UPDATE sessions SET resume_type = 'claude_id', resume_token = 'own-session' WHERE node_id = ?").run(nodeId);
    store.recordHookEvent({ runtime: "claude-code", sessionName, hookEvent: "SessionStart", subtype: "compact", occurredAt: T0, generation: "g1", sessionId: "helper-session" });
    expect(read()).toMatchObject({ occupants: [] });
    store.recordHookEvent({ runtime: "claude-code", sessionName, hookEvent: "SessionStart", subtype: "compact", occurredAt: T0, generation: "g1", sessionId: "own-session" });
    store.recordHookEvent({ runtime: "claude-code", sessionName, hookEvent: "SessionStart", subtype: "compact", occurredAt: "2026-04-24T12:40:00.000Z", generation: "g1" });
    expect((read() as any).occupants[0].count).toBe(2);
  });

  it("after a no-launch adoption the report counts under the live generation, so one occupant has one count", () => {
    const adopted = new AgentActivityStore({ db, eventBus: new EventBus(db), now: () => new Date("2026-04-24T12:00:30.000Z"),
      resolveOccupantGeneration: () => "live", isRegisteredOccupantGeneration: (_n, g) => g === "g1", isOccupantContinuedByAdoption: (_n, g) => g === "g1" });
    adopted.recordHookEvent({ runtime: "claude-code", sessionName, hookEvent: "SessionStart", subtype: "compact", occurredAt: T0, generation: "g1" });
    adopted.recordHookEvent({ runtime: "claude-code", sessionName, hookEvent: "SessionStart", subtype: "compact", occurredAt: "2026-04-24T13:00:00.000Z", generation: "live" });
    expect((read() as any).occupants.map((o: any) => [o.occupantGeneration, o.count])).toEqual([["live", 2]]);
  });

  it("a sample more than six hours later, or after a newer occupant booted, is not the first reading after it", () => {
    hook("SessionStart", "compact", T0);
    ctx.persist(nodeId, sample(30000, "2026-04-24T19:00:00.000Z"));
    expect((read() as any).occupants[0].observations[0].tokensAfter).toBeNull();
    hook("SessionStart", "compact", "2026-04-25T00:00:00.000Z");
    db.prepare("UPDATE occupant_tenures SET boot_at = '2026-04-25 00:30:00' WHERE node_id = ?").run(nodeId);
    ctx.persist(nodeId, sample(31000, "2026-04-25T01:00:00.000Z"));
    expect((read() as any).occupants[0].observations[1].tokensAfter).toBeNull();
  });

  it("tokens before is unknown when the daemon only holds a reading from after the report", () => {
    ctx.persist(nodeId, sample(30000, "2026-04-24T12:00:10.000Z"));
    hook("SessionStart", "compact", T0);
    expect((read() as any).occupants[0].observations[0].tokensBefore).toBeNull();
  });

  it("keeps occupants apart and survives a re-read from the database", () => {
    hook("SessionStart", "compact", T0, "g1");
    hook("SessionStart", "compact", "2026-04-24T13:00:00.000Z", "g2");
    expect((read() as any).occupants.map((o: any) => [o.occupantGeneration, o.count])).toEqual([["g1", 1], ["g2", 1]]);
  });

  it("Codex and other runtimes read unknown, never 0", () => {
    expect(readObservedCompactions(db, nodeId, "codex")).toEqual({ status: "unknown", reader: null, reason: "codex_signal_not_confirmed" });
    expect(readObservedCompactions(db, nodeId, "terminal")).toMatchObject({ status: "unknown", reason: "runtime_not_integrated" });
  });

  it("claudeContextTokens: zero or partial samples are no reading", () => {
    expect(claudeContextTokens(usage(0))).toBeNull();
    expect(claudeContextTokens(JSON.stringify({ input_tokens: 5 }))).toBeNull();
    expect(claudeContextTokens(usage(7))).toBe(7);
  });

  describe("Pi", () => {
    const entries = [
      { type: "message", id: "a1", timestamp: "2026-04-24T11:00:00.000Z", message: { role: "assistant", usage: { input: 900, output: 10, cacheRead: 0, cacheWrite: 0 } } },
      { type: "compaction", id: "c1", parentId: "a1", timestamp: "2026-04-24T12:00:00.000Z", summary: "s", tokensBefore: 120000, usage: { input: 5, output: 5 } },
      { type: "message", id: "a2", timestamp: "2026-04-24T12:01:00.000Z", message: { role: "assistant", usage: { input: 20000, output: 10, cacheRead: 3000, cacheWrite: 100 } } },
    ];
    beforeEach(() => { migrate(db, ALL_MIGRATIONS.filter((m) => m.name.startsWith("107_") || m.name.startsWith("108_"))); });
    const post = (list: unknown[]) => {
      const facts = extractPiUsageFacts(list, null).facts.map((f) => validPiUsageFact(f)!).map((f) => ({ ...f, origin: "own" as const }));
      new PiUsageEntriesStore(db).record({ seatSession: "p@r", nodeId, generation: "g1", piSessionId: "ps", facts }, T0);
      recordPiCompactions(db, { seatSession: "p@r", nodeId, generation: "g1", piSessionId: "ps",
        compactions: facts.filter((f) => f.kind === "compaction").map((f) => ({ entryId: f.entryId, entryTimestamp: f.entryTimestamp, tokensBefore: f.tokensBefore ?? null })) }, T0);
    };

    it("records the compaction entry's tokensBefore and, once a later assistant turn is stored, its prompt size", () => {
      post(entries.slice(0, 2));
      let r = readObservedCompactions(db, nodeId, "pi") as any;
      expect(r.occupants[0].observations[0]).toMatchObject({ tokensBefore: 120000, tokensAfter: null });
      post(entries); // a later post carries the next turn; the same compaction is not counted twice
      r = readObservedCompactions(db, nodeId, "pi") as any;
      expect(r.occupants[0].count).toBe(1);
      expect(r.occupants[0].observations[0]).toMatchObject({ tokensBefore: 120000, tokensAfter: 23100 });
      expect(r.occupants[0].observations[0].afterBasis).toContain("may_include_restore_work");
    });

    it("a later post carrying only the next assistant turn settles tokens_after of the earlier compaction", () => {
      post(entries.slice(0, 2));
      post([entries[2]!]);
      const r = readObservedCompactions(db, nodeId, "pi") as any;
      expect(r.occupants[0].count).toBe(1);
      expect(r.occupants[0].observations[0].tokensAfter).toBe(23100);
    });

    it("reads unknown, not none, until the seat has reported any Pi usage fact; known counts say they are a lower bound", () => {
      expect(readObservedCompactions(db, nodeId, "pi")).toEqual({ status: "unknown", reader: null, reason: "pi_usage_facts_not_reported" });
      post([entries[0]!]);
      expect(readObservedCompactions(db, nodeId, "pi")).toMatchObject({ status: "known", occupants: [], lowerBound: expect.stringContaining("without usage") });
    });

    const OWN = { createdAt: "2026-04-24T09:00:00.000Z", parentSession: null };
    const routePost = async (list: unknown[], boundary: { createdAt: string; parentSession: string | null } = OWN, generation = "g1") => {
      const hono = new Hono();
      hono.use("*", async (c, next) => {
        c.set("agentActivityStore" as never, { resolveSession: () => ({ sessionId: "sid", rigId: "r", nodeId, sessionName: "p@r", runtime: "pi" }) } as never);
        c.set("activityHookToken" as never, "tok" as never);
        c.set("sessionRegistry" as never, { db } as never);
        await next();
      });
      hono.route("/api/activity", activityRoutes);
      const res = await hono.request("/api/activity/pi-usage", { method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer tok" },
        body: JSON.stringify({ sessionName: "p@r", nodeId, generation, piSessionId: "ps", facts: extractPiUsageFacts(list, boundary).facts }) });
      expect(res.status).toBe(200);
    };

    it("POST /pi-usage records own compaction entries only, with tokensBefore, once", async () => {
      const hono = new Hono();
      hono.use("*", async (c, next) => {
        c.set("agentActivityStore" as never, { resolveSession: () => ({ sessionId: "sid", rigId: "r", nodeId, sessionName: "p@r", runtime: "pi" }) } as never);
        c.set("activityHookToken" as never, "tok" as never);
        c.set("sessionRegistry" as never, { db } as never);
        await next();
      });
      hono.route("/api/activity", activityRoutes);
      const own = extractPiUsageFacts(entries, { createdAt: "2026-04-24T09:00:00.000Z", parentSession: null }).facts;
      const inherited = extractPiUsageFacts([{ ...entries[1], id: "c0", timestamp: "2026-04-24T10:00:00.000Z" }],
        { createdAt: "2026-04-24T11:30:00.000Z", parentSession: "/p.jsonl" }).facts;
      const post = (facts: unknown[]) => hono.request("/api/activity/pi-usage", { method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer tok" },
        body: JSON.stringify({ sessionName: "p@r", nodeId, generation: "g1", piSessionId: "ps", facts }) });
      expect((await post([...own, ...inherited])).status).toBe(200);
      expect((await post([...own, ...inherited])).status).toBe(200); // a replay
      const r = readObservedCompactions(db, nodeId, "pi") as any;
      expect(r.occupants[0].count).toBe(1);
      expect(r.occupants[0].observations[0]).toMatchObject({ tokensBefore: 120000, tokensAfter: 23100 });
    });

    it("only a completed compaction counts: an aborted, errored or result-less entry is not an observation", async () => {
      const base = entries[1] as any;
      await routePost([{ ...base, id: "x1", aborted: true }, { ...base, id: "x2", errorMessage: "boom" }, { ...base, id: "x3", summary: "" },
        { ...base, id: "x4", summary: undefined }, { ...base, id: "ok", summary: "done" }]);
      const r = readObservedCompactions(db, nodeId, "pi") as any;
      expect(r.occupants[0].count).toBe(1);
    });

    it("a compaction from before this occupant booted is not recorded under it", async () => {
      db.prepare("DELETE FROM occupant_tenures WHERE node_id = ?").run(nodeId);
      db.prepare("INSERT INTO occupant_tenures (id, node_id, generation_ordinal, generation_uuid, kind, boot_at) VALUES ('t1', ?, 1, 'g1', 'launch', '2026-04-24 11:30:00')").run(nodeId);
      await routePost([{ ...(entries[1] as any), id: "old", timestamp: "2026-04-24T10:00:00.000Z" }, { ...(entries[1] as any), id: "new", timestamp: "2026-04-24T12:00:00.000Z" }]);
      const r = readObservedCompactions(db, nodeId, "pi") as any;
      expect(r.occupants.map((o: any) => [o.occupantGeneration, o.count])).toEqual([["g1", 1]]);
    });

    it("a compaction entry without tokensBefore reads unknown, not 0", () => {
      const { tokensBefore: _omit, ...bare } = entries[1] as any;
      post([bare]);
      expect((readObservedCompactions(db, nodeId, "pi") as any).occupants[0].observations[0].tokensBefore).toBeNull();
    });
  });
});
