import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { Hono } from "hono";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { HELD_RETRY_NOT_ADMITTED, OutboxHandler } from "../src/domain/outbox-handler.js";
import * as outboxHandler from "../src/domain/outbox-handler.js";
import { STANDBY_WAKE_HELD_TAG } from "../src/domain/standby-send.js";
import { nodesRoutes } from "../src/routes/sessions.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { DeliveryGuardError } from "../src/domain/seat-delivery-guard.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

// After a failed wake (a live case): the seat's old pane is dead and its kept messages wait. None is lost into
// that pane, they go in send order, and the person's `rig launch` resumes the seat in its own pane.
const SEAT = "worker@team";
const OLD = { nodeId: "worker", session: SEAT, occupant: "old-occupant", pane: "%1" };
const NEW = { nodeId: "worker", session: SEAT, occupant: "new-occupant", pane: "%2" };

describe("kept messages after a failed wake", () => {
  let db: Database.Database;
  let bus: EventBus;
  let outbox: OutboxHandler;
  let queue: QueueRepository;
  let typed: string[];
  let target: typeof OLD | typeof NEW | null;
  let live: boolean | null;
  let refuseOnce: Set<string>;
  let underLease: (() => void | Promise<void>) | undefined;

  function recordReap() {
    db.transaction(() => bus.persistWithinTransaction({ type: "session.stopped", rigId: "rig", nodeId: "worker", sessionName: SEAT,
      sessionId: "session-worker", reason: "idle_reap", operator: "daemon:seat-reaper", standbyPane: "$7|4242|1700000000|%1" } as never))();
  }
  /** The seat running again (a launch that worked): a new session row, its pane %2, live. */
  function recovered() {
    db.prepare("INSERT INTO sessions (id,node_id,session_name,status,origin,startup_status,resume_token,resume_type,created_at) VALUES ('session-woken','worker',?,'running','launched','ready','conv-1','claude_id','2026-11-29T01:00:00Z')").run(SEAT);
    target = NEW; live = true;
  }
  function keep(id: string, body: string, at: string) {
    outbox.retain({ outboxId: id, senderSession: "lead@team", destinationSession: SEAT, body, tags: [STANDBY_WAKE_HELD_TAG] }, OLD, false,
      { coalesce: false });
    db.prepare("UPDATE outbox_entries SET ts_dispatched = ? WHERE outbox_id = ?").run(at, id);
  }
  const states = () => (db.prepare("SELECT outbox_id, delivery_state FROM outbox_entries ORDER BY ts_dispatched").all() as Array<{ outbox_id: string; delivery_state: string }>)
    .map(r => `${r.outbox_id}:${r.delivery_state}`);

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    bus = new EventBus(db);
    outbox = new OutboxHandler(db);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig', 'team')").run();
    db.prepare("INSERT INTO nodes (id,rig_id,logical_id,runtime,cwd) VALUES ('worker','rig','worker','claude-code','/tmp')").run();
    db.prepare("INSERT INTO sessions (id,node_id,session_name,status,intentionally_stopped,origin,resume_token,resume_type,created_at) VALUES ('session-worker','worker',?,'exited',1,'launched','conv-1','claude_id','2026-11-29T00:00:00Z')").run(SEAT);
    db.prepare("INSERT INTO bindings (id,node_id,attachment_type,tmux_session,tmux_pane) VALUES ('binding-worker','worker','tmux',?,'%1')").run(SEAT);
    recordReap();
    typed = []; target = OLD; live = false; refuseOnce = new Set(); underLease = undefined;
    queue = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    queue.attachOutbox(outbox);
    // The guarded transport, as it answers: a message bound to another occupant than the seat's target isn't written
    // (guard_target_changed, no input phase); otherwise it's typed into the target's pane.
    queue.attachTransport({
      deliveryTarget: () => target,
      deliveryTargetLive: async () => live,
      send: async (_session: string, text: string, opts: Record<string, unknown>) => {
        // The delivery lease: whatever finishes while the send waits for it (a stop, say) happens here. Then the retry's
        // own admission reads, under the lease, as the transport runs them.
        await underLease?.();
        const notAdmitted = { ok: false, sessionName: SEAT, sent: false, inputPhase: "not_reached", reason: HELD_RETRY_NOT_ADMITTED };
        if (opts.retryAdmission && !(opts.retryAdmission as () => boolean)()) return notAdmitted;
        if (opts.retryAdmissionAsync && !await (opts.retryAdmissionAsync as () => Promise<boolean>)()) return notAdmitted;
        const id = (opts.committedOutboxIds as string[])[0]!;
        const entry = outbox.getById(id)!;
        if (refuseOnce.delete(id) || JSON.stringify(entry.guardBinding) !== JSON.stringify(target)) {
          return { ok: false, sessionName: SEAT, sent: false, reason: "guard_target_changed", error: "Committed wake recipient identity changed; no input written." };
        }
        typed.push(`${text}@${target!.pane}`);
        outbox.finalizeDelivery(id, "delivered");
        return { ok: true, sessionName: SEAT, sent: true, verified: true, outcome: "delivered" };
      },
    } as never);
  });
  afterEach(() => db.close());

  it("1: the pass never types a kept message into a dead pane: it stays kept", async () => {
    keep("w1", "W1", "2026-11-29T00:10:00.000Z");
    // The failed wake: the seat isn't on standby any more as the pass sees it (the launch's records moved), its target is
    // the old occupant's pane, and that pane is dead.
    db.prepare("INSERT INTO sessions (id,node_id,session_name,status,origin,startup_status,created_at) VALUES ('session-failed','worker',?,'exited','launched','failed','2026-11-29T00:30:00Z')").run(SEAT);
    await queue.deliverStandbyKeptMessages(SEAT);
    expect(typed).toEqual([]);
    expect(states()).toEqual(["w1:retained"]);
  });

  it("2: a kept message that comes back not delivered holds every later one behind it", async () => {
    keep("w1", "W1", "2026-11-29T00:10:00.000Z");
    keep("w2", "W2", "2026-11-29T00:20:00.000Z");
    recovered();
    refuseOnce.add("w1");   // the seat's target changes under the first send
    await queue.deliverStandbyKeptMessages(SEAT);
    expect(typed).toEqual([]);
    expect(states()).toEqual(["w1:retained", "w2:retained"]);
  });

  it("4: after recovery they're typed in send order, W1 before W3, each once", async () => {
    keep("w1", "W1", "2026-11-29T00:10:00.000Z");
    keep("w3", "W3", "2026-11-29T00:35:00.000Z");
    recovered();
    refuseOnce.add("w1");
    await queue.deliverStandbyKeptMessages(SEAT);   // the first pass after the launch: W1 doesn't go, and W3 waits
    await queue.deliverStandbyKeptMessages(SEAT);   // the next pass
    expect(typed).toEqual(["W1@%2", "W3@%2"]);
    expect(states()).toEqual(["w1:delivered", "w3:delivered"]);
    await queue.deliverStandbyKeptMessages(SEAT);
    expect(typed).toHaveLength(2);
  });
});

