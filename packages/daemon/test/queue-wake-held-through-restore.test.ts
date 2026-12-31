// A request that reaches a machine while its team is being restored: the daemon starts with the seats' terminal server
// gone, so a wake for the seat is held (#3315), never sent. The restore starts the server again, which ends the hold, but
// its return can be noticed while the restore is still relaunching the seat, before the seat is bound: that return's
// pass leaves the wake as it is. The relaunched seat is a new occupant. Once it is seen running or idle, the wake goes,
// once, to that occupant. These run through the real SessionTransport and SeatDeliveryGuard, with only tmux stubbed.
import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository, seatPendingWakeCheckSql } from "../src/domain/queue-repository.js";
import { isTmuxBoundSession } from "../src/domain/terminal-server-seats.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const open: Database.Database[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const db of open.splice(0)) db.close(); });

/** A running seat on a terminal server the test takes away and brings back, as a machine restored from a disk snapshot. */
function restoredSeat() {
  const db = cloneAllMigrationsTestDb();
  open.push(db);
  db.exec(`INSERT INTO rigs(id,name) VALUES ('rig','test');
    INSERT INTO nodes(id,rig_id,logical_id,runtime) VALUES ('a','rig','worker','claude-code');
    INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('g1','a',1,'occupant-1','initial');
    INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('ba','a','worker@test','%0');
    INSERT INTO sessions(id,node_id,session_name,status) VALUES ('sa','a','worker@test','running');`);
  const guard = new SeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
  const writes: string[] = [];
  let pane = "";
  const tmux = new TmuxAdapter(async (command) => {
    const line = String(command); writes.push(line);
    const loaded = /load-buffer .* '([^']+)'$/.exec(line);
    if (loaded) pane += readFileSync(loaded[1]!, "utf8");
    return line.includes("capture-pane") ? pane : "";
  });
  tmux.deliveryGuard = guard;
  vi.spyOn(tmux, "probeSession").mockResolvedValue({ state: "present" });
  vi.spyOn(tmux, "getPaneCommand").mockResolvedValue("claude");
  vi.spyOn(tmux, "listPanes").mockImplementation(async (name) => [{ id: guard.target(name).pane! } as never]);
  const transport = new SessionTransport({ db, tmuxAdapter: tmux, rigRepo: new RigRepository(db), sessionRegistry: new SessionRegistry(db), sleep: async () => {} });
  const outbox = new OutboxHandler(db);
  const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, transport, loadHumanRegistry: () => ({ ok: true, entities: [], warnings: [] }) });
  repo.attachOutbox(outbox);
  // The terminal server's hold, as the daemon wires it (terminal-server-seats.ts): a lost server holds its bound seats.
  const server = { gone: false };
  repo.deliveryDrains.attachTerminalHold((session) => server.gone && isTmuxBoundSession(db, session), () => server.gone);
  /** The return's own pass, as the daemon makes it: pending wakes of seats bound to tmux at that moment. */
  const returnPass = () => repo.drainPendingWakeIntents({ eligible: (entry) => entry.deliveryState === "pending" && isTmuxBoundSession(db, entry.destinationSession) });
  /** The restore relaunches the seat: unbound while it starts, then bound again as a new occupant on the new server. */
  const unbind = () => db.exec("UPDATE bindings SET tmux_session = NULL, tmux_pane = NULL WHERE node_id = 'a'");
  const relaunched = () => db.exec(`INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('g2','a',2,'occupant-2','initial');
    UPDATE bindings SET tmux_session = 'worker@test', tmux_pane = '%0' WHERE node_id = 'a';`);
  const intentOf = (qitemId: string) => outbox.getById(`wake-intent-${qitemId}`)!;
  const sends = () => writes.filter((w) => w.includes("paste-buffer")).length;
  return { db, repo, outbox, server, returnPass, unbind, relaunched, intentOf, sends };
}

