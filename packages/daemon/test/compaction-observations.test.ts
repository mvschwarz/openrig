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

    it("a compaction entry without tokensBefore reads unknown, not 0", () => {
      const { tokensBefore: _omit, ...bare } = entries[1] as any;
      post([bare]);
      expect((readObservedCompactions(db, nodeId, "pi") as any).occupants[0].observations[0].tokensBefore).toBeNull();
    });
  });
});