describe("kept messages and a stop that finishes while the send waits for its lease", () => {
  it("5: the pass sees a live pane, a stop finishes before the lease is free: nothing is written and both stay kept", async () => {
    const db = cloneAllMigrationsTestDb();
    const bus = new EventBus(db); const outbox = new OutboxHandler(db);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig', 'team')").run();
    db.prepare("INSERT INTO nodes (id,rig_id,logical_id,runtime,cwd) VALUES ('worker','rig','worker','claude-code','/tmp')").run();
    db.prepare("INSERT INTO sessions (id,node_id,session_name,status,origin,startup_status,resume_token,resume_type,created_at) VALUES ('session-worker','worker',?,'running','launched','ready','conv-1','claude_id','2026-11-29T00:00:00Z')").run(SEAT);
    db.prepare("INSERT INTO bindings (id,node_id,attachment_type,tmux_session,tmux_pane) VALUES ('binding-worker','worker','tmux',?,'%1')").run(SEAT);
    for (const [id, at] of [["w1", "2026-11-29T00:10:00.000Z"], ["w2", "2026-11-29T00:20:00.000Z"]] as const) {
      outbox.retain({ outboxId: id, senderSession: "lead@team", destinationSession: SEAT, body: id, tags: [STANDBY_WAKE_HELD_TAG] }, OLD, false, { coalesce: false });
      db.prepare("UPDATE outbox_entries SET ts_dispatched = ? WHERE outbox_id = ?").run(at, id);
    }
    let live = true; const typed: string[] = [];
    const queue = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    queue.attachOutbox(outbox);
    queue.attachTransport({ deliveryTarget: () => OLD, deliveryTargetLive: async () => live,
      send: async (_session: string, text: string, opts: Record<string, unknown>) => {
        // The reaper held the lease: its standby stop of the same pane finishes now, the binding kept.
        db.prepare("UPDATE sessions SET status = 'exited', intentionally_stopped = 1 WHERE id = 'session-worker'").run();
        db.transaction(() => bus.persistWithinTransaction({ type: "session.stopped", rigId: "rig", nodeId: "worker", sessionName: SEAT,
          sessionId: "session-worker", reason: "idle_reap", operator: "daemon:seat-reaper", standbyPane: "$7|4242|1700000000|%1" } as never))();
        live = false;
        const notAdmitted = { ok: false, sessionName: SEAT, sent: false, inputPhase: "not_reached", reason: HELD_RETRY_NOT_ADMITTED };
        if (opts.retryAdmission && !(opts.retryAdmission as () => boolean)()) return notAdmitted;
        if (opts.retryAdmissionAsync && !await (opts.retryAdmissionAsync as () => Promise<boolean>)()) return notAdmitted;
        typed.push(text); outbox.finalizeDelivery((opts.committedOutboxIds as string[])[0]!, "delivered");
        return { ok: true, sessionName: SEAT, sent: true, verified: true, outcome: "delivered" };
      } } as never);
    await queue.deliverStandbyKeptMessages(SEAT);
    expect(typed).toEqual([]);
    expect((db.prepare("SELECT outbox_id, delivery_state FROM outbox_entries ORDER BY ts_dispatched").all() as Array<{ outbox_id: string; delivery_state: string }>)
      .map(r => `${r.outbox_id}:${r.delivery_state}`)).toEqual(["w1:retained", "w2:retained"]);
    db.close();
  });
});

