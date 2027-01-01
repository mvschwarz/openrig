import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository, type QueueItem } from "../src/domain/queue-repository.js";
import { createStuckSweepStatus, runStuckSweep, STUCK_SWEEP_FINDING_TAG } from "../src/domain/queue-stuck-sweep.js";
import { queueRoutes } from "../src/routes/queue.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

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
    db = cloneAllMigrationsTestDb();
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
  const sweep = (overrides: Partial<Parameters<typeof runStuckSweep>[0]> = {}) => runStuckSweep({ db, queueRepo: queue, status: createStuckSweepStatus(), unclaimedAgeMinutes: 60,
    now: new Date(Date.now() + 9_000), log: () => {}, isRegisteredHost: () => false,
    resolveRecoveryAgentSeat: () => null, resolveOperatorSeat: () => null, ...overrides });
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

  it("a canonical alias with a differently named stopped session keeps its receipt and recovery", async () => {
    db.prepare("UPDATE nodes SET logical_id='work.agent' WHERE id='worker'").run();
    db.prepare("UPDATE sessions SET session_name='worker-terminal' WHERE id='session-worker'").run();
    wakeRecord("launching");
    const alias = "work-agent@team";
    const row = await create(alias);
    expect(row.lastNudgeResult).toContain(`awaiting-pickup: '${alias}' is a stopped seat (recorded reason: idle_reap)`);
    expect(row.lastNudgeResult).toContain("Last recorded wake attempt for this stop: launching");
    await sweep();
    const [finding, ...extra] = findings();
    expect(extra).toEqual([]);
    expect(finding).toMatchObject({ destinationSession: SOURCE });
    expect(finding!.body).toContain("recorded reason: idle_reap");
    expect(finding!.body).toContain("Last recorded wake attempt for this stop: launching");
    expect(finding!.body).toContain("Pickup is not confirmed or promised");
    expect(finding!.body).not.toMatch(/fix the address|wake failed|promised\.\./i);
    expect(queue.getByIdOrThrow(row.qitemId)).toMatchObject({ state: "pending", destinationSession: alias });
  });

  it("does not guess between two topology seats sharing the canonical alias", () => {
    db.prepare("UPDATE nodes SET logical_id='work.agent' WHERE id='worker'").run();
    db.prepare("UPDATE sessions SET session_name='worker-terminal' WHERE id='session-worker'").run();
    db.prepare("INSERT INTO nodes (id,rig_id,logical_id,runtime,cwd) VALUES ('collision','rig','work-agent','claude-code','/tmp')").run();
    expect(queue.classifyDestinationOf("work-agent@team")).not.toHaveProperty("stopped");
  });

  it("does not borrow a stopped canonical seat from an archived rig", () => {
    db.prepare("UPDATE sessions SET session_name='worker-terminal' WHERE id='session-worker'").run();
    db.prepare("UPDATE rigs SET archived_at='2026-11-29T00:01:00Z' WHERE id='rig'").run();
    expect(queue.classifyDestinationOf(DESTINATION)).not.toHaveProperty("stopped");
  });

  it("keeps exact saved session-name precedence over a different canonical owner", () => {
    db.prepare("UPDATE nodes SET logical_id='actual.worker' WHERE id='worker'").run();
    db.prepare("INSERT INTO nodes (id,rig_id,logical_id,runtime,cwd) VALUES ('collision','rig','worker','claude-code','/tmp')").run();
    expect(queue.classifyDestinationOf(DESTINATION)).toMatchObject({ stopped: true });
  });

  it.each([false, true])("keeps the stop evidence when delegation-parent missing=%s changes the recovery recipient", async missing => {
    const parent = "parent@team";
    db.prepare("INSERT INTO nodes (id,rig_id,logical_id,runtime,cwd) VALUES ('parent','rig','parent','claude-code','/tmp')").run();
    db.prepare("INSERT INTO sessions (id,node_id,session_name,status) VALUES ('session-parent','parent',?,'running')").run(parent);
    db.prepare("INSERT INTO bindings (id,node_id,attachment_type,tmux_session,tmux_pane) VALUES ('binding-parent','parent','tmux',?,'%2')").run(parent);
    db.prepare("INSERT INTO edges (id,rig_id,source_id,target_id,kind) VALUES ('parent-worker','rig','parent','worker','delegates_to')").run();
    wakeRecord("launching");
    const row = await create();
    // Exercise the missing-owner route independently of the identity detector's own tests.
    await sweep({ sessionConfirmedMissing: session => missing && session === parent });
    const [finding, ...extra] = findings();
    expect(extra).toEqual([]);
    expect(finding).toMatchObject({ destinationSession: missing ? SOURCE : parent });
    if (missing) expect(finding!.body).toContain(`${parent} is confirmed missing`);
    expect(finding!.body).toContain("work is waiting for a stopped seat");
    expect(finding!.body).toContain("recorded reason: idle_reap");
    expect(finding!.body).toContain("Last recorded wake attempt for this stop: launching");
    expect(finding!.body).toContain("Pickup is not confirmed or promised");
    expect(finding!.body).not.toMatch(/fix the address|wake failed|promised\.\./i);
    expect(queue.getByIdOrThrow(row.qitemId)).toMatchObject({ state: "pending", destinationSession: DESTINATION });
  });

  it.each([false, true])("the session-name alias with live terminal binding=%s reports the actual capability", async bound => {
    const alias = "worker-terminal";
    db.prepare("UPDATE nodes SET logical_id='work.agent' WHERE id='worker'").run();
    db.prepare("UPDATE sessions SET session_name=? WHERE id='session-worker'").run(alias);
    if (bound) db.prepare("INSERT INTO bindings (id,node_id,attachment_type,tmux_session,tmux_pane) VALUES ('binding-worker','worker','tmux',?,'%2')").run(alias);
    wakeRecord("launching");
    const row = await create(alias);
    if (bound) {
      expect(queue.classifyDestinationOf(alias)).toMatchObject({ class: "pane-bound" });
      expect(sent).toEqual([alias]);
    } else {
      expect(row.lastNudgeResult).toContain(`awaiting-pickup: '${alias}' is a stopped seat (recorded reason: idle_reap)`);
      expect(row.lastNudgeResult).toContain("Last recorded wake attempt for this stop: launching");
      expect(row.lastNudgeResult).toContain("Pickup is not confirmed or promised");
      expect(queue.classifyDestinationOf("work-agent@team")).toMatchObject({ class: "unroutable", stopped: true });
      expect(sent).toEqual([]);
    }
    expect(queue.getByIdOrThrow(row.qitemId)).toMatchObject({ state: "pending", destinationSession: alias });
  });

  it.each([false, true])("an aged row with stopped=%s keeps the appropriate parent recovery", async stopped => {
    const parent = "parent@team";
    db.prepare("INSERT INTO nodes (id,rig_id,logical_id,runtime,cwd) VALUES ('parent','rig','parent','claude-code','/tmp')").run();
    db.prepare("INSERT INTO sessions (id,node_id,session_name,status) VALUES ('session-parent','parent',?,'running')").run(parent);
    db.prepare("INSERT INTO bindings (id,node_id,attachment_type,tmux_session,tmux_pane) VALUES ('binding-parent','parent','tmux',?,'%2')").run(parent);
    db.prepare("INSERT INTO edges (id,rig_id,source_id,target_id,kind) VALUES ('parent-worker','rig','parent','worker','delegates_to')").run();
    if (stopped) wakeRecord("launching");
    else {
      db.prepare("UPDATE sessions SET status='running', intentionally_stopped=0 WHERE id='session-worker'").run();
      db.prepare("INSERT INTO bindings (id,node_id,attachment_type,tmux_session,tmux_pane) VALUES ('binding-worker','worker','tmux',?,'%3')").run(DESTINATION);
    }
    const row = await create();
    await sweep({ now: new Date(Date.now() + 61 * 60_000) });
    const [finding, ...extra] = findings();
    expect(extra).toEqual([]);
    expect(finding).toMatchObject({ destinationSession: parent });
    if (stopped) {
      expect(finding!.body).toContain("STUCK SWEEP FINDING (undelivered-wake)");
      expect(finding!.body).toContain("recorded reason: idle_reap");
      expect(finding!.body).toContain("Last recorded wake attempt for this stop: launching");
      expect(finding!.body).toContain("Pickup is not confirmed or promised");
    } else expect(finding!.body).toContain("STUCK SWEEP FINDING (unclaimed-backlog)");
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

  // Edge 7 (wake on a send): a seat waking inside its wake window, or one that woke after the row's wake, isn't an owner that
  // couldn't be woken. Only a failed wake, or one that overran its window, is a finding.
  /** The reaper's real standby stop: the seat keeps its tmux binding, and the stop names the pane it stopped. */
  function standby(): number {
    // Its pane is dead while it sleeps: nothing typed reaches it, so the sweep's own retry can't deliver.
    queue.attachTransport({ send: async (destination: string) => ({ ok: false, sessionName: destination, sent: false, inputPhase: "not_reached",
      reason: "target_runtime_not_running", error: "the seat is asleep" }) } as never);
    db.prepare("INSERT INTO bindings (id,node_id,attachment_type,tmux_session,tmux_pane) VALUES ('binding-worker','worker','tmux',?,'%2')").run(DESTINATION);
    return db.transaction(() => bus.persistWithinTransaction({ type: "session.stopped", rigId: "rig", nodeId: "worker", sessionName: DESTINATION,
      sessionId: "session-worker", reason: "idle_reap", operator: "daemon:seat-reaper", standbyPane: "$7|4242|1700000000|%2" } as never))().seq;
  }

  it("edge 7: a seat waking inside its wake window raises no couldn't-wake finding", async () => {
    const row = await create();
    expect(row.lastNudgeResult).not.toBe("verified");
    // The reaper's own stop record (binding kept, pane named), and its wake under way now.
    wakeRecord("launching", standby());
    // The sweep retries a wake first and reports it on a later pass: two minutes on, the wake is still inside its window.
    await sweep();
    await sweep({ now: new Date(Date.now() + 2 * 60_000) });
    expect(findings()).toHaveLength(0);
  });

  it("edge 7: a wake that overran its window is reported", async () => {
    await create();
    db.prepare("INSERT INTO seat_cold_starts (node_id,last_attempt_at,last_outcome,consecutive_failures,standby_stop_seq) VALUES ('worker',?,?,0,?)")
      .run(new Date(Date.now() - 11 * 60_000).toISOString(), "launching", standby());
    await sweep();
    await sweep({ now: new Date(Date.now() + 10 * 60_000) });
    expect(findings()).toHaveLength(1);
  });

  it("edge 7: a seat that woke after the row's wake attempt raises no couldn't-wake finding", async () => {
    queue.attachStandbyWake(destination => destination === DESTINATION ? Promise.resolve(false) : undefined);
    const row = await create();
    expect(row.lastNudgeResult).toBe("failed:standby-resume-not-confirmed");
    // The seat came back (its wake finished after this row's attempt): a new running session, the ledger's success after the attempt.
    db.prepare("INSERT INTO sessions (id,node_id,session_name,status,intentionally_stopped,created_at) VALUES ('session-woken','worker',?,'running',0,'2026-11-29T01:00:00Z')").run(DESTINATION);
    const woke = new Date(Date.now() + 1_000).toISOString();
    db.prepare("INSERT INTO seat_cold_starts (node_id,last_attempt_at,last_outcome,consecutive_failures,last_success_at,standby_stop_seq) VALUES ('worker',?,'resumed',0,?,?)")
      .run(woke, woke, stopSeq);
    await sweep();
    expect(findings()).toHaveLength(0);
  });

  it.each(["failed:exception", "refused:guard_target_unknown"])("uses Core's exact-stop %s record without promising pickup or suppressing recovery", async outcome => {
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
    expect(findings()[0]!.body).toContain("Otherwise fix the address");
  });
});
