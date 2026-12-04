import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { turnResultsSchema } from "../src/db/migrations/209_seat_turn_results.js";
import { piUsageEntriesSchema } from "../src/db/migrations/107_pi_usage_entries.js";
import { PiTurnResults } from "../src/adapters/pi-turn-results.js";
import { classifyStopReason, readTurnResults, recordTurnResult } from "../src/domain/recent-turn-results.js";

const at = "2026-12-03T08:00:00.000Z";
const setup = () => {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE nodes (id TEXT PRIMARY KEY); INSERT INTO nodes VALUES ('node'); ${piUsageEntriesSchema.sql} ${turnResultsSchema.sql}`);
  return { db, [Symbol.dispose]: () => db.close() };
};

describe("recent turn results", () => {
  it("distinguishes retry in progress from terminal failure", () => {
    using fixture = setup();
    const { db } = fixture;
    recordTurnResult(db, { nodeId: "node", generation: "first", sequence: 1, source: "pi-rpc", at, marker: "retry" });
    expect(readTurnResults(db, "node", "first").state).toBe("retrying");
    recordTurnResult(db, { nodeId: "node", generation: "first", sequence: 2, source: "pi-rpc", at, marker: "error" });
    expect(readTurnResults(db, "node", "first")).toMatchObject({ state: "failed", counts: { failed: 2 }, history: { sampled: 2, oldestAt: at } });
  });

  it("uses native stop for a text-only success, not tool use", () => {
    expect(classifyStopReason("stop")).toBe("succeeded");
    expect(classifyStopReason("toolUse")).toBeNull();
    expect(classifyStopReason("length")).toBe("stopped");
    const tracker = new PiTurnResults();
    tracker.observe({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "answer" }], stopReason: "stop" } });
    expect(tracker.observe({ type: "agent_end" })).toBe("stop");
  });

  it("does not settle a Pi retry until the harness exhausts it or completes", () => {
    const tracker = new PiTurnResults();
    const message = { role: "assistant", stopReason: "error" };
    tracker.observe({ type: "message_end", message });
    expect(tracker.observe({ type: "agent_end", willRetry: true })).toBe("retry");
    expect(tracker.observe({ type: "auto_retry_start", attempt: 1 })).toBeNull();
    tracker.observe({ type: "turn_start" });
    tracker.observe({ type: "turn_end", message });
    expect(tracker.observe({ type: "agent_end", willRetry: false })).toBe("error");
    expect(tracker.observe({ type: "auto_retry_end", success: false })).toBeNull();
    expect(tracker.exited(1)).toBe("process-error");
  });

  it("has no sample on a fresh seat or a replaced agent", () => {
    using fixture = setup();
    const { db } = fixture;
    expect(readTurnResults(db, "node", null).state).toBe("no-sample");
    recordTurnResult(db, { nodeId: "node", generation: "first", sequence: 1, source: "omp-rpc", at, marker: "error" });
    expect(readTurnResults(db, "node", "second")).toMatchObject({ state: "no-sample", history: { sampled: 0 } });
  });

  it("clears failure on success without erasing history", () => {
    using fixture = setup();
    const { db } = fixture;
    const report = { nodeId: "node", generation: "first", source: "omp-rpc", at } as const;
    recordTurnResult(db, { ...report, sequence: 1, marker: "error" });
    recordTurnResult(db, { ...report, sequence: 2, marker: "stop" });
    expect(readTurnResults(db, "node", "first")).toMatchObject({ state: "succeeded", counts: { failed: 1, succeeded: 1 }, episode: null });
  });
});