describe("a request that arrives while its seat is being restored", () => {
  it("is woken once the restored seat is up, even when the server's return was seen before the seat was bound", async () => {
    const f = restoredSeat();
    f.server.gone = true;
    const item = await f.repo.create({ sourceSession: "daemon@kernel", destinationSession: "worker@test", body: "A request from the network." });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Held: nothing sent, nothing recorded, the wake still owed.
    expect(f.intentOf(item.qitemId).deliveryState).toBe("pending");
    expect(f.repo.getById(item.qitemId)!.lastNudgeResult).toBeNull();
    expect(f.sends()).toBe(0);

    // The restore starts the server again while it relaunches the seat: the return's pass finds the seat unbound.
    f.unbind();
    f.server.gone = false;
    await f.returnPass();
    expect(f.intentOf(item.qitemId).deliveryState).toBe("pending");
    expect(f.sends()).toBe(0);

    // The restored seat is a new occupant, and it's seen idle: its wake goes, once, to that occupant.
    f.relaunched();
    await f.repo.retryUnroutableWakesOnReachable("worker@test", "idle");
    expect(f.sends()).toBe(1);
    expect(f.intentOf(item.qitemId).deliveryState).toBe("delivered");
    expect(f.intentOf(item.qitemId).guardBinding).toEqual({ nodeId: "a", session: "worker@test", pane: "%0", occupant: "occupant-2" });
    expect(f.repo.getById(item.qitemId)!.lastNudgeResult).not.toMatch(/identity changed/);

    // Later activity sends nothing more.
    await f.repo.retryUnroutableWakesOnReachable("worker@test", "running");
    await f.returnPass();
    expect(f.sends()).toBe(1);
  });

  it("a wake still held by the lost server isn't sent when the seat reads idle; it goes on the server's return", async () => {
    const f = restoredSeat();
    f.server.gone = true;
    const item = await f.repo.create({ sourceSession: "daemon@kernel", destinationSession: "worker@test", body: "A request." });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await f.repo.retryUnroutableWakesOnReachable("worker@test", "idle");
    expect(f.sends()).toBe(0);
    expect(f.intentOf(item.qitemId).deliveryState).toBe("pending");
    // The relaunch happened and the return is seen afterwards: the return's pass sends it to the new occupant.
    f.relaunched();
    f.server.gone = false;
    await f.returnPass();
    expect(f.sends()).toBe(1);
    expect(f.intentOf(item.qitemId).deliveryState).toBe("delivered");
  });

  it("a wake that was sent before isn't sent again when the relaunched seat reads idle", async () => {
    const f = restoredSeat();
    const sent = await f.repo.create({ sourceSession: "daemon@kernel", destinationSession: "worker@test", body: "Sent while the seat was up." });
    await vi.waitFor(() => expect(f.intentOf(sent.qitemId).deliveryState).toBe("delivered"));
    expect(f.sends()).toBe(1);
    f.relaunched();
    await f.repo.retryUnroutableWakesOnReachable("worker@test", "idle");
    expect(f.sends()).toBe(1);
  });
});

// The check a running or idle reading runs is cheap on a busy machine only while SQLite reads the seat's own pending rows
// first; left to choose, it walks every pending outbox entry through the delivery-state index. The scoped drain it starts
// reads only that seat's rows too.
describe("the reachable seat's check and drain read only that seat's rows", () => {
  const plan = (db: Database.Database, sql: string, ...params: unknown[]) =>
    (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>).map((r) => r.detail);

  it("the check reads the seat's pending rows through their destination index, then each row's wake", () => {
    const db = cloneAllMigrationsTestDb();
    open.push(db);
    const steps = plan(db, seatPendingWakeCheckSql(2), "worker@test", "worker@rig", 12, "wake-intent-");
    expect(steps[0]).toMatch(/^SEARCH q USING (COVERING )?INDEX idx_queue_items_destination_state \(destination_session=\? AND state=\?\)/);
    expect(steps.some((s) => /^SCAN o\b/.test(s)), "never a walk of the outbox").toBe(false);
  });

  it("a scoped drain reads only this seat's rows: it sends this seat's never-sent wake and leaves another seat's wake as it is", async () => {
    const f = restoredSeat();
    f.db.exec(`INSERT INTO nodes(id,rig_id,logical_id,runtime) VALUES ('b','rig','other','claude-code');
      INSERT INTO sessions(id,node_id,session_name,status) VALUES ('sb','b','other@test','running');`);
    f.server.gone = true;
    const mine = await f.repo.create({ sourceSession: "daemon@kernel", destinationSession: "worker@test", body: "Mine." });
    const theirs = await f.repo.create({ sourceSession: "daemon@kernel", destinationSession: "other@test", body: "Theirs." });
    await new Promise((resolve) => setTimeout(resolve, 20));
    f.server.gone = false;
    // The other seat has no terminal binding, so its own wake was already tried at its create; whatever it is now, this
    // seat's drain leaves it as it is.
    const before = f.intentOf(theirs.qitemId);
    const drain = vi.spyOn(f.repo, "drainPendingWakeIntents");
    await f.repo.retryUnroutableWakesOnReachable("worker@test", "idle");
    expect(drain.mock.calls[0]?.[0]?.destinations).toContain("worker@test");
    expect(f.intentOf(mine.qitemId).deliveryState).toBe("delivered");
    expect(f.intentOf(theirs.qitemId)).toEqual(before);
  });

  // A pane-bound wake that carries its own expected identity is never re-bound, even while it's pending.
  it("control: a pending wake with an explicit expected identity keeps its binding when the seat is relaunched", async () => {
    const f = restoredSeat();
    f.server.gone = true;
    const item = await f.repo.create({ sourceSession: "daemon@kernel", destinationSession: "worker@test", body: "Pinned." });
    await new Promise((resolve) => setTimeout(resolve, 20));
    f.db.prepare("UPDATE outbox_entries SET guard_delivery = ? WHERE outbox_id = ?").run(
      JSON.stringify({ expectedIdentity: { nodeId: "a", sessionName: "worker@test", runtime: "claude-code", nativeId: "conversation-1" } }),
      `wake-intent-${item.qitemId}`);
    const bound = f.intentOf(item.qitemId).guardBinding;
    f.relaunched();
    f.server.gone = false;
    await f.repo.retryUnroutableWakesOnReachable("worker@test", "idle");
    expect(f.intentOf(item.qitemId).guardBinding).toEqual(bound);
    expect(f.intentOf(item.qitemId).deliveryState).not.toBe("delivered");
  });
});
