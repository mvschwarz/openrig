import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { piUsageEntriesNodeKindIndexSchema } from "../src/db/migrations/215_pi_usage_entries_node_kind_index.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";
import { PiUsageEntriesStore, validPiUsageFact } from "../src/domain/pi-usage-entries-store.js";
import { extractPiUsageFacts } from "../src/domain/pi-usage-facts.js";
import { claudeContextTokens, readObservedCompactions, readCompactionCondition, recordPiCompactions, AFTER_BASIS_CLAUDE } from "../src/domain/compaction-observations.js";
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
    db.prepare("UPDATE sessions SET resume_type = 'claude_id', resume_token = 'own-session' WHERE node_id = ?").run(nodeId);
    tenures([["g1", "initial"]]);
  });
  afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const sample = (n: number | null, sampledAt: string, generation: string | null = "g1") => ({
    availability: "known" as const, reason: null, source: "claude_statusline_json" as const, usedPercentage: 10, remainingPercentage: 90,
    contextWindowSize: 200000, totalInputTokens: 1, totalOutputTokens: 1, currentUsage: n === null ? null : usage(n), transcriptPath: null,
    sessionId: "own-session", sessionName, sampledAt, fresh: true, occupantGeneration: generation ?? undefined,
  });
  const hook = (hookEvent: string, subtype: string | null, occurredAt: string, generation: string | null = "g1", sessionId: string | null = "own-session") =>
    store.recordHookEvent({ runtime: "claude-code", sessionName, hookEvent, subtype, occurredAt, generation: generation ?? undefined, sessionId: sessionId ?? undefined });
  // Another seat's recorded Claude sessions: the only evidence that a report came from a session that isn't this seat's.
  const otherSeat = (...ids: string[]) => {
    const other = new RigRepository(db).addNode(new RigRepository(db).createRig(`other-rig-${ids[0]}`).id, "dev.other", { runtime: "claude-code" });
    ids.forEach((id, i) => db.prepare("INSERT INTO sessions (node_id, session_name, status, resume_type, resume_token) VALUES (?, ?, 'running', 'claude_id', ?)").run(other.id, `other${i}@r`, id));
  };
  const read = () => readObservedCompactions(db, nodeId, "claude-code") as any;
  const afters = () => read().occupants.flatMap((o: any) => o.observations).map((o: any) => o.tokensAfter);
  const tenures = (rows: Array<[string, string]>) => {
    db.prepare("DELETE FROM occupant_tenures WHERE node_id = ?").run(nodeId);
    rows.forEach(([uuid, kind], i) => db.prepare("INSERT INTO occupant_tenures (id, node_id, generation_ordinal, generation_uuid, kind, boot_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(`t${i}`, nodeId, i + 1, uuid, kind, "2026-04-24 11:00:00"));
  };

  it("counts only the seat's own SessionStart(compact) report, once, and not other hooks", () => {
    hook("SessionStart", "startup", T0);
    hook("SessionStart", "resume", T0);
    hook("PreCompact", null, T0);
    expect(read()).toEqual({ status: "known", reader: "claude_session_start_compact",
      occupants: [{ occupantGeneration: "g1", current: true, count: 0, unresolvedCount: 0, foreignCount: 0, observations: [] }] });
    hook("SessionStart", "compact", T0);
    hook("SessionStart", "compact", T0); // the same report again
    expect(read().occupants).toMatchObject([{ occupantGeneration: "g1", current: true, count: 1 }]);
  });

  it("the count comes from the accepted events, not from the readings table", () => {
    hook("SessionStart", "compact", T0);
    hook("SessionStart", "compact", "2026-04-24T13:00:00.000Z");
    db.prepare("DELETE FROM compaction_readings").run();
    expect(read().occupants[0]).toMatchObject({ count: 2 });
    expect(read().occupants[0].observations.map((o: any) => o.tokensBefore)).toEqual([null, null]);
  });

  it("records tokens before from the last reading, unknown (NULL) when none; after only from a later reading, naming restore work", () => {
    ctx.persist(nodeId, sample(150000, "2026-04-24T11:59:00.000Z"));
    hook("SessionStart", "compact", T0);
    ctx.persist(nodeId, sample(null, "2026-04-24T12:00:05.000Z")); // right after a compaction: no reading yet
    let o = read().occupants[0].observations[0];
    expect(o).toMatchObject({ tokensBefore: 150000, tokensAfter: null, afterBasis: null });
    ctx.persist(nodeId, sample(30000, "2026-04-24T12:01:00.000Z"));
    o = read().occupants[0].observations[0];
    expect(o.tokensAfter).toBe(30000);
    expect(o.afterBasis).toBe(AFTER_BASIS_CLAUDE);
    expect(o.afterBasis).toContain("may_include_restore_work");
    ctx.persist(nodeId, sample(45000, "2026-04-24T12:05:00.000Z")); // a later reading never rewrites it
    expect(read().occupants[0].observations[0].tokensAfter).toBe(30000);
  });

  it("each reading belongs to its own compaction's interval: C1, C2, S1, S2 leaves C1 unknown and S2 relabels nothing", () => {
    hook("SessionStart", "compact", "2026-04-24T12:00:00.000Z"); // C1
    hook("SessionStart", "compact", "2026-04-24T12:00:10.000Z"); // C2
    ctx.persist(nodeId, sample(30000, "2026-04-24T12:01:00.000Z")); // S1
    ctx.persist(nodeId, sample(41000, "2026-04-24T12:02:00.000Z")); // S2
    expect(afters()).toEqual([null, 30000]);
  });

  it("a sample between two compactions settles the earlier one, the later sample the later one", () => {
    hook("SessionStart", "compact", "2026-04-24T12:00:00.000Z");
    ctx.persist(nodeId, sample(25000, "2026-04-24T12:01:00.000Z"));
    hook("SessionStart", "compact", "2026-04-24T12:20:00.000Z");
    ctx.persist(nodeId, sample(41000, "2026-04-24T12:21:00.000Z"));
    ctx.persist(nodeId, sample(43000, "2026-04-24T12:22:00.000Z"));
    expect(afters()).toEqual([25000, 41000]);
  });

  it("tokens before is bounded to its own interval: C1 then C2 with no sample between leaves C2's before unknown", () => {
    ctx.persist(nodeId, sample(150000, "2026-04-24T11:59:00.000Z"));
    hook("SessionStart", "compact", "2026-04-24T12:00:00.000Z"); // C1 takes the 150000 reading
    hook("SessionStart", "compact", "2026-04-24T12:05:00.000Z"); // C2: that reading is C1's, not C2's
    expect(read().occupants[0].observations.map((o: any) => o.tokensBefore)).toEqual([150000, null]);
    ctx.persist(nodeId, sample(40000, "2026-04-24T12:10:00.000Z"));
    hook("SessionStart", "compact", "2026-04-24T12:20:00.000Z"); // a sample since C2: it is C3's before
    expect(read().occupants[0].observations.map((o: any) => o.tokensBefore)).toEqual([150000, null, 40000]);
  });

  it("a sample taken before a report is never that report's after", () => {
    hook("SessionStart", "compact", "2026-04-24T12:00:00.000Z");
    ctx.persist(nodeId, sample(9000, "2026-04-23T00:00:00.000Z"));
    expect(afters()).toEqual([null]);
  });

  it("each field is unknown on its own: window and before come from the reading, after waits", () => {
    ctx.persist(nodeId, sample(150000, "2026-04-24T11:59:00.000Z"));
    hook("SessionStart", "compact", T0);
    expect(read().occupants[0].observations[0]).toMatchObject({ tokensBefore: 150000, windowTokens: 200000, tokensAfter: null, afterBasis: null });
    hook("SessionStart", "compact", "2026-04-24T12:30:00.000Z"); // the held reading is older than the previous report
    expect(read().occupants[0].observations[1].tokensAfter).toBeNull();
  });

  it("an unknown generation is not the same occupant: neither side takes a reading from a known occupant, and the event is kept", () => {
    ctx.persist(nodeId, sample(150000, "2026-04-24T11:59:00.000Z", "g1"));
    hook("SessionStart", "compact", T0, null); // a report with no generation
    let r = read();
    expect(r.occupants.map((o: any) => [o.occupantGeneration, o.count])).toEqual([["g1", 0], [null, 1]]);
    expect(r.occupants[1].observations[0]).toMatchObject({ tokensBefore: null, windowTokens: null, tokensAfter: null });
    ctx.persist(nodeId, sample(30000, "2026-04-24T12:01:00.000Z", "g1")); // a known sample must not settle it
    expect(read().occupants[1].observations[0].tokensAfter).toBeNull();
    // and the other direction: a sample with no generation, a known compaction
    ctx.persist(nodeId, sample(160000, "2026-04-24T12:30:00.000Z", null));
    hook("SessionStart", "compact", "2026-04-24T12:40:00.000Z", "g1");
    expect(read().occupants[0].observations[0].tokensBefore).toBeNull();
    ctx.persist(nodeId, sample(31000, "2026-04-24T12:41:00.000Z", null));
    expect(read().occupants[0].observations[0].tokensAfter).toBeNull();
  });

  it("counts the seat's own report; a helper's and an id-less one are listed apart (foreign, unresolved), never counted", () => {
    db.prepare("UPDATE sessions SET resume_type = 'claude_id', resume_token = 'own-session' WHERE node_id = ?").run(nodeId);
    otherSeat("helper-session");
    hook("SessionStart", "compact", T0, "g1", "helper-session");
    hook("SessionStart", "compact", "2026-04-24T12:10:00.000Z", "g1", "own-session");
    hook("SessionStart", "compact", "2026-04-24T12:20:00.000Z", "g1", null); // no id on the hook
    const r = read();
    expect(r.occupants[0]).toMatchObject({ count: 1, foreignCount: 1, unresolvedCount: 1 });
    expect(r.occupants[0].observations.map((o: any) => o.provenance)).toEqual(["foreign", "own", "unresolved"]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM compaction_readings WHERE node_id = ?").get(nodeId)).toEqual({ n: 2 }); // none for the foreign report
    const stamped = db.prepare("SELECT json_extract(payload,'$.activity.hookSessionId') AS sid, json_extract(payload,'$.activity.sessionOwnership') AS own FROM events WHERE node_id = ? AND json_extract(payload,'$.activity.rawSubtype') = 'compact' ORDER BY seq")
      .all(nodeId);
    expect(stamped).toEqual([{ sid: "helper-session", own: "foreign" }, { sid: "own-session", own: "own" }, { sid: null, own: "unknown" }]);
  });

  it("reports from different sessions at the same generation and time stay apart, in either arrival order; an identical replay counts once", () => {
    otherSeat("helper", "helper-2");
    for (const order of [["helper", "own-session"], ["own-session", "helper"]]) {
      db.prepare("DELETE FROM events WHERE node_id = ?").run(nodeId);
      db.prepare("DELETE FROM compaction_readings WHERE node_id = ?").run(nodeId);
      for (const sid of order) hook("SessionStart", "compact", T0, "g1", sid);
      expect(read().occupants[0]).toMatchObject({ count: 1, foreignCount: 1, unresolvedCount: 0 });
    }
    hook("SessionStart", "compact", T0, "g1", "own-session"); // an identical replay
    expect(read().occupants[0]).toMatchObject({ count: 1, foreignCount: 1 });
    hook("SessionStart", "compact", T0, "g1", "helper-2");
    expect(read().occupants[0]).toMatchObject({ count: 1, foreignCount: 2 });
  });

  it("an unresolved event is listed apart and not counted: the seat's own session unknown, or an event recorded before the stamp", () => {
    db.prepare("UPDATE sessions SET resume_type = NULL, resume_token = NULL WHERE node_id = ?").run(nodeId);
    hook("SessionStart", "compact", T0, "g1", "some-session");
    hook("SessionStart", "compact", "2026-04-24T12:10:00.000Z", "g1", "own-session");
    db.prepare("UPDATE events SET payload = json_remove(payload, '$.activity.sessionOwnership', '$.activity.hookSessionId') WHERE node_id = ? AND json_extract(payload,'$.activity.eventAt') = ?")
      .run(nodeId, "2026-04-24T12:10:00.000Z");
    const g = read().occupants[0];
    expect(g).toMatchObject({ count: 0, unresolvedCount: 2, foreignCount: 0 });
    expect(g.observations).toHaveLength(2);
  });

  it("a sub-agent's SessionStart(compact) (it names its agent id) is not the seat's: not counted or listed, no reading, and the enforcer's read skips it", () => {
    const since = Date.parse("2026-04-24T11:59:00.000Z");
    // Claude Code runs the seat's hooks inside a sub-agent too, with the seat's own session id and an agent id.
    store.recordHookEvent({ runtime: "claude-code", sessionName, hookEvent: "SessionStart", subtype: "compact", occurredAt: T0, generation: "g1",
      sessionId: "own-session", hookAgentId: "agent-1" });
    expect(read().occupants[0]).toMatchObject({ count: 0, unresolvedCount: 0, foreignCount: 0, observations: [] });
    expect(db.prepare("SELECT COUNT(*) AS n FROM compaction_readings WHERE node_id = ?").get(nodeId)).toEqual({ n: 0 });
    expect(store.findCompactSessionStart({ sessionName, sinceMs: since, generation: "g1" })).toBeNull();
    // The seat's own report names no agent (null from a relay that sends it, absent from one that doesn't): counted, as before.
    store.recordHookEvent({ runtime: "claude-code", sessionName, hookEvent: "SessionStart", subtype: "compact", occurredAt: "2026-04-24T12:10:00.000Z",
      generation: "g1", sessionId: "own-session", hookAgentId: null });
    hook("SessionStart", "compact", "2026-04-24T12:20:00.000Z");
    expect(read().occupants[0]).toMatchObject({ count: 2, unresolvedCount: 0, foreignCount: 0 });
    expect(store.findCompactSessionStart({ sessionName, sinceMs: since, generation: "g1" })).toMatchObject({ observedAt: Date.parse("2026-04-24T12:10:00.000Z") });
  });

  it("the enforcer's read skips a helper's report and accepts an unstamped one: one rule for both", () => {
    db.prepare("UPDATE sessions SET resume_type = 'claude_id', resume_token = 'own-session' WHERE node_id = ?").run(nodeId);
    otherSeat("helper-session");
    hook("SessionStart", "compact", T0, "g1", "helper-session");
    const since = Date.parse("2026-04-24T11:59:00.000Z");
    expect(store.findCompactSessionStart({ sessionName, sinceMs: since, generation: "g1" })).toBeNull();
    hook("SessionStart", "compact", "2026-04-24T12:20:00.000Z", "g1", null);
    expect(store.findCompactSessionStart({ sessionName, sinceMs: since, generation: "g1" })).toMatchObject({ observedAt: Date.parse("2026-04-24T12:20:00.000Z") });
  });

  it("a late predecessor report is judged against every session the seat has had; an id no session of the seat holds is unresolved, foreign only when it is another seat's", () => {
    // handover: G1/S1 becomes G2/S2, the sessions row really moves to S2 (a new row; S1's is kept)
    tenures([["g1", "initial"], ["g2", "handover"]]);
    otherSeat("helper");
    db.prepare("UPDATE sessions SET resume_token = 'S1' WHERE node_id = ?").run(nodeId);
    db.prepare("INSERT INTO sessions (node_id, session_name, status, resume_type, resume_token) VALUES (?, ?, 'running', 'claude_id', 'S2')").run(nodeId, "dev-impl@test-rig");
    hook("SessionStart", "compact", "2026-04-24T12:30:00.000Z", "g1", "S1"); // the predecessor's own session, reporting late
    hook("SessionStart", "compact", "2026-04-24T12:31:00.000Z", "g1", "nobody"); // a non-live generation, matches no row
    hook("SessionStart", "compact", "2026-04-24T12:32:00.000Z", "g2", "nobody"); // the live generation, matches no row: unresolved
    hook("SessionStart", "compact", "2026-04-24T12:32:30.000Z", "g2", "helper"); // another seat's session
    hook("SessionStart", "compact", "2026-04-24T12:33:00.000Z", "g2", "S2");
    const by = Object.fromEntries(read().occupants.map((o: any) => [o.occupantGeneration, o]));
    expect(by.g1).toMatchObject({ count: 1, unresolvedCount: 1, foreignCount: 0 });
    expect(by.g1.observations.map((o: any) => o.provenance)).toEqual(["own", "unresolved"]);
    expect(by.g2).toMatchObject({ count: 1, foreignCount: 1, unresolvedCount: 1 });
  });

  it("the seat's own session replaced in place (same generation): a late report from the old id reads unresolved, the count is unchanged, the enforcer still accepts it", () => {
    hook("SessionStart", "compact", "2026-04-24T12:10:00.000Z", "g1", "own-session");
    const sessionId = (db.prepare("SELECT id FROM sessions WHERE node_id = ?").get(nodeId) as { id: string }).id;
    expect(new SessionRegistry(db).updateResumeToken(sessionId, "claude_id", "S2", "hook")).toBe(true);
    hook("SessionStart", "compact", "2026-04-24T12:20:00.000Z", "g1", "own-session"); // the replaced id, late
    expect(read().occupants[0]).toMatchObject({ count: 1, unresolvedCount: 1, foreignCount: 0 });
    expect(store.findCompactSessionStart({ sessionName, sinceMs: Date.parse("2026-04-24T12:15:00.000Z"), generation: "g1" }))
      .toMatchObject({ observedAt: Date.parse("2026-04-24T12:20:00.000Z") });
  });

  it("a seat with no session token of its own: another seat's id is still foreign, an unmatched id unresolved", () => {
    db.prepare("UPDATE sessions SET resume_type = NULL, resume_token = NULL WHERE node_id = ?").run(nodeId);
    otherSeat("theirs");
    hook("SessionStart", "compact", T0, "g1", "theirs");
    hook("SessionStart", "compact", "2026-04-24T12:10:00.000Z", "g1", "nobody");
    expect(read().occupants[0]).toMatchObject({ count: 0, foreignCount: 1, unresolvedCount: 1 });
    expect(store.findCompactSessionStart({ sessionName, sinceMs: Date.parse("2026-04-24T11:59:00.000Z"), generation: "g1" }))
      .toMatchObject({ observedAt: Date.parse("2026-04-24T12:10:00.000Z") }); // the foreign one is skipped, the unresolved one accepted
  });

  it("a seat with no session token of its own: a report with no id at all is unresolved and accepted by the enforcer's read", () => {
    db.prepare("UPDATE sessions SET resume_type = NULL, resume_token = NULL WHERE node_id = ?").run(nodeId);
    otherSeat("theirs");
    hook("SessionStart", "compact", T0, "g1", null);
    expect(read().occupants[0]).toMatchObject({ count: 0, unresolvedCount: 1, foreignCount: 0 });
    expect(read().occupants[0].observations[0].provenance).toBe("unresolved");
    expect(store.findCompactSessionStart({ sessionName, sinceMs: Date.parse("2026-04-24T11:59:00.000Z"), generation: "g1" }))
      .toMatchObject({ observedAt: Date.parse(T0) });
  });

  it("reports from different sessions at the same moment each keep their own reading, in either arrival order; an identical replay still makes one reading", () => {
    for (const order of [["unmatched", "own-session"], ["own-session", "unmatched"]]) {
      db.prepare("DELETE FROM events WHERE node_id = ?").run(nodeId);
      db.prepare("DELETE FROM compaction_readings WHERE node_id = ?").run(nodeId);
      ctx.persist(nodeId, sample(90000, "2026-04-24T11:59:00.000Z")); // a before-reading, with a 200000 window
      for (const sid of order) hook("SessionStart", "compact", T0, "g1", sid);
      const g = read().occupants[0];
      expect(g).toMatchObject({ count: 1, unresolvedCount: 1, foreignCount: 0 });
      for (const o of g.observations) expect(o).toMatchObject({ tokensBefore: 90000, windowTokens: 200000 });
      expect(g.observations.map((o: any) => o.provenance).sort()).toEqual(["own", "unresolved"]);
    }
    hook("SessionStart", "compact", T0, "g1", "own-session"); // an identical replay
    hook("SessionStart", "compact", T0, "g1", "unmatched");
    expect(db.prepare("SELECT COUNT(*) AS n FROM compaction_readings WHERE node_id = ?").get(nodeId)).toEqual({ n: 2 });
    expect(read().occupants[0]).toMatchObject({ count: 1, unresolvedCount: 1 });
  });

  it("a later sample settles tokens after on every report made at the same moment, in either arrival order", () => {
    for (const order of [["unmatched", "own-session"], ["own-session", "unmatched"]]) {
      db.prepare("DELETE FROM events WHERE node_id = ?").run(nodeId);
      db.prepare("DELETE FROM compaction_readings WHERE node_id = ?").run(nodeId);
      ctx.persist(nodeId, sample(90000, "2026-04-24T11:59:00.000Z"));
      for (const sid of order) hook("SessionStart", "compact", T0, "g1", sid);
      ctx.persist(nodeId, sample(40000, "2026-04-24T12:01:00.000Z"));
      const g = read().occupants[0];
      expect(g.observations).toHaveLength(2);
      for (const o of g.observations) {
        expect(o.tokensAfter).toBe(40000);
        expect(o.afterBasis).toContain("may_include_restore_work");
      }
    }
  });

  it("a same-moment report that arrives after its sibling was settled shares that after; with no settled sibling it waits for the next sample", () => {
    for (const order of [["own-session", "unmatched"], ["unmatched", "own-session"]]) {
      db.prepare("DELETE FROM events WHERE node_id = ?").run(nodeId);
      db.prepare("DELETE FROM compaction_readings WHERE node_id = ?").run(nodeId);
      ctx.persist(nodeId, sample(90000, "2026-04-24T11:59:00.000Z"));
      hook("SessionStart", "compact", T0, "g1", order[0]);
      ctx.persist(nodeId, sample(40000, "2026-04-24T12:01:00.000Z")); // settles the first report
      hook("SessionStart", "compact", T0, "g1", order[1]);            // the late same-moment report
      ctx.persist(nodeId, sample(50000, "2026-04-24T12:02:00.000Z"));
      expect(db.prepare("SELECT tokens_after, after_at FROM compaction_readings ORDER BY event_seq").all())
        .toEqual([{ tokens_after: 40000, after_at: "2026-04-24T12:01:00.000Z" }, { tokens_after: 40000, after_at: "2026-04-24T12:01:00.000Z" }]);
    }
    // No settled sibling: the second report is pending and takes the next sample.
    db.prepare("DELETE FROM events WHERE node_id = ?").run(nodeId);
    db.prepare("DELETE FROM compaction_readings WHERE node_id = ?").run(nodeId);
    hook("SessionStart", "compact", T0, "g1", "own-session");
    hook("SessionStart", "compact", T0, "g1", "unmatched");
    expect(afters()).toEqual([null, null]);
    ctx.persist(nodeId, sample(30000, "2026-04-24T12:01:00.000Z"));
    expect(afters()).toEqual([30000, 30000]);
  });

  it("a settled row of another generation at the same moment is not copied by a late report in the first generation", () => {
    tenures([["g1", "initial"], ["g2", "handover"]]);
    hook("SessionStart", "compact", T0, "g2", "own-session");
    ctx.persist(nodeId, sample(40000, "2026-04-24T12:01:00.000Z", "g2")); // settles the g2 row
    hook("SessionStart", "compact", T0, "g1", "unmatched");                // a late g1 report at the same moment
    const rows = () => db.prepare("SELECT generation, tokens_after, after_at, after_basis FROM compaction_readings ORDER BY event_seq").all() as any[];
    expect(rows()[0]).toMatchObject({ generation: "g2", tokens_after: 40000, after_at: "2026-04-24T12:01:00.000Z", after_basis: AFTER_BASIS_CLAUDE });
    expect(rows()[1]).toEqual({ generation: "g1", tokens_after: null, after_at: null, after_basis: null });
    ctx.persist(nodeId, sample(50000, "2026-04-24T12:02:00.000Z", "g1")); // the g1 occupant's own sample settles it with its own value
    expect(rows()[1]).toMatchObject({ generation: "g1", tokens_after: 50000, after_at: "2026-04-24T12:02:00.000Z" });
    expect(rows()[0]).toMatchObject({ tokens_after: 40000, after_at: "2026-04-24T12:01:00.000Z" });
  });

  it("the pairing lookups use the (node, source, time) index, not a scan of the readings", () => {
    // These are the statements as written in compaction-observations.ts. The second half of the test checks the source still
    // contains each one verbatim (whitespace aside), so the plans below cannot drift from what runs.
    const stmts = {
      guard: `SELECT 1 FROM compaction_readings r JOIN events e ON e.seq = r.event_seq
      WHERE r.node_id = ? AND r.source = 'claude_session_start_compact' AND r.generation IS ? AND r.observed_at = ?
        AND COALESCE(json_extract(e.payload, '$.activity.hookSessionId'), '') = ?`,
      previous: `SELECT observed_at FROM compaction_readings WHERE node_id = ? AND source = 'claude_session_start_compact'
      AND julianday(observed_at) < julianday(?) ORDER BY julianday(observed_at) DESC LIMIT 1`,
      settled: `SELECT tokens_after, after_at, after_basis FROM compaction_readings WHERE node_id = ? AND source = 'claude_session_start_compact'
      AND generation IS ? AND observed_at = ? AND tokens_after IS NOT NULL LIMIT 1`,
      newest: `SELECT id, generation, observed_at, tokens_after FROM compaction_readings
      WHERE node_id = ? AND source = 'claude_session_start_compact' AND julianday(observed_at) <= julianday(?)
        AND julianday(?) - julianday(observed_at) <= 0.25
      ORDER BY julianday(observed_at) DESC, id DESC LIMIT 1`,
      settle: `UPDATE compaction_readings SET tokens_after = ?, after_at = ?, after_basis = ?
      WHERE node_id = ? AND source = 'claude_session_start_compact' AND generation IS ? AND observed_at = ? AND tokens_after IS NULL`,
    };
    const args: Record<string, unknown[]> = {
      guard: [nodeId, "g1", T0, ""], settled: [nodeId, "g1", T0], previous: [nodeId, T0], newest: [nodeId, T0, T0], settle: [1, T0, "basis", nodeId, "g1", T0],
    };
    const squash = (t: string) => t.replace(/\s+/g, " ");
    const source = squash(fs.readFileSync(path.join(__dirname, "../src/domain/compaction-observations.ts"), "utf8"));
    for (const [name, sql] of Object.entries(stmts)) {
      expect(source, `${name} statement drifted from the source`).toContain(squash(sql));
      const p = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args[name]!) as Array<{ detail: string }>).map((r) => r.detail).join(" | ");
      expect(p, name).toContain("idx_compaction_readings_node_observed");
      expect(p, name).not.toMatch(/SCAN (compaction_readings|r)\b/);
    }
  });

  it("a settle touches only the newest moment's unsettled rows: an earlier moment and an already-settled row are left as they were", () => {
    ctx.persist(nodeId, sample(90000, "2026-04-24T11:59:00.000Z"));
    hook("SessionStart", "compact", T0, "g1", "own-session");               // C1 at T0
    ctx.persist(nodeId, sample(50000, "2026-04-24T12:01:00.000Z"));         // settles C1 at 50000
    hook("SessionStart", "compact", "2026-04-24T12:30:00.000Z", "g1", "own-session"); // C2, the newest moment
    hook("SessionStart", "compact", "2026-04-24T12:30:00.000Z", "g1", "unmatched");   // a second report at C2
    // The first C2 row is already settled (the settle looks at the newest row, which stays the unsettled second one).
    db.prepare("UPDATE compaction_readings SET tokens_after = 11111 WHERE event_seq = (SELECT MIN(event_seq) FROM compaction_readings WHERE observed_at = '2026-04-24T12:30:00.000Z')").run();
    ctx.persist(nodeId, sample(30000, "2026-04-24T12:31:00.000Z"));
    const rows = db.prepare("SELECT observed_at, tokens_after FROM compaction_readings ORDER BY event_seq").all();
    expect(rows).toEqual([
      { observed_at: T0, tokens_after: 50000 },                                   // earlier moment: still its own after
      { observed_at: "2026-04-24T12:30:00.000Z", tokens_after: 11111 },           // already settled: not overwritten
      { observed_at: "2026-04-24T12:30:00.000Z", tokens_after: 30000 },           // unsettled row at the newest moment: settled
    ]);
  });

  it("a sample after a later report leaves an earlier unsettled moment unknown", () => {
    hook("SessionStart", "compact", T0, "g1", "own-session");                 // C1, never sampled
    hook("SessionStart", "compact", "2026-04-24T12:30:00.000Z", "g1", "own-session"); // C2
    ctx.persist(nodeId, sample(30000, "2026-04-24T12:31:00.000Z"));
    expect(db.prepare("SELECT observed_at, tokens_after FROM compaction_readings ORDER BY event_seq").all()).toEqual([
      { observed_at: T0, tokens_after: null },
      { observed_at: "2026-04-24T12:30:00.000Z", tokens_after: 30000 },
    ]);
  });

  it("a report with no occurredAt is stamped with the daemon's receive time; a same-time repost is a replay", () => {
    const nowMs = Date.parse("2026-04-24T12:00:30.000Z");
    const clocked = new AgentActivityStore({ db, eventBus: new EventBus(db), now: () => new Date(nowMs) });
    const post = () => clocked.recordHookEvent({ runtime: "claude-code", sessionName, hookEvent: "SessionStart", subtype: "compact", generation: "g1", sessionId: "own-session" });
    post();
    expect(db.prepare("SELECT observed_at FROM compaction_readings").all()).toEqual([{ observed_at: "2026-04-24T12:00:30.000Z" }]);
    post(); // same receive time: a replay
    expect(read().occupants[0].count).toBe(1);
  });

  it("the current occupant is marked and first; a no-launch adoption keeps its count, a real launch separates it, a late predecessor report stays behind", () => {
    tenures([["g1", "initial"], ["g2", "adopt"]]);
    ctx.persist(nodeId, sample(90000, "2026-04-24T11:59:00.000Z", "g2")); // the adopter's samples carry g2
    hook("SessionStart", "compact", T0, "g1"); // the hook still carries the launch-time generation after the adoption
    ctx.persist(nodeId, sample(40000, "2026-04-24T12:01:00.000Z", "g2"));
    hook("SessionStart", "compact", "2026-04-24T13:00:00.000Z", "g2");
    expect(read().occupants.map((o: any) => [o.occupantGeneration, o.current, o.count])).toEqual([["g2", true, 2]]);
    // The count follows the chain, but a reading pairs only inside one generation: the g1 report has g2 samples around it, so
    // its before and after stay unknown. (The g2 report, with a g2 sample before it, does pair.)
    expect(db.prepare("SELECT generation, tokens_before, tokens_after FROM compaction_readings ORDER BY event_seq").all()).toEqual([
      { generation: "g1", tokens_before: null, tokens_after: null },
      { generation: "g2", tokens_before: 40000, tokens_after: null },
    ]);
    tenures([["g1", "initial"], ["g2", "adopt"], ["g3", "handover"]]);
    expect(read().occupants.map((o: any) => [o.occupantGeneration, o.current, o.count])).toEqual([["g3", true, 0], ["g1", false, 1], ["g2", false, 1]]);
    hook("SessionStart", "compact", "2026-04-24T14:00:00.000Z", "g1"); // a late report from the predecessor
    expect(read().occupants.map((o: any) => [o.occupantGeneration, o.current, o.count])).toEqual([["g3", true, 0], ["g1", false, 2], ["g2", false, 1]]);
  });

  it("tokens before is unknown when the daemon only holds a reading from after the report", () => {
    ctx.persist(nodeId, sample(30000, "2026-04-24T12:00:10.000Z"));
    hook("SessionStart", "compact", T0);
    expect(read().occupants[0].observations[0].tokensBefore).toBeNull();
  });

  it("a sample more than six hours later is not the first reading after it", () => {
    hook("SessionStart", "compact", T0);
    ctx.persist(nodeId, sample(30000, "2026-04-24T19:00:00.000Z"));
    expect(afters()).toEqual([null]);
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
    const post = (list: unknown[], sid = "ps", generation: string | null = "g1") => {
      const facts = extractPiUsageFacts(list, null).facts.map((f) => validPiUsageFact(f)!).map((f) => ({ ...f, origin: "own" as const }));
      new PiUsageEntriesStore(db).record({ seatSession: "p@r", nodeId, generation, piSessionId: sid, facts }, T0);
      recordPiCompactions(db, { nodeId, piSessionId: sid,
        compactions: facts.filter((f) => f.kind === "compaction").map((f) => ({ entryId: f.entryId, entryTimestamp: f.entryTimestamp, tokensBefore: f.tokensBefore ?? null, completed: f.completed ?? null })) }, T0);
    };
    const pi = () => readObservedCompactions(db, nodeId, "pi") as any;

    it("the Pi guard and entries lookups use the (node, kind) index, not a scan of the usage table, and the source still contains them verbatim", () => {
      migrate(db, [piUsageEntriesNodeKindIndexSchema]);
      const stmts: Record<string, string> = {
        guard: "SELECT 1 FROM pi_usage_entries WHERE node_id = ? LIMIT 1",
        entries: `SELECT e.entry_timestamp AS at, e.occupant_generation AS gen, t.boot_at AS boot,
          r.tokens_before, r.window_tokens, r.tokens_after, r.after_at, r.after_basis, r.completed
        FROM pi_usage_entries e
        LEFT JOIN compaction_readings r ON r.pi_session_id = e.pi_session_id AND r.pi_entry_id = e.entry_id
        LEFT JOIN occupant_tenures t ON t.node_id = e.node_id AND t.generation_uuid = e.occupant_generation
        WHERE e.node_id = ? AND e.kind = 'compaction' AND e.origin = 'own' AND (r.completed IS NULL OR r.completed = 1)
        ORDER BY e.entry_timestamp ASC, e.id ASC`,
      };
      const squash = (t: string) => t.replace(/\s+/g, " ");
      const source = squash(fs.readFileSync(path.join(__dirname, "../src/domain/compaction-observations.ts"), "utf8"));
      for (const [name, sql] of Object.entries(stmts)) {
        expect(source, `${name} statement drifted from the source`).toContain(squash(sql));
        const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(nodeId) as Array<{ detail: string }>).map((r) => r.detail).join(" | ");
        expect(plan, name).toContain("idx_pi_usage_entries_node_kind");
        expect(plan, name).not.toMatch(/SCAN (e|pi_usage_entries)\b/);
      }
    });

    // Pi's entry times are the runner's own strings: they may carry an offset, and a stored one may not be a time at all.
    const comp = (id: string, ts: string) => ({ type: "compaction", id, parentId: "a1", timestamp: ts, summary: "s", tokensBefore: 120000, usage: { input: 5, output: 5 } });
    const turn = (id: string, ts: string, input: number) => ({ type: "message", id, timestamp: ts, message: { role: "assistant", usage: { input, output: 1, cacheRead: 0, cacheWrite: 0 } } });
    const afters = () => pi().occupants.flatMap((o: any) => o.observations).map((o: any) => o.tokensAfter);

    it("an entry whose time can't be read is never the seat's own compaction, whether posted or already stored", () => {
      post([entries[0]!, comp("bad", "!")]);
      expect(pi().occupants[0]).toMatchObject({ count: 0, unresolvedCount: 0 });
      post([comp("c9", "2026-04-24T12:00:00.000Z")]);
      expect(pi().occupants[0].count).toBe(1);
      db.prepare("UPDATE pi_usage_entries SET entry_timestamp = 'not a time' WHERE entry_id = 'c9'").run();   // stored before the reader knew
      expect(pi().occupants[0]).toMatchObject({ count: 0, unresolvedCount: 0 });
      // The count a watch reads is the same: a threshold of 1 has nothing to act on.
      tenures([["g1", "initial"]]);
      expect(readCompactionCondition(db, nodeId, "pi")).toMatchObject({ status: "known", count: 0 });
    });

    it("the first turn after a compaction is chosen by instant: an earlier turn written with an offset is not its floor", () => {
      // 12:30+01:00 is 11:30Z, before the compaction at 12:10Z, though it sorts after it as text.
      post([entries[0]!, comp("c1", "2026-12-08T12:10:00Z"), turn("early", "2026-12-08T12:30:00+01:00", 500), turn("late", "2026-12-08T12:40:00Z", 700)]);
      expect(afters()).toEqual([700]);
    });

    it("a turn at the very instant of the compaction (another offset) is not after it", () => {
      post([entries[0]!, comp("c1", "2026-12-08T13:10:00+01:00"), turn("same", "2026-12-08T12:10:00Z", 300)]);
      expect(afters()).toEqual([null]);
      post([turn("next", "2026-12-08T12:20:00Z", 900)]);
      expect(afters()).toEqual([900]);
    });

    it("each compaction's floor is its own first turn by instant, with the next compaction as the end of its interval", () => {
      post([entries[0]!, comp("c1", "2026-12-08T12:10:00Z"), comp("c2", "2026-12-08T13:30:00+01:00"), turn("e", "2026-12-08T12:20:00Z", 1000), turn("f", "2026-12-08T12:40:00Z", 2000)]);
      expect(afters()).toEqual([1000, 2000]);
    });

    it("a turn with an unreadable time is no one's floor, and an unset floor is not pinned by it", () => {
      post([entries[0]!, comp("c1", "2026-12-08T12:10:00Z"), turn("junk", "!", 111), turn("ok", "2026-12-08T12:20:00Z", 222)]);
      expect(afters()).toEqual([222]);
    });

    // One instant (2026-12-08 12:10:00Z) written four ways; a turn `delta` minutes from it is after it only when delta > 0.
    const forms: Array<[string, (ms: number) => string]> = [
      ["Z", (ms) => new Date(ms).toISOString().replace(".000Z", "Z")],
      ["Z with ms", (ms) => new Date(ms).toISOString()],
      ["+01:00", (ms) => new Date(ms + 3600000).toISOString().replace(".000Z", "+01:00")],
      ["-05:00", (ms) => new Date(ms - 5 * 3600000).toISOString().replace(".000Z", "-05:00")],
    ];
    const I = Date.parse("2026-12-08T12:10:00Z");
    const CASES = forms.flatMap(([cf, cw]) => forms.flatMap(([tf, tw]) => ([[-30, false], [0, false], [10, true]] as const).map(([delta, after]) => ({ cf, tf, delta, after, cw, tw }))));
    it.each(CASES)("compaction as $cf, turn as $tf, $delta min from it: after = $after", ({ delta, after, cw, tw }) => {
      post([entries[0]!, comp("c1", cw(I)), turn("t", tw(I + delta * 60000), 4242)]);
      expect(afters()).toEqual([after ? 4242 : null]);
    });

    it("a first own entry with an unreadable time does not mask the real compactions: the latest is the real one", () => {
      post([entries[0]!, comp("bad", "!"), comp("c1", "2026-04-24T12:00:00.000Z"), turn("t", "2026-04-24T12:05:00.000Z", 777)]);
      tenures([["g1", "initial"]]);
      expect(readCompactionCondition(db, nodeId, "pi")).toMatchObject({ status: "known", count: 1, floor: { status: "known", tokens: 777 } });
    });

    it("a floor already stored from before the compaction is not read as its floor", () => {
      post([entries[0]!, comp("c1", "2026-12-08T12:10:00Z")]);
      db.prepare("UPDATE compaction_readings SET tokens_after = 5, after_at = '2026-12-08T11:00:00Z', after_basis = 'x' WHERE pi_entry_id = 'c1'").run();
      tenures([["g1", "initial"]]);
      expect(readCompactionCondition(db, nodeId, "pi")).toMatchObject({ status: "known", count: 1, floor: { status: "unknown", reason: "after_not_settled" } });
    });

    it("two compactions then one turn: the turn is only the later compaction's after, the earlier stays unknown", () => {
      const c2 = { ...(entries[1] as any), id: "c2", timestamp: "2026-04-24T12:30:00.000Z" };
      const a3 = { ...(entries[2] as any), id: "a3", timestamp: "2026-04-24T12:31:00.000Z" };
      post([entries[1]!, c2, a3]);
      expect(pi().occupants[0].observations.map((o: any) => o.tokensAfter)).toEqual([null, 23100]);
    });

    it("an unknown generation never pairs with a known one: a compaction with none keeps its after unknown when a g1 turn follows", () => {
      post(entries.slice(0, 2), "ps", null);
      post([entries[2]!], "ps", "g1");
      expect(pi().occupants.flatMap((o: any) => o.observations).map((o: any) => o.tokensAfter)).toEqual([null]);
    });

    it("tokensBefore must be a safe non-negative integer: anything else reads unknown and the entry is still counted", () => {
      const bad = [-5, 1.5, 9007199254740993, "12", null];
      bad.forEach((tokensBefore, i) => post([{ ...(entries[1] as any), id: `b${i}`, timestamp: `2026-04-24T12:0${i}:00.000Z`, tokensBefore }]));
      post([{ ...(entries[1] as any), id: "good", timestamp: "2026-04-24T12:10:00.000Z", tokensBefore: 0 }]);
      const obs = pi().occupants[0].observations;
      expect(obs.map((o: any) => o.tokensBefore)).toEqual([null, null, null, null, null, 0]);
      expect(pi().occupants[0].count).toBe(6);
    });

    it("a session id with _ or % never settles another session's compaction", () => {
      post([{ ...(entries[1] as any), id: "other", timestamp: "2026-04-24T12:00:00.000Z" }], "aXb");
      post([{ ...(entries[1] as any), id: "mine", timestamp: "2026-04-24T11:00:00.000Z" }, { ...(entries[2] as any), id: "turn", timestamp: "2026-04-24T12:05:00.000Z" }], "a_b");
      const bySession = Object.fromEntries((db.prepare("SELECT pi_session_id AS s, tokens_after AS a FROM compaction_readings").all() as any[]).map((r) => [r.s, r.a]));
      expect(bySession).toEqual({ aXb: null, a_b: 23100 });
    });

    it("the entries come from the stored usage rows; without the reading's completion flag one is unresolved, not counted", () => {
      post(entries);
      db.prepare("DELETE FROM compaction_readings").run();
      expect(pi().occupants[0]).toMatchObject({ count: 0, unresolvedCount: 1 });
      expect(pi().occupants[0].observations[0]).toMatchObject({ tokensBefore: null, tokensAfter: null });
    });

    it("records the compaction entry's tokensBefore and, once a later assistant turn is stored, its prompt size", () => {
      post(entries.slice(0, 2));
      let r = pi();
      expect(r.occupants[0].observations[0]).toMatchObject({ tokensBefore: 120000, tokensAfter: null });
      post(entries); // a later post carries the next turn; the same compaction is not counted twice
      r = pi();
      expect(r.occupants[0].count).toBe(1);
      expect(r.occupants[0].observations[0]).toMatchObject({ tokensBefore: 120000, tokensAfter: 23100 });
      expect(r.occupants[0].observations[0].afterBasis).toContain("may_include_restore_work");
    });

    it("a later post carrying only the next assistant turn settles tokens_after of the earlier compaction", () => {
      post(entries.slice(0, 2));
      post([entries[2]!]);
      const r = pi();
      expect(r.occupants[0].count).toBe(1);
      expect(r.occupants[0].observations[0].tokensAfter).toBe(23100);
    });

    it("reads unknown, not none, until the seat has reported any Pi usage fact; known counts say they are a lower bound", () => {
      expect(readObservedCompactions(db, nodeId, "pi")).toEqual({ status: "unknown", reader: null, reason: "pi_usage_facts_not_reported" });
      post([entries[0]!]);
      expect(readObservedCompactions(db, nodeId, "pi")).toMatchObject({ status: "known", lowerBound: expect.stringContaining("without usage") });
    });

    const OWN = { createdAt: "2026-04-24T09:00:00.000Z", parentSession: null };
    const routePost = async (list: unknown[], boundary: { createdAt: string; parentSession: string | null } = OWN, generation = "g1", withoutCompletedFlag = false) => {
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
        body: JSON.stringify({ sessionName: "p@r", nodeId, generation, piSessionId: "ps", facts: extractPiUsageFacts(list, boundary).facts.map((f: any) => { if (!withoutCompletedFlag) return f; const { completed: _c, ...rest } = f; return rest; }) }) });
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

    it("a legacy entry with no completion flag is listed as unresolved, not counted", async () => {
      await routePost([entries[1]!], OWN, "g1", true);
      expect(pi().occupants[0]).toMatchObject({ count: 0, unresolvedCount: 1 });
      expect(pi().occupants[0].observations[0].provenance).toBe("unresolved");
    });

    it("a completed entry counts once, and a replay does not count it again", async () => {
      await routePost([entries[1]!]);
      await routePost([entries[1]!]);
      expect(pi().occupants[0]).toMatchObject({ count: 1, unresolvedCount: 0 });
    });

    it("an entry first posted without a flag settles when a replay carries one: true counts, false drops it; a recorded value is never overwritten", async () => {
      const base = entries[1] as any;
      await routePost([{ ...base, id: "t" }, { ...base, id: "f", timestamp: "2026-04-24T12:10:00.000Z" }], OWN, "g1", true);
      expect(pi().occupants[0]).toMatchObject({ count: 0, unresolvedCount: 2 });
      await routePost([{ ...base, id: "t" }, { ...base, id: "f", timestamp: "2026-04-24T12:10:00.000Z", aborted: true }]);
      expect(pi().occupants[0]).toMatchObject({ count: 1, unresolvedCount: 0 });
      await routePost([{ ...base, id: "t", aborted: true }]); // a conflicting later word does not rewrite a settled entry
      expect(pi().occupants[0]).toMatchObject({ count: 1 });
    });

    it("only a completed compaction counts: an aborted, errored or result-less entry is not an observation", async () => {
      const base = entries[1] as any;
      await routePost([{ ...base, id: "x1", aborted: true }, { ...base, id: "x2", errorMessage: "boom" }, { ...base, id: "x3", summary: "" },
        { ...base, id: "x4", summary: undefined }, { ...base, id: "ok", summary: "done" }]);
      const r = readObservedCompactions(db, nodeId, "pi") as any;
      expect(r.occupants[0].count).toBe(1);
    });

    it("a compaction from before this occupant booted is left out of its count; the entry itself is kept", async () => {
      db.prepare("UPDATE occupant_tenures SET boot_at = '2026-04-24 11:30:00' WHERE node_id = ?").run(nodeId);
      await routePost([{ ...(entries[1] as any), id: "old", timestamp: "2026-04-24T10:00:00.000Z" }, { ...(entries[1] as any), id: "new", timestamp: "2026-04-24T12:00:00.000Z" }]);
      expect(pi().occupants.map((o: any) => [o.occupantGeneration, o.current, o.count])).toEqual([["g1", true, 1]]);
      expect((db.prepare("SELECT COUNT(*) AS n FROM pi_usage_entries WHERE kind = 'compaction'").get() as any).n).toBe(2);
    });

    it("a compaction entry without tokensBefore reads unknown, not 0", () => {
      const { tokensBefore: _omit, ...bare } = entries[1] as any;
      post([bare]);
      expect(pi().occupants[0].observations[0].tokensBefore).toBeNull();
    });
  });
});
