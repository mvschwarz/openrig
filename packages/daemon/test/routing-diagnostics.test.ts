import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { readRoutingDiagnostics } from "../src/domain/routing-diagnostics.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

describe("routing diagnostics", () => {
  let db: ReturnType<typeof cloneAllMigrationsTestDb>;
  let rigs: RigRepository;
  let queue: QueueRepository;
  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    rigs = new RigRepository(db);
    queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
  });
  afterEach(() => db.close());

  function seat(rigName: string, logicalId: string, status = "running", intentional = false) {
    const rig = rigs.createRig(rigName);
    const session = `${logicalId}@${rigName}`;
    const node = rigs.addNode(rig.id, logicalId, { runtime: "claude-code" });
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, intentionally_stopped) VALUES (?, ?, ?, ?, ?)")
      .run(session, node.id, session, status, Number(intentional));
    return { rig, node, session };
  }

  it("reports a fallback receiver before down and keeps intentional stop and dependency findings separate", async () => {
    const operator = seat("kernel", "operator-agent");
    const worker = seat("work", "worker");
    const row = await queue.create({ sourceSession: worker.session, destinationSession: operator.session, body: "Review", nudge: false });
    db.prepare("UPDATE queue_items SET return_route = ? WHERE qitem_id = ?").run(operator.session, row.qitemId);
    expect(readRoutingDiagnostics(db, operator.rig.id).filter(f => f.kind === "dependency").map(f => f.message))
      .toEqual([expect.stringContaining("effective default receiver"), expect.stringContaining("1 open row(s) return"), expect.stringContaining("1 open row(s) are addressed")]);
    expect(readRoutingDiagnostics(db, worker.rig.id).every(f => f.kind === "state")).toBe(true);
    db.prepare("UPDATE sessions SET status = 'exited', intentionally_stopped = 1 WHERE session_name = ?").run(operator.session);
    const before = db.serialize();
    const report = readRoutingDiagnostics(db);
    expect(report).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "state", seat: operator.session, message: expect.stringContaining("intentionally stopped") }),
      expect.objectContaining({ kind: "dependency", seat: operator.session, message: expect.stringContaining("effective default receiver") }),
    ]));
    expect(db.serialize()).toEqual(before);
  });

  it("treats a detached receiver and a stop recorded before first start as stopped", async () => {
    const operator = seat("kernel", "operator-agent", "detached");
    const worker = seat("work", "worker");
    const row = await queue.create({ sourceSession: worker.session, destinationSession: operator.session, body: "Review", nudge: false });
    db.prepare("UPDATE queue_items SET return_route = ? WHERE qitem_id = ?").run(operator.session, row.qitemId);
    expect(readRoutingDiagnostics(db).filter(f => f.seat === operator.session && f.kind === "dependency").map(f => f.message))
      .toEqual([expect.stringContaining("effective default receiver"), expect.stringContaining("1 open row(s) return"), expect.stringContaining("1 open row(s) are addressed")]);

    const rig = rigs.createRig("fresh");
    const node = rigs.addNode(rig.id, "lead", { runtime: "claude-code" });
    db.prepare("INSERT INTO seat_stops_before_start (node_id, reason, operator) VALUES (?, 'hold', NULL)").run(node.id);
    const stopped = { kind: "state", seat: "lead@fresh", message: "Recorded as intentionally stopped." };
    expect(readRoutingDiagnostics(db)).toContainEqual(stopped);
    expect(readRoutingDiagnostics(db, rig.id)).toContainEqual(stopped);
  });

  it("uses the existing hand-on window and ignores stale routes", async () => {
    const target = seat("owner", "lead", "exited");
    const sender = seat("sender", "worker");
    const row = await queue.create({ sourceSession: target.session, destinationSession: sender.session, body: "Review", nudge: false });
    const now = Date.parse("2026-12-15T14:00:00Z");
    db.prepare("UPDATE queue_items SET state = 'done', closure_reason = 'handed_off_to', return_route = ?, ts_updated = ? WHERE qitem_id = ?")
      .run(target.session, new Date(now - 10 * 60_000).toISOString(), row.qitemId);
    const recent = (time: number) => readRoutingDiagnostics(db, undefined, time).filter(f => f.message.includes("recently handed-on"));
    expect(recent(now)).toEqual([expect.objectContaining({ kind: "dependency", seat: target.session })]);
    expect(recent(now + 51 * 60_000)).toEqual([]);
  });

  it("distinguishes top-level seats from declared escalation edges", () => {
    const source = seat("work", "worker");
    const target = seat("ops", "lead");
    const report = () => readRoutingDiagnostics(db, source.rig.id);
    expect(report()).toEqual([expect.objectContaining({ kind: "state", message: expect.stringContaining("Top-level") })]);
    db.prepare("INSERT INTO edges (rig_id, source_id, target_ref, kind) VALUES (?, ?, ?, 'escalates_to')")
      .run(source.rig.id, source.node.id, target.session);
    expect(report()).toEqual([]);
    db.prepare("UPDATE sessions SET status = 'exited' WHERE session_name = ?").run(target.session);
    expect(report()).toEqual([expect.objectContaining({ kind: "dependency", message: expect.stringContaining("unavailable") })]);
  });
});
