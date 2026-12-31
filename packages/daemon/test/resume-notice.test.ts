import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RESUME_NOTICE_EVENT, recordedSpan, resumeNotice } from "../src/domain/resume-notice.js";

const NOW = new Date("2026-12-30T12:00:00Z");
const DAY = 86_400_000;
/** An events row's own time format: SQLite's UTC "YYYY-MM-DD HH:MM:SS". */
const at = (msBeforeNow: number) => new Date(NOW.getTime() - msBeforeNow).toISOString().slice(0, 19).replace("T", " ");

describe("resumeNotice", () => {
  let db: Database.Database;
  const event = (type: string, payload: Record<string, unknown>, createdAt: string, nodeId = "n1") =>
    Number(db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES ('r1', ?, ?, ?, ?)")
      .run(nodeId, type, JSON.stringify({ nodeId, ...payload }), createdAt).lastInsertRowid);
  const ready = (msBeforeNow: number) => event("node.startup_ready", { rigId: "r1" }, at(msBeforeNow));
  const stopped = (msBeforeNow: number, reason = "rig down") => event("session.stopped", { rigId: "r1", sessionName: "s", reason, operator: null }, at(msBeforeNow));

  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => { db.close(); });

  it("gives the recorded stop and how long before this resume it was", () => {
    const run = ready(20 * DAY);
    stopped(16 * DAY + 3_600_000);
    const notice = resumeNotice(db, "n1", NOW)!;
    expect(notice.resumedAfter).toBe(String(run));
    expect(notice.text).toMatch(/^Your existing conversation has resumed\. OpenRig recorded this seat stopping at 2026-12-14 11:00 UTC, 16 days before this resume\. /);
    expect(notice.text).toContain("check your current work and answered questions, active holds, owners, and relevant operating or release changes");
    expect(notice.text).toContain("`rig whoami --json` and `rig queue whoami`");
    expect(notice.text).toContain("being away doesn't by itself need new approval");
  });

  it("keeps a short restart's notice short and exact", () => {
    ready(600_000);
    stopped(40_000);
    expect(resumeNotice(db, "n1", NOW)!.text).toContain("stopping at 2026-12-30 11:59 UTC, 40 seconds before this resume.");
  });

  it("uses the first stop after the seat's last ready start, never one from before it", () => {
    stopped(30 * DAY);
    ready(20 * DAY);
    stopped(10 * DAY);
    stopped(2 * DAY, "a later stop of the same seat");
    expect(resumeNotice(db, "n1", NOW)!.text).toContain("10 days before this resume.");
  });

  it("says when the reconciler found the session gone, not that it stopped then", () => {
    ready(5 * DAY);
    stopped(3 * DAY, "stop completed: the session was gone when the daemon reconciled");
    expect(resumeNotice(db, "n1", NOW)!.text)
      .toContain("OpenRig found its session gone at 2026-12-27 12:00 UTC, 3 days before this resume; it may have stopped earlier.");
  });

  it("falls back to the last activity OpenRig received, saying the stop isn't recorded (a quiet seat that went away)", () => {
    ready(9 * DAY);
    event("agent.activity", { activity: { state: "idle" } }, at(7 * DAY + 2 * 3_600_000));
    expect(resumeNotice(db, "n1", NOW)!.text)
      .toContain("OpenRig last received activity from this seat at 2026-12-23 10:00 UTC, 7 days before this resume; when it stopped isn't recorded.");
  });

  it("doesn't read this resume's own launch, or an earlier failed attempt's, as when the seat stopped", () => {
    const pending = (msBeforeNow: number) => event("node.startup_pending", { rigId: "r1" }, at(msBeforeNow));
    const activity = (msBeforeNow: number) => event("agent.activity", { activity: { state: "running" } }, at(msBeforeNow));
    ready(9 * DAY);
    activity(7 * DAY);
    // An attempt that failed, its launch's hooks, a stop of that launch; then this start and its own launch's hooks.
    pending(3_600_000);
    activity(3_500_000);
    stopped(3_400_000, "the failed attempt's session");
    pending(60_000);
    activity(30_000);
    expect(resumeNotice(db, "n1", NOW)!.text)
      .toContain("OpenRig last received activity from this seat at 2026-12-23 12:00 UTC, 7 days before this resume; when it stopped isn't recorded.");
    // With nothing recorded before this resume began, it's unknown, never "seconds ago".
    event("node.startup_ready", { rigId: "r1" }, at(9 * DAY), "n2");
    event("node.startup_pending", { rigId: "r1" }, at(60_000), "n2");
    event("agent.activity", { activity: { state: "running" } }, at(30_000), "n2");
    expect(resumeNotice(db, "n2", NOW)!.text).toContain("OpenRig has no record of when it stopped, so how long it was stopped is unknown.");
  });

  it("says the time is unknown when nothing after the last ready start is recorded, or the seat never reached ready", () => {
    ready(9 * DAY);
    const unknown = "OpenRig has no record of when it stopped, so how long it was stopped is unknown.";
    expect(resumeNotice(db, "n1", NOW)!.text).toContain(unknown);
    expect(resumeNotice(db, "never-ready", NOW)).toEqual({ resumedAfter: "none", text: expect.stringContaining(unknown) });
    expect(resumeNotice(db, "n1", NOW)!.text).not.toMatch(/\d+ (second|minute|hour|day)s? before/);
  });

  it("gives no span for a recorded time later than this machine's clock", () => {
    ready(DAY);
    event("session.stopped", { reason: "rig down" }, new Date(NOW.getTime() + 3_600_000).toISOString().slice(0, 19).replace("T", " "));
    expect(resumeNotice(db, "n1", NOW)!.text)
      .toContain("stopping at 2026-12-30 13:00 UTC, which is later than this machine's clock now, so how long it was stopped is unknown.");
  });

  it("isn't given again for a retry of the same resume; a resume after a later ready start is a new one", () => {
    const run = ready(DAY);
    event(RESUME_NOTICE_EVENT, { sessionId: "s1", resumedAfter: String(run) }, at(1000));
    expect(resumeNotice(db, "n1", NOW)).toBeNull();
    // Another seat's notice for its own run doesn't count here.
    expect(resumeNotice(db, "n2", NOW)).not.toBeNull();
    const later = ready(500);
    expect(resumeNotice(db, "n1", NOW)?.resumedAfter).toBe(String(later));
  });

  it("gives nothing when the history can't be read", () => {
    const empty = new Database(":memory:");
    try { expect(resumeNotice(empty, "n1", NOW)).toBeNull(); } finally { empty.close(); }
  });
});

describe("recordedSpan", () => {
  it.each([
    [0, "0 seconds"], [1000, "1 second"], [89_999, "89 seconds"], [90_000, "1 minute"], [119_000, "1 minute"],
    [89 * 60_000, "89 minutes"], [90 * 60_000, "1 hour"], [47 * 3_600_000 + 3_599_000, "47 hours"], [48 * 3_600_000, "2 days"],
    [16 * DAY + 23 * 3_600_000, "16 days"],
  ])("%d ms reads %s", (ms, words) => {
    expect(recordedSpan(ms)).toBe(words);
  });
});
