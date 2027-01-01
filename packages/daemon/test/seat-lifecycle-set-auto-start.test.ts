// #5069: rig seat set-auto-start changes one seat's saved cold_start or keep_alive with a reason and launches nothing,
// and the seat's status says why queued work would or wouldn't start it. Everything is asked through the routes, and the
// answers are compared with what the real cold starter, queue and keep_alive supervisor then do.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { Reconciler } from "../src/domain/reconciler.js";
import { KeepAliveSupervisor } from "../src/domain/keep-alive-supervisor.js";
import { SeatColdStarter, type SeatColdStartDeps } from "../src/domain/seat-cold-start.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { ProcessTableRow } from "../src/domain/process-table.js";
import type { RigSpec } from "../src/domain/types.js";
import { seatRoutes } from "../src/routes/seat.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { createTestApp } from "./helpers/test-app.js";

type Answer = { status: number; body: Record<string, any> };
type SeatOptions = { runtime?: string; member?: boolean; pod?: boolean; recipe?: boolean };
type State = "running" | "exited" | "detached" | "pending" | "failed";

const STARTED = "2026-11-11T22:00:00.000Z";
const NEXT = "Saved for this seat's next launch; nothing was started. Until then the daemon doesn't bring the seat back if it falls.";
const OFF = "Saved on the seat. The daemon no longer brings it back if it falls.";
const SPEC_AGAIN = "A launch from the rig spec sets it again from the spec.";
const shell: ProcessTableRow = { pid: 100, ppid: 1, pgid: 100, tpgid: 100, executableName: "bash", command: "-bash", startedAt: "Wed Nov 11 22:00:00 2026" };