describe("the transport's read of whether a seat's pane is live", () => {
  const live = (panes: Map<string, { pid: number | null; command: string | null; dead?: boolean }> | null, deadByItsOwnRead: boolean, target: unknown = OLD) =>
    SessionTransport.prototype.deliveryTargetLive.call({ deliveryTarget: () => target,
      tmuxAdapter: { readAllPaneProcesses: async () => panes, isPaneDead: async () => deadByItsOwnRead } } as never, SEAT);
  it("6: reads every pane in one listing: live, dead or gone", async () => {
    expect(await live(new Map([["%1", { pid: 1, command: "claude", dead: false }]]), true)).toBe(true);
    expect(await live(new Map([["%1", { pid: 1, command: "claude", dead: true }]]), false)).toBe(false);
    expect(await live(new Map(), false)).toBe(false);
    expect(await live(new Map(), false, null)).toBe(false);
  });
  it("6b: with no listing (psmux has none; or tmux didn't answer), reads the pane itself: dead is held, anything else goes on to the send", async () => {
    expect(await live(null, true)).toBe(false);
    expect(await live(null, false)).toBe(true);
  });
});

describe("rig launch of a seat whose wake failed", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    const bus = new EventBus(db);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig', 'team')").run();
    db.prepare("INSERT INTO nodes (id,rig_id,logical_id,runtime,cwd) VALUES ('worker','rig','work.worker','claude-code','/tmp')").run();
    db.prepare("INSERT INTO sessions (id,node_id,session_name,status,intentionally_stopped,origin,resume_token,resume_type,created_at) VALUES ('session-worker','worker',?,'exited',1,'launched','conv-1','claude_id','2026-11-29T00:00:00Z')").run(SEAT);
    db.prepare("INSERT INTO bindings (id,node_id,attachment_type,tmux_session,tmux_pane) VALUES ('binding-worker','worker','tmux',?,'%1')").run(SEAT);
    db.transaction(() => bus.persistWithinTransaction({ type: "session.stopped", rigId: "rig", nodeId: "worker", sessionName: SEAT,
      sessionId: "session-worker", reason: "idle_reap", operator: "daemon:seat-reaper", standbyPane: "$7|4242|1700000000|%1" } as never))();
  });
  afterEach(() => db.close());

  /** The process table, as the route reads it for the kept server's end: the server the stop recorded ($7|4242|1700000000)
   *  still runs, its pid is gone, or now names a later process; or the table can't be read, or hides that pid. */
  // A day before the recorded start (1700000000, 14 Nov 2023 22:13:20 UTC), whatever the local time zone ps reads in.
  const SERVER_START = "Mon Nov 13 22:13:20 2023";
  const tables = {
    serverRuns: { rows: [{ pid: 4242, ppid: 1, pgid: 4242, tpgid: -1, executableName: "tmux: server", startedAt: SERVER_START, command: "tmux" }], permissionHiddenPids: [] },
    serverGone: { rows: [], permissionHiddenPids: [] },
    pidReused: { rows: [{ pid: 4242, ppid: 1, pgid: 4242, tpgid: -1, executableName: "bash", startedAt: "Sun Dec 31 04:00:00 2026", command: "bash" }], permissionHiddenPids: [] },
    hidden: { rows: [], permissionHiddenPids: [4242] },
    unreadable: null,
  } as const;
  /** `lease`: the lifecycle lease refuses this request before its callback (as the guard does when the seat's occupant
   *  changed while it waited), or the standby restore throws after admission. */
  async function launchWith(kept: "present" | "absent" | "transport_unavailable" | "throws", table: keyof typeof tables = "serverRuns",
    lease?: { refuses?: string; restoreThrows?: string }) {
    const launches: Array<Record<string, unknown>> = [];
    const leased: string[][] = [];
    const probed: string[] = [];
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("rigRepo" as never, { db, getRig: () => ({ rig: { id: "rig", name: "team" }, nodes: [{ id: "worker", logicalId: "work.worker", podId: "pod-work" }] }) } as never);
      c.set("tmuxAdapter" as never, { deliveryGuard: { lifecycle: async <T>(ids: string[], fn: () => Promise<T>) => {
          leased.push(ids);
          if (lease?.refuses) throw new DeliveryGuardError(lease.refuses, "Input target/occupant changed; no input written.");
          return fn();
        } },
        probeSession: async (name: string) => { probed.push(name); if (kept === "throws") throw new Error("tmux failed"); return kept === "transport_unavailable" ? { state: kept, cause: "no server" } : { state: kept }; } } as never);
      c.set("restoreOrchestrator" as never, { launchSingleNode: vi.fn(async (_rig: string, logicalId: string, opts: Record<string, unknown>) => {
        launches.push(opts);
        if (lease?.restoreThrows) throw new DeliveryGuardError(lease.restoreThrows, "The restore's own guard refused.");
        return { ok: true, launched: [{ nodeId: "worker", logicalId, status: "resumed" }], alreadyRunning: [], failedTargets: [], unmatchedIds: [] };
      }) } as never);
      c.set("podInstantiator" as never, { launchFirstMaterializedNode: async () => undefined } as never);
      c.set("processCensus" as never, (async () => tables[table]) as never);
      await next();
    });
    app.route("/api/rigs/:rigId/nodes", nodesRoutes);
    const response = await app.request("/api/rigs/rig/nodes/work.worker/launch", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    const body = await response.json().catch(() => null) as { code?: string } | null;
    return { status: response.status, launches, leased, probed, body };
  }

  it("3: resumes it in its own kept pane, as the wake does, rather than colliding with that session", async () => {
    const { status, launches, leased } = await launchWith("present");
    expect(status).toBe(201);
    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({ expectedNodeId: "worker", requireCurrentOccupant: true,
      standby: expect.objectContaining({ nodeId: "worker", sessionId: "session-worker", pane: "%1" }) });
    expect(leased).toEqual([["worker"]]);
  });

  it("3b: a reaped seat whose kept session is gone (tmux says so) takes the ordinary launch from its snapshot", async () => {
    const { status, launches, probed } = await launchWith("absent");
    expect(status).toBe(201);
    expect(probed).toEqual([SEAT]);
    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({ expectedNodeId: "worker" });
    expect(launches[0]).not.toHaveProperty("standby");
    expect(launches[0]).not.toHaveProperty("requireCurrentOccupant");
  });

  it.each([["transport_unavailable", "serverRuns"], ["transport_unavailable", "hidden"], ["transport_unavailable", "unreadable"],
    ["throws", "serverGone"]] as const)("3c: a kept session tmux couldn't be asked about (%s, process table: %s) isn't taken for gone: the resume stays", async (kept, table) => {
    const { launches } = await launchWith(kept, table);
    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({ standby: expect.objectContaining({ nodeId: "worker" }) });
  });

  it("3e: a wake that changed the seat's occupant while the launch waited for its lease: standby_changed, and neither launch runs", async () => {
    const { status, body, launches, probed } = await launchWith("present", "serverRuns", { refuses: "guard_target_changed" });
    expect(status).toBe(409);
    expect(body).toMatchObject({ ok: false, code: "standby_changed" });
    expect(probed).toEqual([]);
    expect(launches).toEqual([]);
  });

  it("3f: another refusal of the lease keeps its own answer, and an error after admission isn't taken for a changed standby", async () => {
    const refused = await launchWith("present", "serverRuns", { refuses: "typing_guard_enabled" });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: "typing_guard_enabled" });
    expect(refused.launches).toEqual([]);
    const after = await launchWith("present", "serverRuns", { restoreThrows: "guard_target_changed" });
    expect(after.status).toBe(409);
    expect(after.body).toMatchObject({ code: "guard_target_changed" });
    expect(after.launches).toHaveLength(1);   // the resume itself, once; no ordinary launch after it
  });

  it.each(["serverGone", "pidReused"] as const)("3d: a reaped seat whose tmux server has ended (unreachable, and the process table shows it %s) takes the ordinary launch", async table => {
    const { status, launches } = await launchWith("transport_unavailable", table);
    expect(status).toBe(201);
    expect(launches).toHaveLength(1);
    expect(launches[0]).not.toHaveProperty("standby");
  });
});

