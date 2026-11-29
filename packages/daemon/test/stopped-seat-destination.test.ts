import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { migrate } from "../src/db/migrate.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository, type QueueItem } from "../src/domain/queue-repository.js";
import { createStuckSweepStatus, runStuckSweep, STUCK_SWEEP_FINDING_TAG } from "../src/domain/queue-stuck-sweep.js";
import { queueRoutes } from "../src/routes/queue.js";

const SOURCE = "sender@team";
const DESTINATION = "worker@team";

describe("a stopped seat is waiting, not a bad address", () => {
  let db: Database.Database;
  let bus: EventBus;
  let queue: QueueRepository;
  let sent: string[];
  let stopSeq: number;

  function recordStop(reason: string, operator: string | null = "daemon:seat-reaper") {
    return db.transaction(() => bus.persistWithinTransaction({ type: "session.stopped", rigId: "rig", nodeId: "worker",
      sessionName: DESTINATION, sessionId: "session-worker", reason, operator }))().seq;
  }
  beforeEach(() => {
    db = new Database(":memory:"); migrate(db, ALL_MIGRATIONS);
    bus = new EventBus(db);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig', 'team')").run();
    for (const [node, session, status, stopped] of [
      ["sender", SOURCE, "running", 0], ["worker", DESTINATION, "exited", 1],
    ] as const) {
      db.prepare("INSERT INTO nodes (id,rig_id,logical_id,runtime,cwd) VALUES (?, 'rig', ?, 'claude-code', '/tmp')").run(node, node);
      db.prepare("INSERT INTO sessions (id,node_id,session_name,status,intentionally_stopped,created_at) VALUES (?,?,?,?,?,'2026-11-29T00:00:00Z')")
        .run(`session-${node}`, node, session, status, stopped);
    }
    db.prepare("INSERT INTO bindings (id,node_id,attachment_type,tmux_session,tmux_pane) VALUES ('binding-sender','sender','tmux',?,'%1')").run(SOURCE);
    stopSeq = recordStop("idle_reap");
    sent = [];
    queue = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    queue.attachTransport({ send: async (destination) => {
      sent.push(destination); return { ok: true, verified: true, sent: true, inputPhase: "written" };
    } } as never);
  });
  afterEach(() => db.close());

  async function create(destination = DESTINATION): Promise<QueueItem> {
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("db" as never, db as never); c.set("eventBus" as never, bus as never); c.set("queueRepo" as never, queue as never); await next();
    });
    app.route("/api/queue", queueRoutes());
    const response = await app.request("/api/queue/create", { method: "POST", headers: {
      "content-type": "application/json", "x-openrig-session": SOURCE,
    }, body: JSON.stringify({ qitemId: "qitem-stopped", destinationSession: destination, body: "Please check the draft." }) });
    expect(response.status).toBe(201);
    return await response.json() as QueueItem;
  }
  const sweep = () => runStuckSweep({ db, queueRepo: queue, status: createStuckSweepStatus(), unclaimedAgeMinutes: 60,
    now: new Date(Date.now() + 9_000), log: () => {}, isRegisteredHost: () => false,
    resolveRecoveryAgentSeat: () => null, resolveOperatorSeat: () => null });
  const findings = () => queue.list({ limit: 100 }).filter(item => (item.tags ?? []).includes(STUCK_SWEEP_FINDING_TAG));
  function wakeRecord(outcome: string, seq = stopSeq) {
    db.prepare("INSERT INTO seat_cold_starts (node_id,last_attempt_at,last_outcome,consecutive_failures,standby_stop_seq) VALUES ('worker',?,?,0,?)")
      .run(new Date().toISOString(), outcome, seq);
  }

  it.each(["idle_reap", "manual_stop"])("the create receipt reports %s, queued work and no pickup promise", async reason => {
    recordStop(reason, reason === "manual_stop" ? SOURCE : "daemon:seat-reaper");
    const receipt = await create();
    expect(receipt).toMatchObject({ state: "pending", destinationSession: DESTINATION, body: "Please check the draft." });
    expect(receipt.lastNudgeResult).toContain(`awaiting-pickup: '${DESTINATION}' is a stopped seat (recorded reason: ${reason})`);
    expect(receipt.lastNudgeResult).toContain("The work waits in its queue");
    expect(receipt.lastNudgeResult).toContain("Whether anything will start it is unknown; pickup is not promised");
    expect(receipt.lastNudgeResult).not.toMatch(/Fix the address|register the human/);
    expect(sent).toEqual([]);
  });

  it("keeps bounded recovery, but its reader sees the stopped reason rather than address repair or a failed wake", async () => {
    const row = await create();
    await sweep();
    const [finding, ...extra] = findings();
    expect(extra).toEqual([]);
    expect(finding).toMatchObject({ destinationSession: SOURCE });
    expect(finding!.body).toContain("work is waiting for a stopped seat");
    expect(finding!.body).toContain("recorded reason: idle_reap");
    expect(finding!.body).toContain("pickup is not promised");
    expect(finding!.body).not.toMatch(/Fix the address|fix the address|register the human|wake failed/);
    expect(queue.getByIdOrThrow(row.qitemId)).toMatchObject({ state: "pending", destinationSession: DESTINATION });
  });

  it("a standby wake that actually failed still reports failure and gets recovery", async () => {
    queue.attachStandbyWake(destination => destination === DESTINATION ? Promise.resolve(false) : undefined);
    const row = await create();
    expect(row.lastNudgeResult).toBe("failed:standby-resume-not-confirmed");
    await sweep();
    expect(findings()).toHaveLength(1);
    expect(findings()[0]!.body).toContain("wake failed (failed:standby-resume-not-confirmed)");
    expect(queue.getByIdOrThrow(row.qitemId).lastNudgeResult).toBe("failed:standby-resume-not-confirmed");
  });

  it.each(["launching", "failed:exception", "refused:guard_target_unknown"])("uses Core's exact-stop %s record without promising pickup or suppressing recovery", async outcome => {
    wakeRecord(outcome);
    const row = await create();
    expect(row.lastNudgeResult).toContain(`Last recorded wake attempt for this stop: ${outcome}. Pickup is not confirmed or promised`);
    await sweep();
    expect(findings()).toHaveLength(1);
    expect(findings()[0]!.body).toContain(outcome);
  });

  it("an older stop's launch receipt says nothing about this stop", async () => {
    wakeRecord("launching");
    recordStop("manual_stop", SOURCE);
    const row = await create();
    expect(row.lastNudgeResult).toContain("recorded reason: manual_stop");
    expect(row.lastNudgeResult).not.toContain("Last recorded wake attempt");
    expect(row.lastNudgeResult).toContain("pickup is not promised");
  });

  it("a new session does not inherit its predecessor's stopped classification", () => {
    db.prepare("INSERT INTO sessions (id,node_id,session_name,status,created_at) VALUES ('session-new','worker',?,'running','2026-11-29T00:01:00Z')").run(DESTINATION);
    expect(queue.classifyDestinationOf(DESTINATION)).toMatchObject({ class: "unroutable", teaching: expect.stringMatching(/^unroutable:/) });
    expect(queue.classifyDestinationOf(DESTINATION)).not.toHaveProperty("stopped");
  });

  it("a stop without a matching reason reports unknown rather than borrowing old attribution", async () => {
    db.prepare("DELETE FROM events WHERE node_id = 'worker' AND type = 'session.stopped'").run();
    const row = await create();
    expect(row.lastNudgeResult).toContain("stopped seat (recorded reason: unknown)");
    expect(row.lastNudgeResult).toContain("pickup is not promised");
  });

  it("an unfinished stop request is not a confirmed stopped seat", () => {
    db.prepare("UPDATE sessions SET status='running', stop_attempt='pending-stop' WHERE id='session-worker'").run();
    expect(queue.classifyDestinationOf(DESTINATION)).not.toHaveProperty("stopped");
  });

  it("a genuinely missing owner retains address-repair recovery", async () => {
    await create("missing@team");
    await sweep();
    expect(findings()).toHaveLength(1);
    expect(findings()[0]!.body).toContain("Fix the address");
  });
});