describe("rig seat set-auto-start and what status says about it (#5069)", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let snapshots: SnapshotRepository;
  let sessions: SessionRegistry;
  let eventBus: EventBus;
  let queue: QueueRepository;
  let guard: SeatDeliveryGuard;
  let tmux: TmuxAdapter;
  let app: Hono;
  let rigId: string;
  /** Session name -> what tmux says; anything unnamed is absent. */
  let live: Map<string, "present" | "unavailable">;
  let paneCommand: string;
  let paneRows: ProcessTableRow[];
  let tmuxCalls: string[];
  let launches: string[];
  let panes: number;

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    rigRepo = new RigRepository(db);
    snapshots = new SnapshotRepository(db);
    sessions = new SessionRegistry(db);
    eventBus = new EventBus(db);
    queue = new QueueRepository(db, eventBus, { validateRig: () => true });
    guard = new SeatDeliveryGuard(db, (target) => resolveGuardTarget(db, target));
    live = new Map();
    paneCommand = "claude";
    paneRows = [shell];
    tmuxCalls = [];
    launches = [];
    panes = 0;
    tmux = {
      deliveryGuard: guard,
      probeSession: async (name: string) => {
        tmuxCalls.push("probeSession");
        const state = live.get(name) ?? "absent";
        return state === "unavailable" ? { state: "transport_unavailable", cause: "socket is gone" } : { state };
      },
      getPaneCommand: async () => { tmuxCalls.push("getPaneCommand"); return paneCommand; },
      getPanePid: async () => { tmuxCalls.push("getPanePid"); return 100; },
    } as unknown as TmuxAdapter;
    rigId = rigRepo.createRig("fleet").id;
    snapshots.createSnapshot(rigId, "manual", {
      rig: { id: rigId, name: "fleet", createdAt: STARTED, updatedAt: STARTED },
      nodes: [], edges: [], sessions: [], checkpoints: {},
    });
    app = new Hono();
    app.use("*", async (c, next) => {
      const values: Record<string, unknown> = { rigRepo, sessionRegistry: sessions, eventBus, queueRepo: queue, tmuxAdapter: tmux };
      for (const [key, value] of Object.entries(values)) c.set(key as never, value as never);
      await next();
    });
    app.route("/api/seat", seatRoutes);
  });
  afterEach(() => db.close());

  function recipe(pod: string, id: string, runtime: string, options: SeatOptions) {
    const rigSpec = { version: "0.2", name: "fleet", edges: [], pods: [{ id: pod, label: pod, edges: [],
      ...(options.pod === undefined ? {} : { coldStart: options.pod }),
      members: [{ id, agentRef: "local:agents/x", profile: "default", runtime, cwd: ".",
        ...(options.member === undefined ? {} : { coldStart: options.member }) }] }] } as unknown as RigSpec;
    return { version: 1 as const, rigRoot: "/specs", rigSpec };
  }

  function seat(logicalId: string, options: SeatOptions = {}) {
    const [pod, id] = logicalId.split(".") as [string, string];
    const runtime = options.runtime ?? "claude-code";
    const node = rigRepo.addNode(rigId, logicalId, { runtime, cwd: "/project",
      ...(options.recipe === false ? {} : { launchRecipe: recipe(pod, id, runtime, options) }) });
    return { id: node.id, logicalId, address: `${pod}-${id}@fleet` };
  }
  type Seat = ReturnType<typeof seat>;

  function session(target: Seat, status: State, startup: "ready" | "pending" | "failed" = "ready") {
    const made = sessions.registerSession(target.id, target.address);
    sessions.updateStatus(made.id, status as never);
    sessions.updateStartupStatus(made.id, startup);
    sessions.updateBinding(target.id, { attachmentType: "tmux", tmuxSession: target.address, tmuxPane: `%${++panes}` });
    db.prepare("UPDATE sessions SET created_at = ? WHERE id = ?").run(STARTED, made.id);
    return made.id;
  }
  const running = (target: Seat) => { const id = session(target, "running"); live.set(target.address, "present"); return id; };

  function stop(target: Seat, sessionId: string, operator: string, reason: string, extra: Record<string, unknown> = {}) {
    sessions.markIntentionallyStopped(sessionId);
    eventBus.emit({ type: "session.stopped", rigId, nodeId: target.id, sessionName: target.address, sessionId, operator, reason, ...extra } as never);
  }

  /** A seat the idle reaper put to sleep: its pane stays, and queued work wakes it whatever cold_start says. */
  function asleep(target: Seat) {
    const id = session(target, "exited");
    const pane = (db.prepare("SELECT tmux_pane AS pane FROM bindings WHERE node_id = ?").get(target.id) as { pane: string }).pane;
    stop(target, id, "daemon:seat-reaper", "idle_reap", { standbyPane: `$1|100|200|${pane}` });
    return id;
  }

  const answer = async (response: Response): Promise<Answer> =>
    ({ status: response.status, body: await response.json().catch(() => ({})) as Record<string, any> });
  const set = async (seatRef: string, body: Record<string, unknown>) => answer(await app.request(`/api/seat/set-auto-start/${encodeURIComponent(seatRef)}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason: "changed my mind", operator: "lead@fleet", ...body }) }));
  const autoStart = async (target: Seat) => (await answer(await app.request(`/api/seat/status/${encodeURIComponent(target.address)}`))).body["autoStart"];
  const coldStart = async (target: Seat) => (await autoStart(target))?.coldStart;

  const events = () => (db.prepare("SELECT payload FROM events WHERE type = 'node.auto_start_changed' ORDER BY seq").all() as Array<{ payload: string }>)
    .map((row) => JSON.parse(row.payload) as Record<string, unknown>);
  const keepColumn = (target: Seat) => !!(db.prepare("SELECT keep_alive FROM nodes WHERE id = ?").get(target.id) as { keep_alive: number | null }).keep_alive;
  const saved = (target: Seat) => {
    const pod = rigRepo.getNodeLaunchRecipe(target.id)!.rigSpec.pods[0]!;
    return { member: pod.members[0]!.coldStart, pod: pod.coldStart, keepAlive: pod.members[0]!.keepAlive };
  };
  const dump = () => Object.fromEntries((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
    .map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]));

  function starter(beforeProbe?: () => Promise<void>, launch?: SeatColdStartDeps["launchSingleNode"]) {
    const logs: string[] = [];
    const cold = new SeatColdStarter({ db, deliveryGuard: guard,
      launchSingleNode: launch ?? (async (_rig, logicalId) => { launches.push(logicalId); return { ok: true, launched: [{ logicalId, status: "resumed" }] }; }),
      probeSession: async (name) => { await beforeProbe?.(); return tmux.probeSession(name); },
      getNodeLaunchRecipe: (nodeId) => rigRepo.getNodeLaunchRecipe(nodeId), log: (line) => logs.push(line) });
    return { cold, logs };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 25));

  /** Queue real work for the seat, as a sender does; the queue asks the cold starter when nothing can hear it. */
  async function queueWork(target: Seat, launch?: SeatColdStartDeps["launchSingleNode"]) {
    const { cold, logs } = starter(undefined, launch);
    queue.attachWakeWithoutReceiverNotifier((destination, pass) => cold.notify(destination, pass));
    await queue.create({ sourceSession: "src-a@fleet", destinationSession: target.address, body: "work", nudge: false });
    queue.wakeReceiverFor(target.address);
    await settle();
    return logs.join("\n");
  }

  /** A rig that is up: one other seat of it is running. */
  const peer = () => { const other = seat("dev.peer"); running(other); return other; };

  describe("saving", () => {
    it("1: saves the member's cold_start, leaves the pod's, records one event, and touches no process", async () => {
      const target = seat("dev.impl", { pod: false });

      const result = await set(target.address, { coldStart: true });

      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ ok: true, changed: true, coldStart: { from: null, to: true },
        notes: ["Saved on the seat. Queued work reads it from now on, and work already queued for this seat may start it."] });
      expect(saved(target)).toMatchObject({ member: true, pod: false });
      expect(events()).toEqual([expect.objectContaining({ rigId, nodeId: target.id, logicalId: "dev.impl",
        coldStart: { from: null, to: true }, reason: "changed my mind", operator: "lead@fleet" })]);
      expect(events()[0]).not.toHaveProperty("keepAlive");
      expect(tmuxCalls).toEqual([]);
      expect(launches).toEqual([]);
    });

    it("2: off on one seat of a pod that has it on stops that seat's cold start and not its sibling's", async () => {
      const target = seat("dev.impl", { pod: true });
      const sibling = seat("dev.other", { pod: true });
      peer();

      expect((await set(target.address, { coldStart: false })).body["notes"]).toEqual(["Saved on the seat. Queued work no longer starts it."]);
      await queueWork(target);
      await queueWork(sibling);

      expect(launches).toEqual(["dev.other"]);
    });

    it("3: on, then queued work for the down seat, starts it with no restart in between", async () => {
      const target = seat("dev.impl");
      peer();
      await queueWork(target);
      expect(launches).toEqual([]);

      await set(target.address, { coldStart: true });
      db.exec("DELETE FROM seat_cold_starts");
      await queueWork(target);

      expect(launches).toEqual(["dev.impl"]);
    });

    it("4: saves keep_alive on the seat and in its recipe, both ways", async () => {
      const target = seat("dev.impl");

      expect((await set(target.address, { keepAlive: true })).body).toMatchObject({ changed: true, keepAlive: { from: false, to: true } });
      expect([keepColumn(target), saved(target).keepAlive]).toEqual([true, true]);

      const off = await set(target.address, { keepAlive: false });
      expect(off.body["notes"]).toEqual([OFF, SPEC_AGAIN]);
      expect([keepColumn(target), saved(target).keepAlive]).toEqual([false, false]);
    });

    it("6: saves neither value when one can't be saved", async () => {
      const target = seat("dev.impl", { recipe: false });

      const result = await set(target.address, { coldStart: true, keepAlive: true });

      expect(result.status).toBe(409);
      expect(result.body).toMatchObject({ code: "saved_input_missing",
        message: "This seat has no saved launch settings, so cold_start can't be set on it; nothing was saved." });
      expect(keepColumn(target)).toBe(false);
      expect(events()).toEqual([]);
    });

    it("6: saves both values with one event when both can be saved", async () => {
      const target = seat("dev.impl");

      expect((await set(target.address, { coldStart: true, keepAlive: true })).status).toBe(200);

      expect(events()).toEqual([expect.objectContaining({ coldStart: { from: null, to: true }, keepAlive: { from: false, to: true } })]);
    });

    it("7: a terminal seat with no recipe takes keep_alive and refuses cold_start", async () => {
      const target = seat("dev.server", { runtime: "terminal", recipe: false });

      expect((await set(target.address, { keepAlive: true })).body).toMatchObject({ ok: true, changed: true, keepAlive: { from: false, to: true } });
      expect(keepColumn(target)).toBe(true);
      expect((await set(target.address, { coldStart: true })).body).toMatchObject({ code: "saved_input_missing" });
    });

    it("says an export may not carry keep_alive when the recipe doesn't hold the member", async () => {
      const target = seat("dev.impl", { recipe: false });

      expect((await set(target.address, { keepAlive: true })).body["notes"]).toContain("rig export may not carry it for this seat.");
    });

    it("8: saving what is already saved changes nothing and records nothing", async () => {
      const target = seat("dev.impl", { member: true });

      const result = await set(target.address, { coldStart: true, keepAlive: false });

      expect(result.body).toMatchObject({ ok: true, changed: false, notes: ["Already saved; nothing was changed."] });
      expect(events()).toEqual([]);
    });

    it("8: on under a pod that has it on is still a change, as it then holds without the pod", async () => {
      const target = seat("dev.impl", { pod: true });

      expect((await set(target.address, { coldStart: true })).body).toMatchObject({ changed: true, coldStart: { from: null, to: true } });
    });

    it.each([
      ["no flag", {}, 400],
      ["a value that isn't true or false", { coldStart: "yes" }, 400],
      ["a bad value beside a good one", { coldStart: true, keepAlive: 1 }, 400],
      ["a null value", { keepAlive: null }, 400],
      ["a blank reason", { coldStart: true, reason: "  " }, 400],
    ])("9: refuses %s and saves nothing", async (_name, body, status) => {
      const target = seat("dev.impl");

      const result = await set(target.address, body);

      expect([result.status, result.body["ok"]]).toEqual([status, false]);
      expect([saved(target).member, keepColumn(target), events()]).toEqual([undefined, false, []]);
    });

    it("9: refuses a seat that is missing, ambiguous or in an archived rig", async () => {
      expect((await set("dev-nobody@fleet", { coldStart: true })).body).toMatchObject({ ok: false, code: "seat_not_found" });
      const first = seat("dev.impl");
      const second = rigRepo.createRig("fleet");
      rigRepo.addNode(second.id, "dev.impl", { runtime: "claude-code", cwd: "/project" });
      expect((await set("dev.impl@fleet", { coldStart: true })).body).toMatchObject({ ok: false, code: "seat_ambiguous" });
      rigRepo.deleteRig(second.id);
      rigRepo.archiveRig(rigId);
      expect((await set(first.address, { coldStart: true })).body).toMatchObject({ ok: false, code: "seat_not_found" });
      expect(events()).toEqual([]);
    });

    it("takes the seat by node id too", async () => {
      const target = seat("dev.impl");

      const response = await app.request(`/api/seat/set-auto-start/node/${target.id}`, { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ coldStart: true, reason: "by id" }) });

      expect(response.status).toBe(200);
      expect(events()).toEqual([expect.objectContaining({ operator: null, reason: "by id" })]);
    });
  });

  describe("turning keep_alive on counts from the seat's next launch", () => {
    const held = (target: Seat) => (db.prepare("SELECT keep_alive_held_session_id AS id FROM nodes WHERE id = ?").get(target.id) as { id: string | null }).id;
    const states: Array<[string, (target: Seat) => unknown, SeatOptions?]> = [
      ["a running seat", (t) => running(t)],
      ["a session that ended with no stop", (t) => session(t, "exited")],
      ["one recorded as running whose tmux session is gone", (t) => session(t, "running")],
      ["one whose agent has exited into its shell", (t) => { running(t); paneCommand = "bash"; }],
      ["a Codex seat whose start failed", (t) => { session(t, "running", "failed"); live.set(t.address, "present"); }, { runtime: "codex" }],
      ["a seat still starting", (t) => { session(t, "running", "pending"); live.set(t.address, "present"); }],
      ["a stopped seat", (t) => { stop(t, session(t, "exited"), "lead@fleet", "done for today"); }],
      ["a seat stopped before its first start", (t) => {
        db.prepare("INSERT INTO seat_stops_before_start (node_id, reason, operator) VALUES (?, 'not yet', 'lead@fleet')").run(t.id);
      }],
      ["a sleeping seat", (t) => asleep(t)],
      ["a seat that never had a session", () => {}],
      ["a claimed seat", (t) => { const id = session(t, "exited"); db.prepare("UPDATE sessions SET origin = 'claimed' WHERE id = ?").run(id); }],
      ["a seat attached from outside", (t) => {
        session(t, "exited");
        sessions.updateBinding(t.id, { attachmentType: "external_cli", externalSessionName: "elsewhere" });
      }],
    ];

    let retired: number;
    function supervisor() {
      const launch = vi.fn(async (_rig: string, logicalId: string) => { launches.push(logicalId); return { ok: true, launched: [], alreadyRunning: [] } as never; });
      return new KeepAliveSupervisor({ db, eventBus,
        restoreOrchestrator: { launchSingleNode: launch, retireFailedCodexStartup: async () => { retired++; return false; } },
        reconciler: new Reconciler({ db, sessionRegistry: sessions, eventBus, tmuxAdapter: tmux, readProcesses: async () => [],
          listPaneProcesses: async () => paneRows }), onTickError: (error) => { throw error; } });
    }
    async function ticks() {
      retired = 0;
      const keep = supervisor();
      for (let i = 0; i < 3; i++) await keep.runTickNow();
    }

    it.each(states)("10: saves for %s, reads nothing from tmux, and the supervisor starts nothing", async (_name, arrange, options) => {
      const target = seat("dev.impl", options);
      arrange(target);
      tmuxCalls = [];

      const result = await set(target.address, { keepAlive: true });

      expect(result.body).toMatchObject({ ok: true, notes: [NEXT, SPEC_AGAIN] });
      expect(tmuxCalls).toEqual([]);
      expect(keepColumn(target)).toBe(true);
      await ticks();
      expect([launches, retired]).toEqual([[], 0]);
    });

    it("11: a running seat that falls afterwards stays down, also after a daemon restart", async () => {
      const target = seat("dev.impl");
      running(target);
      await set(target.address, { keepAlive: true });
      live.delete(target.address);

      await ticks();
      await ticks(); // a new supervisor over the same database

      expect(launches).toEqual([]);
    });

    it.each([
      ["registers", (t: Seat) => session(t, "running")],
      ["claims, as a handover and a runtime switch do", (t: Seat) => {
        // As both do: a claimed registration, then recorded as launched.
        const made = sessions.registerClaimedSession(t.id, t.address, "handover");
        db.prepare("UPDATE sessions SET origin = 'launched' WHERE id = ?").run(made.id);
      }],
    ])("11: after a launch that %s a new session, a fall is relaunched, also when true is repeated", async (_name, launchAgain) => {
      const target = seat("dev.impl");
      const first = running(target);
      await set(target.address, { keepAlive: true });
      expect(held(target)).toBe(first);
      expect(await autoStart(target)).toMatchObject({ keepAlive: true, keepAliveFromNextLaunch: true });

      launchAgain(target);
      expect(await autoStart(target)).toMatchObject({ keepAlive: true, keepAliveFromNextLaunch: false });
      expect((await set(target.address, { keepAlive: true })).body).toMatchObject({ changed: false });
      live.delete(target.address);
      await supervisor().runTickNow();

      expect(launches).toEqual(["dev.impl"]);
    });

    it("11: off for a protected seat, and off then on again for the same fallen session, start nothing", async () => {
      const target = seat("dev.impl");
      const id = session(target, "detached");
      await set(target.address, { keepAlive: true });

      await set(target.address, { keepAlive: false });
      expect(held(target)).toBeNull();
      await ticks();
      await set(target.address, { keepAlive: true });
      expect(held(target)).toBe(id);
      await ticks();

      expect(launches).toEqual([]);
    });

    it("11: a value from a spec holds no session back", async () => {
      const target = seat("dev.impl");
      session(target, "detached");
      await set(target.address, { keepAlive: true });

      rigRepo.setNodeKeepAlive(target.id, true);

      expect(held(target)).toBeNull();
      await supervisor().runTickNow();
      expect(launches).toEqual(["dev.impl"]);
    });

    it("refuses on a database that has nowhere to hold the session back", async () => {
      const target = seat("dev.impl");
      db.exec("ALTER TABLE nodes DROP COLUMN keep_alive_held_session_id");

      const result = await set(target.address, { keepAlive: true, coldStart: true });

      expect([result.status, result.body["code"]]).toEqual([500, "auto_start_unavailable"]);
      expect(result.body["message"]).toContain("can't save keep_alive");
      expect([keepColumn(target), saved(target).member, events()]).toEqual([false, undefined, []]);
    });

    it("on a database with nowhere to hold a session back, a spec's value is saved, nothing is held and a fall is relaunched", async () => {
      const target = seat("dev.impl");
      session(target, "detached");
      db.exec("ALTER TABLE nodes DROP COLUMN keep_alive_held_session_id");

      expect(rigRepo.setNodeKeepAlive(target.id, true)).toBe(true);
      expect(await autoStart(target)).toMatchObject({ keepAlive: true, keepAliveFromNextLaunch: false });
      await supervisor().runTickNow();

      expect(launches).toEqual(["dev.impl"]);
    });

    it("says whether there was a seat to save a spec's value on", () => {
      expect([rigRepo.setNodeKeepAlive(seat("dev.impl").id, true), rigRepo.setNodeKeepAlive("no-such-seat", true)]).toEqual([true, false]);
    });
  });

  describe("status says whether queued work would start the seat", () => {
    const ledger = (target: Seat, outcome: string, failures: number, at: string, stopSeq: number | null = null) =>
      db.prepare(`INSERT INTO seat_cold_starts (node_id, last_attempt_at, last_outcome, consecutive_failures, standby_stop_seq)
        VALUES (?, ?, ?, ?, ?)`).run(target.id, at, outcome, failures, stopSeq);
    const stopSeq = () => (db.prepare("SELECT MAX(seq) AS seq FROM events WHERE type = 'session.stopped'").get() as { seq: number }).seq;
    const now = () => new Date().toISOString();

    const protect = (target: Seat) => guard.set(target.id, { mode: "hold" }, "lead@fleet", "typing");

    type Case = {
      name: string;
      options?: SeatOptions;
      arrange: (target: Seat) => unknown;
      eligible: boolean;
      reason: string | null;
      /** No other seat of the rig runs. */
      alone?: boolean;
    };
    const ON = { member: true };
    const cases: Case[] = [
      { name: "down with it on", options: ON, arrange: () => {}, eligible: true, reason: null },
      { name: "a crashed seat", options: ON, arrange: (t) => { session(t, "exited"); }, eligible: true, reason: null },
      { name: "off", arrange: (t) => { session(t, "exited"); }, eligible: false, reason: "no cold_start opt-in for this seat" },
      { name: "not in the rig spec", options: { recipe: false }, arrange: () => {}, eligible: false, reason: "seat is not in the current rig spec" },
      { name: "still running", options: ON, arrange: (t) => { running(t); }, eligible: false,
        reason: "something may still hear this seat, so there is nothing to start" },
      { name: "a terminal seat", options: { runtime: "terminal", member: true }, arrange: (t) => { running(t); }, eligible: false,
        reason: "a terminal seat takes no queued work" },
      { name: "stopped by a person", options: ON, arrange: (t) => { stop(t, session(t, "exited"), "lead@fleet", "done for today"); },
        eligible: false, reason: "seat was stopped intentionally by 'lead@fleet' (done for today)" },
      { name: "stopped before its first start", options: ON, arrange: (t) => {
        db.prepare("INSERT INTO seat_stops_before_start (node_id, reason, operator) VALUES (?, 'not yet', 'lead@fleet')").run(t.id);
      }, eligible: false, reason: "seat was stopped before its first start by 'lead@fleet' (not yet); the work waits until the seat is started explicitly" },
      { name: "a failed start", options: ON, arrange: (t) => {
        session(t, "superseded" as State);
        sessions.clearBinding(t.id); // a rolled-back launch leaves no binding
      }, eligible: false,
        reason: "seat's latest start failed (superseded launch); a failed start is never auto-revived" },
      { name: "tried a moment ago", options: ON, arrange: (t) => { session(t, "exited"); ledger(t, "failed:x", 1, now()); },
        eligible: false, reason: "an attempt was made recently" },
      { name: "failed too often", options: ON, arrange: (t) => { session(t, "exited"); ledger(t, "failed:x", 3, STARTED); },
        eligible: false, reason: "too many consecutive failed attempts" },
      { name: "failed often, then started by a person", options: ON, arrange: (t) => {
        session(t, "exited"); ledger(t, "failed:x", 3, "2026-11-11T00:00:00.000Z");
      }, eligible: true, reason: null },
      { name: "typing protection on", options: ON, arrange: (t) => { session(t, "exited"); return protect(t); },
        eligible: false, reason: "typing protection is on for this seat" },
      { name: "a rig that is down", options: ON, arrange: (t) => { session(t, "exited"); }, alone: true, eligible: false,
        reason: "no other seat of this rig is live (rig down)" },
      { name: "asleep", arrange: (t) => { asleep(t); }, eligible: true, reason: "asleep; queued work wakes it whatever cold_start says" },
      { name: "asleep in a pool", arrange: (t) => {
        asleep(t);
        db.prepare(`INSERT INTO seat_pool_slots (slot_id, model_node_id, slot_number, node_id, phase, phase_changed_at, created_at)
          VALUES ('slot-1', ?, 1, ?, 'live', ?, ?)`).run(seat("dev.model").id, t.id, now(), now());
      }, eligible: false, reason: "it's a seat pool's agent, which is never woken this way" },
      { name: "asleep and gone from the spec", options: { recipe: false }, arrange: (t) => { asleep(t); }, eligible: false,
        reason: "it's no longer in its rig's spec" },
      { name: "asleep and being woken", arrange: (t) => { asleep(t); ledger(t, "launching", 0, now(), stopSeq()); }, eligible: false,
        reason: "a wake is under way for it now" },
      { name: "asleep after a failed wake", arrange: (t) => { asleep(t); ledger(t, "failed:no resume token", 1, now(), stopSeq()); },
        eligible: false, reason: "no resume token" },
      { name: "asleep with typing protection on", arrange: (t) => { asleep(t); return protect(t); }, eligible: false,
        reason: "typing protection is on for this seat" },
      { name: "asleep inside the ledger interval", arrange: (t) => { asleep(t); ledger(t, "failed:other", 1, now()); },
        eligible: false, reason: "an attempt was made recently" },
      { name: "asleep after too many failures", arrange: (t) => { asleep(t); ledger(t, "failed:other", 3, STARTED); },
        eligible: false, reason: "too many consecutive failed attempts" },
    ];

    async function arrange(entry: Case) {
      const target = seat("dev.impl", entry.options ?? {});
      if (!entry.alone) peer();
      await entry.arrange(target);
      return target;
    }

    it.each(cases)("12: $name", async (entry) => {
      const target = await arrange(entry);
      const before = dump();
      tmuxCalls = [];

      const status = await coldStart(target);

      expect(status).toMatchObject({ eligible: entry.eligible });
      if (entry.name === "asleep after a failed wake") expect(status.reason).toContain(entry.reason);
      else expect(status.reason).toBe(entry.reason);
      expect(dump()).toEqual(before);
      expect(tmuxCalls).toEqual([]);
    });

    const NO_SNAPSHOT = () => `this rig has no usable snapshot yet; take one with: rig snapshot ${rigId}`;
    const UNUSABLE = { nodes: [], edges: [], sessions: [], checkpoints: {}, topologyRoster: null };

    it.each(["no", "only an unusable"])("12: with %s snapshot, a down seat isn't eligible and a sleeping one is", async (which) => {
      const down = seat("dev.impl", ON);
      session(down, "exited");
      const sleeping = seat("dev.sleeper");
      asleep(sleeping);
      peer();
      db.prepare("DELETE FROM snapshots WHERE rig_id = ?").run(rigId);
      if (which !== "no") snapshots.createSnapshot(rigId, "manual",
        { rig: { id: rigId, name: "fleet", createdAt: STARTED, updatedAt: STARTED }, ...UNUSABLE } as never);
      const before = dump();
      tmuxCalls = [];

      expect(await coldStart(down)).toMatchObject({ eligible: false, reason: NO_SNAPSHOT() });
      expect(await coldStart(sleeping)).toMatchObject({ eligible: true, reason: "asleep; queued work wakes it whatever cold_start says" });
      expect(dump()).toEqual(before);
      expect(tmuxCalls).toEqual([]);
    });

    it("13: the real launch refuses a rig with no snapshot, and after a snapshot queued work launches the seat through it", async () => {
      const target = seat("dev.impl", ON);
      session(target, "exited");
      peer();
      db.prepare("DELETE FROM snapshots WHERE rig_id = ?").run(rigId);
      const real = createTestApp(db);
      const answers: Array<Awaited<ReturnType<typeof real.restoreOrchestrator.launchSingleNode>>> = [];
      const launch = async () => {
        const result = await real.restoreOrchestrator.launchSingleNode(rigId, "dev.impl", { requireCurrentOccupant: true });
        answers.push(result);
        return result;
      };

      expect(await coldStart(target)).toMatchObject({ eligible: false, reason: NO_SNAPSHOT() });
      expect(await launch()).toMatchObject({ ok: false, code: "no_usable_snapshot" });

      real.snapshotCapture.captureSnapshot(rigId, "manual");
      expect(await coldStart(target)).toMatchObject({ eligible: true, reason: null });
      answers.length = 0;
      await queueWork(target, launch);

      await vi.waitFor(() => expect(answers).toEqual([expect.objectContaining({ ok: true,
        launched: [expect.objectContaining({ logicalId: "dev.impl" })] })]));
    });

    it.each(cases.filter((entry) => !entry.name.startsWith("asleep")))("13: queued work does what status said: $name", async (entry) => {
      const target = await arrange(entry);
      const status = await coldStart(target);
      expect(status?.eligible).toBe(entry.eligible);

      const log = await queueWork(target);

      expect(launches).toEqual(status?.eligible ? ["dev.impl"] : []);
      const saidByColdStart = log.match(/not cold-starting: (.*)/)?.[1];
      // Entries 1 to 4 are silent today: the queue never asks, or cold start says nothing for a seat not opted in.
      if (saidByColdStart && !saidByColdStart.startsWith("typing") && !saidByColdStart.endsWith("_enabled")) {
        expect(saidByColdStart).toBe(status.reason);
      }
    });

    it("12: gives the saved value beside the verdict", async () => {
      const target = seat("dev.impl", { pod: true, member: false });

      expect(await autoStart(target)).toEqual({ keepAlive: false, keepAliveFromNextLaunch: false,
        coldStart: { member: false, pod: true, on: false, eligible: false, reason: "no cold_start opt-in for this seat" } });
    });

    it("12: answers the same by node id", async () => {
      const target = seat("dev.impl", ON);
      peer();

      const response = await app.request(`/api/seat/status/node/${target.id}`);

      expect(((await response.json()) as Record<string, any>)["autoStart"]).toMatchObject({ keepAlive: false, coldStart: { eligible: true } });
    });

    it("12: an address two seats answer to", async () => {
      const target = seat("dev.impl", ON);
      const other = seat("dev.other", ON);
      sessions.updateBinding(other.id, { attachmentType: "tmux", tmuxSession: target.address, tmuxPane: "%9" });

      const response = await app.request(`/api/seat/status/node/${target.id}`);

      expect(((await response.json()) as Record<string, any>)["autoStart"]?.coldStart).toMatchObject({ eligible: false,
        reason: "its address doesn't name exactly one seat of a live rig" });
    });

    it("13: the words for a sleeping seat are the standby wake's own", async () => {
      const target = seat("dev.impl", { recipe: false });
      peer();
      asleep(target);

      expect((await coldStart(target))?.reason).toBe(starter().cold.standbyWakeRefusal(target.address));
    });

    it("14: an unreadable recipe reads unknown for cold_start, and status still answers", async () => {
      const target = seat("dev.impl", ON);
      db.prepare("UPDATE nodes SET launch_recipe_json = '{' WHERE id = ?").run(target.id);

      const response = await app.request(`/api/seat/status/${encodeURIComponent(target.address)}`);

      expect(response.status).toBe(200);
      expect(((await response.json()) as Record<string, any>)["autoStart"]).toEqual({ keepAlive: false, keepAliveFromNextLaunch: false,
        coldStart: { state: "unknown", error: "the seat's saved launch settings can't be read" } });
    });

    it("16: off set between the first check and the launch lease launches nothing", async () => {
      const target = seat("dev.impl", ON);
      peer();
      let turned: Answer | undefined;
      const { cold } = starter(async () => { turned ??= await set(target.address, { coldStart: false }); });

      cold.notify(target.address);
      await settle();

      expect(turned?.status).toBe(200);
      expect(launches).toEqual([]);
    });
  });

  describe("the edges of what is saved and what status reads", () => {
    it("writes the one member the seat is, among other pods and members", async () => {
      const target = seat("dev.impl");
      const saving = recipe("dev", "impl", "claude-code", { pod: false });
      const pods = saving.rigSpec.pods as unknown as Array<Record<string, any>>;
      const member = pods[0]!["members"][0] as Record<string, unknown>;
      pods[0]!["members"] = [{ ...member, id: "other" }, { ...member }];
      pods.unshift({ ...pods[0]!, id: "qa", members: [{ ...member }] });
      db.prepare("UPDATE nodes SET launch_recipe_json = ? WHERE id = ?").run(JSON.stringify(saving), target.id);

      expect((await set(target.address, { coldStart: true })).status).toBe(200);

      expect(rigRepo.getNodeLaunchRecipe(target.id)!.rigSpec.pods.map((pod) => pod.members.map((m) => m.coldStart)))
        .toEqual([[undefined], [undefined, true]]);
      expect(await coldStart(target)).toMatchObject({ member: true, pod: false, on: true });
    });

    it("gives a member's own value over its pod's", async () => {
      const target = seat("dev.impl", { member: true, pod: false });

      expect(await coldStart(target)).toMatchObject({ member: true, pod: false, on: true });
    });

    it.each([
      [{}, "missing_auto_start", "Name what to change"],
      [{ coldStart: "yes" }, "invalid_value", "true or false; nothing was saved"],
    ])("says why %j is refused", async (body, code, words) => {
      const result = await set(seat("dev.impl").address, body);

      expect(result.body).toMatchObject({ code, message: expect.stringContaining(words) });
    });

    it("reads a body that isn't an object as naming nothing", async () => {
      const target = seat("dev.impl");

      for (const body of ["null", "[]", "{"]) {
        const response = await app.request(`/api/seat/set-auto-start/${encodeURIComponent(target.address)}`, { method: "POST", body });
        expect(await answer(response)).toMatchObject({ status: 400, body: { code: "missing_reason" } });
      }
    });

    it.each(["member", "pod"])("refuses cold_start when the recipe holds the %s twice", async (twice) => {
      const target = seat("dev.impl");
      const saving = recipe("dev", "impl", "claude-code", {});
      const pods = saving.rigSpec.pods as unknown as Array<{ members: unknown[] }>;
      if (twice === "member") pods[0]!.members.push(pods[0]!.members[0]);
      else pods.push(pods[0]!);
      db.prepare("UPDATE nodes SET launch_recipe_json = ? WHERE id = ?").run(JSON.stringify(saving), target.id);

      expect((await set(target.address, { coldStart: true })).body).toMatchObject({ code: "saved_input_missing" });
    });

    it.each([{ coldStart: true }, { coldStart: true, keepAlive: false }])("saves %j on a fallen seat, as only turning keep_alive on is refused", async (body) => {
      const target = seat("dev.impl");
      session(target, "exited");

      expect((await set(target.address, body)).body).toMatchObject({ ok: true, changed: true });
    });

    it("ignores a reason or operator that isn't text", async () => {
      const target = seat("dev.impl");

      expect(await set(target.address, { coldStart: true, reason: 5 })).toMatchObject({ status: 400, body: { code: "missing_reason" } });
      expect((await set(target.address, { coldStart: true, operator: 5 })).status).toBe(200);
      expect(events()).toEqual([expect.objectContaining({ operator: null })]);
    });

    it("records the reason trimmed and tells subscribers", async () => {
      const target = seat("dev.impl");
      const seen: string[] = [];
      eventBus.subscribe((event) => { seen.push(event.type); });

      await set(target.address, { coldStart: true, reason: "  tidy up  " });

      expect(events()).toEqual([expect.objectContaining({ reason: "tidy up" })]);
      expect(seen).toContain("node.auto_start_changed");
    });

    it("leaves a fallen seat that already has keep_alive as it is", async () => {
      const target = seat("dev.impl");
      session(target, "exited");
      rigRepo.setNodeKeepAlive(target.id, true);

      expect((await set(target.address, { keepAlive: true })).body).toMatchObject({ ok: true, changed: false });
    });

    it("refuses keep_alive on a database without the column, and status reads it unknown", async () => {
      const target = seat("dev.impl");
      db.exec("ALTER TABLE nodes DROP COLUMN keep_alive");

      const result = await set(target.address, { keepAlive: false, coldStart: true });

      expect(result).toMatchObject({ status: 500, body: { code: "auto_start_unavailable", message: expect.stringContaining("nothing was saved") } });
      expect([saved(target).member, events()]).toEqual([undefined, []]);
      expect((await autoStart(target)).keepAlive).toEqual({ state: "unknown", error: "this database has no saved keep_alive" });
    });

    it("reads cold_start unknown on a daemon with no queue to ask", async () => {
      const target = seat("dev.impl", { member: true });
      queue = undefined as unknown as QueueRepository;

      expect((await autoStart(target)).coldStart).toEqual({ state: "unknown",
        error: "this daemon has no queue to ask whether work would start the seat" });
    });

    it("does not count an archived rig's seat of the same name", async () => {
      const target = seat("dev.impl", { member: true });
      peer();
      const old = rigRepo.createRig("fleet");
      rigRepo.addNode(old.id, "dev.impl", { runtime: "claude-code", cwd: "/project" });
      rigRepo.archiveRig(old.id);

      const response = await app.request(`/api/seat/status/node/${target.id}`);

      expect(((await response.json()) as Record<string, any>)["autoStart"].coldStart).toMatchObject({ eligible: true });
    });

    it.each([
      ["a seat pool's agent", (t: Seat) => db.prepare(`INSERT INTO seat_pool_slots (slot_id, model_node_id, slot_number, node_id, phase,
        phase_changed_at, created_at) VALUES ('slot-1', ?, 1, ?, 'live', 'now', 'now')`).run(seat("dev.model").id, t.id), {}],
      ["a seat gone from its spec", () => {}, { recipe: false }],
    ] as Array<[string, (t: Seat) => unknown, SeatOptions]>)("never wakes %s", async (_name, make, options) => {
      const target = seat("dev.impl", options);
      asleep(target);
      make(target);

      expect(await starter().cold.wakeStandby(target.address, () => true)).toBe(false);
      expect(launches).toEqual([]);
    });

    it("clears a failure count that a newer session answered", () => {
      const target = seat("dev.impl");
      session(target, "exited");
      db.prepare(`INSERT INTO seat_cold_starts (node_id, last_attempt_at, last_outcome, consecutive_failures)
        VALUES (?, '2026-11-11T00:00:00.000Z', 'failed:x', 3)`).run(target.id);

      expect(starter().cold.ledgerRefuses(target.id, new Date())).toBeNull();
      expect(db.prepare("SELECT consecutive_failures AS n FROM seat_cold_starts").get()).toEqual({ n: 0 });
    });
  });
});