describe("what a launch says about messages waiting for the seat", () => {
  it("7: kept messages are counted whether still kept or already being typed, and said to be next to be typed, in the order sent; other held ones keep their line", async () => {
    const db = cloneAllMigrationsTestDb(); const outbox = new OutboxHandler(db);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig', 'team')").run();
    db.prepare("INSERT INTO nodes (id,rig_id,logical_id,runtime,cwd) VALUES ('worker','rig','worker','claude-code','/tmp')").run();
    for (const id of ["w1", "w2", "w3"]) {
      outbox.retain({ outboxId: id, senderSession: "lead@team", destinationSession: SEAT, body: id, tags: [STANDBY_WAKE_HELD_TAG] }, OLD, false, { coalesce: false });
    }
    // The kept-message pass has already taken the first one as the launch is told.
    expect(outbox.reopenHeld("w1")).toBe(true);
    expect(outbox.claimForDelivery("w1")).toBe(true);
    const notice = (outboxHandler as { launchHeldMessagesNotice?: (...args: unknown[]) => string | null }).launchHeldMessagesNotice;
    expect(notice?.(db, "worker", SEAT)).toBe("3 messages kept while this seat slept are next to be typed, in the order sent; any not typed stay kept.");
    outbox.retain({ outboxId: "draft-held", senderSession: "lead@team", destinationSession: SEAT, body: "held" }, OLD, false, { coalesce: false });
    expect(notice?.(db, "worker", SEAT)).toBe("3 messages kept while this seat slept are next to be typed, in the order sent; any not typed stay kept. "
      + `1 held message was kept for this seat and not delivered: read it with rig seat held-messages ${SEAT}.`);
    // A handover or runtime switch replays nothing, so its line is unchanged.
    expect(outboxHandler.heldMessagesNotice(db, "worker", SEAT)).toBe(`3 held messages were kept for this seat and not delivered: read them with rig seat held-messages ${SEAT}.`);
    db.close();
  });
});

describe("what a launch says about one kept message", () => {
  it("7b: one kept message has its own line", async () => {
    const db = cloneAllMigrationsTestDb(); const outbox = new OutboxHandler(db);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig', 'team')").run();
    db.prepare("INSERT INTO nodes (id,rig_id,logical_id,runtime,cwd) VALUES ('worker','rig','worker','claude-code','/tmp')").run();
    outbox.retain({ outboxId: "w1", senderSession: "lead@team", destinationSession: SEAT, body: "w1", tags: [STANDBY_WAKE_HELD_TAG] }, OLD, false, { coalesce: false });
    expect(outboxHandler.launchHeldMessagesNotice(db, "worker", SEAT)).toBe("1 message kept while this seat slept is next to be typed; if it isn't typed, it stays kept.");
    db.close();
  });
});
