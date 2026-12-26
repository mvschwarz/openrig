// #5293: Core's node inventory carries the existing trusted background-shell fact (the arbitrated backgroundWork, #2661) beside the idle it
// qualifies, so Studio can say it, and, only beside it, when the seat last read its own queue while that's inside the 2-minute listening
// window, with the window's end. Nothing is inferred: no command, no claim the shell is a queue wait, no change to activity.
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { attachTerminalActivityAndWork, getNodeInventory } from "../src/domain/node-inventory.js";
import type { ArbitratedSeatState } from "../src/domain/activity-taxonomy.js";

const SESSION = "worker@rig";
const NOW = new Date("2026-12-23T12:00:00.000Z");
const dbs: Database.Database[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

function fixture() {
  const db = createFullTestDb(); dbs.push(db);
  db.prepare("INSERT INTO rigs (id,name) VALUES ('rig','rig')").run();
  db.prepare("INSERT INTO nodes (id,rig_id,logical_id,runtime,cwd) VALUES ('worker','rig','worker','claude-code','/tmp')").run();
  db.prepare("INSERT INTO sessions (id,node_id,session_name,status,startup_status,created_at) VALUES ('session','worker',?,'running','ready','2026-01-01 00:00:00')").run(SESSION);
  return db;
}
function arbitrated(extra: Partial<ArbitratedSeatState> = {}): ArbitratedSeatState {
  return { seatNodeId: "worker", activity: "idle-at-prompt", needsInput: { count: 0, reason: null }, needsInputEvidence: null, backgroundWork: null,
    usageLimit: null, decidedBy: "self-report", seq: 7, changedAt: "2026-12-23T11:00:00.000Z", rungs: [], lastSwap: null, ...extra } as ArbitratedSeatState;
}
const SHELL = { rung: "self-report" as const, observedAt: "2026-12-23T11:30:00.000Z" };
function project(db: Database.Database, arb: ArbitratedSeatState | null, entryExtra: Record<string, unknown> = {}) {
  const [entry] = getNodeInventory(db, "rig");
  const [out] = attachTerminalActivityAndWork([{ ...entry!, ...entryExtra }], { db, now: NOW,
    seatActivity: { getSeatActivity: () => null, getSeatStateBySession: (s: string) => (s === SESSION ? arb : null) } as never });
  return out!.activityState;
}
const checkIn = (db: Database.Database, at: string, session = SESSION) =>
  db.prepare("INSERT INTO queue_inbox_checkins (session, checked_at) VALUES (?, ?)").run(session, at);

describe("#5293 the background shell in the node inventory", () => {
  it("rides beside an idle seat's activity, unchanged: display stays idle, and seq doesn't move", () => {
    const st = project(fixture(), arbitrated({ backgroundWork: SHELL }));
    expect(st).toMatchObject({ activity: "idle-at-prompt", display: "idle", seq: 7, backgroundWork: SHELL });
    expect(st).not.toHaveProperty("queueCheck");
  });

  it("is absent when the arbitrated state has none (the shell ended, or the rung isn't trusted)", () => {
    const st = project(fixture(), arbitrated());
    expect(st).not.toHaveProperty("backgroundWork");
    expect(st).not.toHaveProperty("queueCheck");
  });

  it("a seat tmux couldn't reach reads unknown, and its background shell goes with it: no kept badge", () => {
    const st = project(fixture(), arbitrated({ backgroundWork: SHELL }), { identityVerdict: { verdict: "tmux_unavailable", reason: "tmux_unavailable" } });
    expect(st).toMatchObject({ activity: "unknown", display: "unknown" });
    expect(st).not.toHaveProperty("backgroundWork");
  });

  it("only a queue wait: a check-in inside the 2-minute window rides beside the shell, with the window's end", () => {
    const db = fixture(); checkIn(db, "2026-12-23T11:59:20.000Z");
    expect(project(db, arbitrated({ backgroundWork: SHELL }))).toMatchObject({
      backgroundWork: SHELL, queueCheck: { at: "2026-12-23T11:59:20.000Z", until: "2026-12-23T12:01:20.000Z" } });
  });

  it("a real job beside a queue read gets the same facts: the check-in is a read, never what the shell is", () => {
    // The projection can't tell a test run plus a queue list from a queue wait: both are a live shell and a recent read, so both say so.
    const db = fixture(); checkIn(db, "2026-12-23T11:59:50.000Z");
    const st = project(db, arbitrated({ backgroundWork: SHELL }));
    expect(Object.keys(st ?? {}).sort()).toEqual(["activity", "backgroundWork", "decidedBy", "display", "lastSwap", "needsInput", "queueCheck", "seq"]);
  });

  it("a check-in past the window, with the shell still live: the shell stays, the check-in doesn't", () => {
    const db = fixture(); checkIn(db, "2026-12-23T11:57:59.000Z");
    const st = project(db, arbitrated({ backgroundWork: SHELL }));
    expect(st).toMatchObject({ backgroundWork: SHELL });
    expect(st).not.toHaveProperty("queueCheck");
  });

  it("control: a recent check-in with no live shell projects nothing new", () => {
    const db = fixture(); checkIn(db, "2026-12-23T11:59:50.000Z");
    const st = project(db, arbitrated());
    expect(st).not.toHaveProperty("queueCheck");
    expect(st).not.toHaveProperty("backgroundWork");
  });

  it("a check-in recorded under another current address of the seat is the seat's own", () => {
    // An attached seat's physical session name differs from its logical address, and the list route records whichever
    // spelling the reader sent.
    const db = createFullTestDb(); dbs.push(db);
    db.prepare("INSERT INTO rigs (id,name) VALUES ('rig','rig')").run();
    db.prepare("INSERT INTO nodes (id,rig_id,logical_id,runtime,cwd) VALUES ('worker','rig','dev.worker','claude-code','/tmp')").run();
    db.prepare("INSERT INTO sessions (id,node_id,session_name,status,startup_status,created_at) VALUES ('session','worker','worker-term','running','ready','2026-01-01 00:00:00')").run();
    db.prepare("INSERT INTO bindings (id,node_id,tmux_session,tmux_pane) VALUES ('b','worker','worker-term','%1')").run();
    const [entry] = getNodeInventory(db, "rig");
    const other = entry!.canonicalSessionName === "worker-term" ? "dev-worker@rig" : "worker-term";
    expect(other).not.toBe(entry!.canonicalSessionName);
    checkIn(db, "2026-12-23T11:59:20.000Z", other);
    const [out] = attachTerminalActivityAndWork([entry!], { db, now: NOW,
      seatActivity: { getSeatActivity: () => null, getSeatStateBySession: () => arbitrated({ backgroundWork: SHELL }) } as never });
    expect(out!.activityState).toMatchObject({ backgroundWork: SHELL,
      queueCheck: { at: "2026-12-23T11:59:20.000Z", until: "2026-12-23T12:01:20.000Z" } });
  });

  it("another seat's check-in isn't this seat's", () => {
    const db = fixture(); checkIn(db, "2026-12-23T11:59:50.000Z", "other@rig");
    expect(project(db, arbitrated({ backgroundWork: SHELL }))).not.toHaveProperty("queueCheck");
  });
});
