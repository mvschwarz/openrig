import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { turnResultsSchema } from "../src/db/migrations/217_seat_turn_results.js";
import { seatTurnFailureNoticesPendingSchema } from "../src/db/migrations/218_seat_turn_failure_notices_pending.js";
import { turnResultReporterSchema } from "../src/db/migrations/219_turn_result_reporter.js";
import { turnResultEntryIdSchema } from "../src/db/migrations/221_turn_result_entry_id.js";
import { piUsageEntriesSchema } from "../src/db/migrations/107_pi_usage_entries.js";
import { PiTurnResults } from "../src/adapters/pi-turn-results.js";
import { classifyStopReason, projectTurnResults, readTurnResults, recordTurnResult } from "../src/domain/recent-turn-results.js";

const at = "2026-12-03T08:00:00.000Z";
const setup = () => {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE nodes (id TEXT PRIMARY KEY); INSERT INTO nodes VALUES ('node');
${piUsageEntriesSchema.sql} ${turnResultsSchema.sql} ${seatTurnFailureNoticesPendingSchema.sql} ${turnResultReporterSchema.sql} ${turnResultEntryIdSchema.sql}`);
  return { db, [Symbol.dispose]: () => db.close() };
};

/** A seat and its own Pi usage entry, as the usage route stores one. */
function usageEntry(db: Database.Database, entryId: string, entryTimestamp: string, stopReason: string) {
  db.prepare("INSERT INTO sessions VALUES ('1', 'node', 'seat')").run();
  db.prepare(`INSERT INTO pi_usage_entries (pi_session_id, entry_id, entry_timestamp, kind,
    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, stop_reason, origin, seat_session, node_id,
    occupant_generation, recorded_at) VALUES ('native', ?, ?, 'assistant', 0, 0, 0, 0, ?, 'own', 'seat', 'node', 'first', ?)`)
    .run(entryId, entryTimestamp, stopReason, entryTimestamp);
}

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
    expect(tracker.observe({ type: "agent_end" })).toEqual({ marker: "stop", endingTimestamp: null });
  });

  it("carries the ending assistant message's own timestamp for the saved-entry lookup", () => {
    const tracker = new PiTurnResults();
    tracker.observe({ type: "turn_start" });
    tracker.observe({ type: "message_end", message: { role: "assistant", stopReason: "error", timestamp: "2026-12-03T08:00:00.000Z" } });
    // A later tool result's message is a different entry, never the turn's identity.
    tracker.observe({ type: "message_end", message: { role: "toolResult", toolCallId: "t" } });
    expect(tracker.observe({ type: "agent_end", messages: [{ role: "assistant", stopReason: "error", timestamp: "2026-12-03T08:00:00.000Z" }] }))
      .toEqual({ marker: "error", endingTimestamp: "2026-12-03T08:00:00.000Z" });
  });

  it("does not settle a Pi retry until the harness exhausts it or completes", () => {
    const tracker = new PiTurnResults();
    const message = { role: "assistant", stopReason: "error" };
    tracker.observe({ type: "message_end", message });
    expect(tracker.observe({ type: "agent_end", willRetry: true })).toEqual({ marker: "retry", endingTimestamp: null });
    expect(tracker.observe({ type: "auto_retry_start", attempt: 1 })).toBeNull();
    tracker.observe({ type: "turn_start" });
    tracker.observe({ type: "turn_end", message });
    expect(tracker.observe({ type: "agent_end", willRetry: false })).toEqual({ marker: "error", endingTimestamp: null });
    expect(tracker.observe({ type: "auto_retry_end", success: false })).toBeNull();
    expect(tracker.exited(1)).toEqual({ marker: "process-error", endingTimestamp: null });
  });

  it("has no sample on a fresh seat or a replaced agent", () => {
    using fixture = setup();
    const { db } = fixture;
    expect(readTurnResults(db, "node", null).state).toBe("no-sample");
    recordTurnResult(db, { nodeId: "node", generation: "first", sequence: 1, source: "omp-rpc", at, marker: "error" });
    expect(readTurnResults(db, "node", "second")).toMatchObject({ state: "no-sample", history: { sampled: 0 } });
  });

  it("reuses zero-token Pi stopReason facts but excludes pre-boot and inherited entries", () => {
    using fixture = setup();
    const { db } = fixture;
    db.exec("CREATE TABLE sessions (id TEXT, node_id TEXT, session_name TEXT); INSERT INTO sessions VALUES ('1', 'node', 'seat')");
    const insert = db.prepare(`INSERT INTO pi_usage_entries (pi_session_id, entry_id, entry_timestamp, kind,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, stop_reason, origin, seat_session, node_id, occupant_generation, recorded_at)
      VALUES ('native', ?, ?, 'assistant', 0, 0, 0, 0, 'error', ?, 'seat', 'node', 'first', ?)`);
    insert.run("old", "2026-12-03T07:59:59.000Z", "own", at);
    insert.run("copied", at, "inherited", at);
    insert.run("failure", at, "own", at);
    expect(readTurnResults(db, "node", "first", "2026-12-03 08:00:00").state).toBe("no-sample");
    expect(readTurnResults(db, "node", "first", "2026-12-03 07:59:59")).toMatchObject({
      state: "failed", source: "pi-usage", observedAt: at, history: { sampled: 1 },
    });
  });

  it("clears failure on success without erasing history", () => {
    using fixture = setup();
    const { db } = fixture;
    const report = { nodeId: "node", generation: "first", source: "omp-rpc", at } as const;
    recordTurnResult(db, { ...report, sequence: 1, marker: "error" });
    recordTurnResult(db, { ...report, sequence: 2, marker: "stop" });
    expect(readTurnResults(db, "node", "first")).toMatchObject({ state: "succeeded", counts: { failed: 1, succeeded: 1 }, episode: null });
  });

  it.each([
    ["error", "stop", "succeeded"],
    ["stop", "error", "failed"],
    ["retry", "error", "retrying"],
  ] as const)("merges a live %s and newer usage %s as %s", (marker, usage, state) => {
    using fixture = setup();
    const { db } = fixture;
    db.exec("CREATE TABLE sessions (id TEXT, node_id TEXT, session_name TEXT); INSERT INTO sessions VALUES ('1', 'node', 'seat')");
    recordTurnResult(db, { nodeId: "node", generation: "first", sequence: 1, source: "pi-rpc", at, marker });
    const insert = db.prepare(`INSERT INTO pi_usage_entries (pi_session_id, entry_id, entry_timestamp, kind,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, stop_reason, origin, seat_session, node_id, occupant_generation, recorded_at)
      VALUES ('native', ?, ?, 'assistant', 0, 0, 0, 0, ?, 'own', 'seat', 'node', ?, ?)`);
    const newer = "2026-12-03T08:01:00.000Z";
    insert.run("missed", newer, usage, "first", newer);
    insert.run("replaced", "2026-12-03T08:02:00.000Z", "aborted", "previous-agent", newer);

    expect(readTurnResults(db, "node", "first", "2026-12-03T07:59:59.000Z")).toMatchObject({
      state, source: marker === "retry" ? "pi-rpc" : "pi-usage", history: { sampled: marker === "retry" ? 1 : 2 },
    });
  });

  it("counts one turn once when both sources name their shared entry id, even with different clocks", () => {
    using fixture = setup();
    const { db } = fixture;
    db.exec("CREATE TABLE sessions (id TEXT, node_id TEXT, session_name TEXT)");
    recordTurnResult(db, { nodeId: "node", generation: "first", sequence: 1, source: "pi-rpc",
      at: "2026-12-03T08:00:07.000Z", marker: "error", entryId: "entry-shared" });
    const liveOnly = readTurnResults(db, "node", "first", "2026-12-03T07:59:59.000Z");
    expect(liveOnly).toMatchObject({ state: "failed", counts: { failed: 1 }, history: { sampled: 1 } });
    // Pi's usage entry carries its own earlier stamp; the live report was later at the turn's end.
    usageEntry(db, "entry-shared", "2026-12-03T08:00:00.000Z", "error");
    const merged = readTurnResults(db, "node", "first", "2026-12-03T07:59:59.000Z");
    expect(merged).toMatchObject({ state: "failed", source: "pi-rpc", counts: { failed: 1 }, history: { sampled: 1 } });
    expect(merged.episode).toBe(liveOnly.episode);
    expect(merged.episode).not.toBeNull();
  });

  it("keeps two separate turns with the same outcome apart, even at one instant and with one reporter", () => {
    using fixture = setup();
    const { db } = fixture;
    recordTurnResult(db, { nodeId: "node", generation: "first", sequence: 1, source: "pi-rpc", at, marker: "error", entryId: "entry-a" });
    recordTurnResult(db, { nodeId: "node", generation: "first", sequence: 2, source: "pi-rpc", at, marker: "error", entryId: "entry-b" });
    expect(readTurnResults(db, "node", "first")).toMatchObject({ state: "failed", counts: { failed: 2 }, history: { sampled: 2 } });
  });

  it("shares one episode key across consecutive failures and both sources, ended by a success", () => {
    using fixture = setup();
    const { db } = fixture;
    db.exec("CREATE TABLE sessions (id TEXT, node_id TEXT, session_name TEXT)");
    // The run's first failure is seen only by usage, the second only live: consecutive failed turns
    //  count separately but key ONE episode — whichever source observed each.
    usageEntry(db, "usage-first", at, "error");
    recordTurnResult(db, { nodeId: "node", generation: "first", sequence: 1, source: "pi-rpc",
      at: "2026-12-03T08:00:05.000Z", marker: "error", entryId: "live-second" });
    const run = readTurnResults(db, "node", "first", "2026-12-03T07:59:59.000Z");
    expect(run).toMatchObject({ state: "failed", counts: { failed: 2 }, history: { sampled: 2 } });
    expect(run.episode).not.toBeNull();
    // A later failure continues the SAME episode; a success ends it and the next failure opens a new one.
    recordTurnResult(db, { nodeId: "node", generation: "first", sequence: 2, source: "pi-rpc",
      at: "2026-12-03T08:00:10.000Z", marker: "error", entryId: "live-third" });
    expect(readTurnResults(db, "node", "first", "2026-12-03T07:59:59.000Z").episode).toBe(run.episode);
    recordTurnResult(db, { nodeId: "node", generation: "first", sequence: 3, source: "pi-rpc",
      at: "2026-12-03T08:00:15.000Z", marker: "stop", entryId: "stop-4" });
    recordTurnResult(db, { nodeId: "node", generation: "first", sequence: 4, source: "pi-rpc",
      at: "2026-12-03T08:00:20.000Z", marker: "error", entryId: "err-5" });
    const reopened = readTurnResults(db, "node", "first", "2026-12-03T07:59:59.000Z");
    expect(reopened).toMatchObject({ state: "failed", counts: { failed: 4, succeeded: 1 }, history: { sampled: 5 } });
    expect(reopened.episode).not.toBe(run.episode);
  });

  it("keeps one episode key for a failure run longer than the display window, with entry ids", () => {
    using fixture = setup();
    const { db } = fixture;
    // The reviewer's repro: 35 consecutive failures, each with its own entry id. The stored rows keep
    //  ONE episode; the read must keep it too, instead of re-keying as the 32-row window evicts the
    //  run's first failures (four different keys before the fix).
    const stamp = (i: number) => new Date(Date.parse(at) + i * 1000).toISOString();
    const episodes = new Set<number | null>();
    for (let i = 1; i <= 35; i++) {
      recordTurnResult(db, { nodeId: "node", generation: "first", sequence: i, source: "pi-rpc",
        at: stamp(i), marker: "error", entryId: `entry-${i}` });
      episodes.add(readTurnResults(db, "node", "first").episode);
    }
    expect(episodes.size).toBe(1);
    expect(readTurnResults(db, "node", "first")).toMatchObject({
      state: "failed", counts: { failed: 32 }, history: { sampled: 32, limit: 32 },
    });
  });

  it("keeps one episode key for a failure run longer than the display window, without entry ids", () => {
    using fixture = setup();
    const { db } = fixture;
    const stamp = (i: number) => new Date(Date.parse(at) + i * 1000).toISOString();
    const episodes = new Set<number | null>();
    for (let i = 1; i <= 35; i++) {
      recordTurnResult(db, { nodeId: "node", generation: "first", sequence: i, source: "pi-rpc",
        at: stamp(i), marker: "error" });
      episodes.add(readTurnResults(db, "node", "first").episode);
    }
    expect(episodes.size).toBe(1);
  });

  it("does not let a usage-only failure stamped before the run move the episode key", () => {
    using fixture = setup();
    const { db } = fixture;
    db.exec("CREATE TABLE sessions (id TEXT, node_id TEXT, session_name TEXT); INSERT INTO sessions VALUES ('1', 'node', 'seat')");
    recordTurnResult(db, { nodeId: "node", generation: "first", sequence: 1, source: "pi-rpc",
      at: "2026-12-03T08:00:05.000Z", marker: "error", entryId: "live-first" });
    const before = readTurnResults(db, "node", "first", "2026-12-03T07:59:59.000Z");
    expect(before.episode).not.toBeNull();
    // A usage-only row for a DIFFERENT turn, stamped before the run's first live failure: it joins the
    //  open live episode instead of re-keying it, and both turns still count separately.
    usageEntry(db, "usage-earlier", "2026-12-03T08:00:00.000Z", "error");
    const after = readTurnResults(db, "node", "first", "2026-12-03T07:59:59.000Z");
    expect(after.episode).toBe(before.episode);
    expect(after).toMatchObject({ state: "failed", counts: { failed: 2 }, history: { sampled: 2 } });
  });

  it("ends the episode at a usage-only success between two live failures", () => {
    using fixture = setup();
    const { db } = fixture;
    db.exec("CREATE TABLE sessions (id TEXT, node_id TEXT, session_name TEXT)");
    recordTurnResult(db, { nodeId: "node", generation: "first", sequence: 1, source: "pi-rpc",
      at: "2026-12-03T08:00:00.000Z", marker: "error", entryId: "live-first" });
    const before = readTurnResults(db, "node", "first");
    expect(before.episode).not.toBeNull();
    // The turn between the two failures succeeded, but only Pi's usage entry saw it: the live
    //  reporter never carried a success, so the stored episode would otherwise run across it.
    usageEntry(db, "usage-stop", "2026-12-03T08:00:05.000Z", "stop");
    recordTurnResult(db, { nodeId: "node", generation: "first", sequence: 2, source: "pi-rpc",
      at: "2026-12-03T08:00:10.000Z", marker: "error", entryId: "live-second" });
    const after = readTurnResults(db, "node", "first", "2026-12-03T07:59:59.000Z");
    expect(after).toMatchObject({ state: "failed", counts: { failed: 2, succeeded: 1 }, history: { sampled: 3 } });
    expect(after.episode).not.toBe(before.episode);
  });

  it("ends the episode at a usage-only success that arrives after the later live failure", () => {
    using fixture = setup();
    const { db } = fixture;
    db.exec("CREATE TABLE sessions (id TEXT, node_id TEXT, session_name TEXT)");
    recordTurnResult(db, { nodeId: "node", generation: "first", sequence: 1, source: "pi-rpc",
      at: "2026-12-03T08:00:00.000Z", marker: "error", entryId: "live-first" });
    // Production order: the later failure is stored before Pi's usage entry for the turn between
    //  them lands. The stored episode still runs across the success; the read must end it.
    recordTurnResult(db, { nodeId: "node", generation: "first", sequence: 2, source: "pi-rpc",
      at: "2026-12-03T08:00:10.000Z", marker: "error", entryId: "live-second" });
    const run = readTurnResults(db, "node", "first", "2026-12-03T07:59:59.000Z");
    expect(run.episode).not.toBeNull();
    usageEntry(db, "usage-stop", "2026-12-03T08:00:05.000Z", "stop");
    const after = readTurnResults(db, "node", "first", "2026-12-03T07:59:59.000Z");
    expect(after).toMatchObject({ state: "failed", counts: { failed: 2, succeeded: 1 }, history: { sampled: 3 } });
    expect(after.episode).not.toBe(run.episode);
  });

  it("keeps one reporter's own order across the usage merge when its clock runs backwards", () => {
    using fixture = setup();
    const { db } = fixture;
    db.exec("CREATE TABLE sessions (id TEXT, node_id TEXT, session_name TEXT)");
    // The reporter's second turn succeeded, but its clock ran backwards: a timestamp re-sort would
    //  flip the two and show the later success as a failure. The reporter's sequence order wins.
    recordTurnResult(db, { nodeId: "node", generation: "first", sequence: 1, source: "pi-rpc",
      at: "2026-12-03T08:00:05.000Z", marker: "error", entryId: "backwards-fail" });
    recordTurnResult(db, { nodeId: "node", generation: "first", sequence: 2, source: "pi-rpc",
      at: "2026-12-03T08:00:00.000Z", marker: "stop", entryId: "backwards-stop" });
    expect(readTurnResults(db, "node", "first", "2026-12-03T07:59:59.000Z")).toMatchObject({
      state: "succeeded", episode: null, counts: { failed: 1, succeeded: 1 }, history: { sampled: 2 },
    });
  });

  it("stores a retried older report the daemon never received, as history under the newer success", () => {
    using fixture = setup();
    const { db } = fixture;
    // The post for failure 1 failed transiently: only success 2 arrived, then the reporter's
    //  backlog retried failure 1. The retry is stored once — below the success, so the current
    //  state stays the success — and the recovered failure's episode is still noticed.
    const retry = () => recordTurnResult(db, { nodeId: "node", generation: "first", sequence: 1, source: "omp-extension",
      at: "2026-12-03T08:00:05.000Z", marker: "error", reporterId: "run", entryId: "fail-1" });
    recordTurnResult(db, { nodeId: "node", generation: "first", sequence: 2, source: "omp-extension",
      at: "2026-12-03T08:00:10.000Z", marker: "stop", reporterId: "run", entryId: "stop-2" });
    retry();
    expect(readTurnResults(db, "node", "first")).toMatchObject({
      state: "succeeded", episode: null, counts: { failed: 1, succeeded: 1 }, history: { sampled: 2 },
    });
    expect(projectTurnResults(db, "node", "first").failureEpisodes).toHaveLength(1);
    // A repeated retry of the same report changes nothing: no duplicate row, no second episode.
    retry();
    expect(readTurnResults(db, "node", "first")).toMatchObject({ history: { sampled: 2 } });
    expect(projectTurnResults(db, "node", "first").failureEpisodes).toHaveLength(1);
  });

  it("a retried older success, stored under a failure, still ends that failure's episode", () => {
    using fixture = setup();
    const { db } = fixture;
    // The reporter ran failure 1, success 2, failure 3. Failure 3 arrived first and opened an episode; then the
    //  posts for success 2 and failure 1 were retried. The recovered success must not carry failure 3's episode,
    //  or the recovered failure 1 joins it across the success and the two failures owe one notice, not two.
    const report = (sequence: number, atSecond: string, marker: "error" | "stop", entryId: string) =>
      recordTurnResult(db, { nodeId: "node", generation: "first", sequence, source: "omp-extension",
        at: `2026-12-03T08:00:${atSecond}.000Z`, marker, reporterId: "run", entryId });
    report(3, "25", "error", "fail-3");
    report(2, "15", "stop", "stop-2");
    report(1, "05", "error", "fail-1");
    const { failureEpisodes } = projectTurnResults(db, "node", "first");
    expect(failureEpisodes.map((e) => e.at)).toEqual(["2026-12-03T08:00:05.000Z", "2026-12-03T08:00:25.000Z"]);
    expect(new Set(failureEpisodes.map((e) => e.episode)).size).toBe(2);
    expect(readTurnResults(db, "node", "first")).toMatchObject({ state: "failed", counts: { failed: 2, succeeded: 1 } });
  });

  it("a retried older failure joins the episode its run already opened", () => {
    using fixture = setup();
    const { db } = fixture;
    // Failure 1 was never received; failures 2 and 3 arrived and opened one episode. The retry
    //  lands inside that run and joins its key — still one episode, one notice.
    recordTurnResult(db, { nodeId: "node", generation: "first", sequence: 2, source: "omp-extension",
      at: "2026-12-03T08:00:10.000Z", marker: "error", reporterId: "run", entryId: "fail-2" });
    recordTurnResult(db, { nodeId: "node", generation: "first", sequence: 3, source: "omp-extension",
      at: "2026-12-03T08:00:15.000Z", marker: "error", reporterId: "run", entryId: "fail-3" });
    const before = projectTurnResults(db, "node", "first");
    expect(before.failureEpisodes).toHaveLength(1);
    recordTurnResult(db, { nodeId: "node", generation: "first", sequence: 1, source: "omp-extension",
      at: "2026-12-03T08:00:05.000Z", marker: "error", reporterId: "run", entryId: "fail-1" });
    const after = projectTurnResults(db, "node", "first");
    expect(after.failureEpisodes).toHaveLength(1);
    expect(after.failureEpisodes[0]!.episode).toBe(before.failureEpisodes[0]!.episode);
    expect(readTurnResults(db, "node", "first")).toMatchObject({
      state: "failed", counts: { failed: 3 }, history: { sampled: 3 },
    });
  });
});
