// #2829 slice 1 — the queue-side wiring: a wake send that provably cannot land
// (unroutable destination, or a failed send re-classified by the same positive
// no-receiver rule) fires the cold-start notifier, and the notifier can never
// change the send's own outcome. This is the seam the daemon wires to
// SeatColdStarter; the starter's own gates are covered in seat-cold-start.test.ts.
import { describe, it, expect, vi } from "vitest";
import Database from "better-sqlite3";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler, WAKE_INTENT_PREFIX } from "../src/domain/outbox-handler.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { SeatIdentityStore } from "../src/domain/seat-identity-store.js";

const SEED = `INSERT INTO rigs(id,name) VALUES ('r0','home');
  INSERT INTO nodes(id,rig_id,logical_id,runtime) VALUES ('n0','r0','dev.peer','pi');
  INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('b0','n0','dev-peer@home','%0');
  INSERT INTO sessions(id,node_id,session_name,status) VALUES ('s0','n0','dev-peer@home','running');`;

function repo(notifier: (destination: string) => void): { repo: QueueRepository; notified: string[]; db: Database.Database } {
  const db = cloneAllMigrationsTestDb();
  // Topology presence matters: hasTerminalTransport fail-opens on an empty DB, so
  // seed one unrelated live seat to make the unknown destinations honestly unroutable.
  db.exec(SEED);
  const queue = new QueueRepository(db, new EventBus(db), {});
  queue.attachTransport({} as never); // the unroutable classification never reaches the transport
  const notified: string[] = [];
  queue.attachWakeWithoutReceiverNotifier(destination => { notified.push(destination); notifier(destination); });
  return { repo: queue, notified, db };
}

describe("queue → cold-start notifier wiring (#2829 slice 1)", () => {
  it("a wake to an unroutable destination fires the notifier", async () => {
    const f = repo(() => {});
    await f.repo.maybeNudge("q-missing", "dev.impl@no-such-rig", undefined);
    expect(f.notified).toEqual(["dev.impl@no-such-rig"]);
    f.db.close();
  });

  // #3173 review round 5 (recommended): the ladder, health diagnosis and stream intake
  // re-nudges go through maybeNudge, whose failed send previously only recorded the
  // failure. A delivered wake followed by a seat stop with its binding kept must reach
  // the cold-start notifier on the next re-nudge, without changing the send's outcome.
  it("a failed re-nudge for a stopped pane-bound seat requests the cold start", async () => {
    const f = repo(() => {});
    f.db.prepare("UPDATE sessions SET status='exited' WHERE session_name='dev-peer@home'").run();
    await f.repo.maybeNudge("q-1", "dev-peer@home");
    expect(f.notified).toEqual(["dev-peer@home"]);
    f.db.close();
  });

  // A seat whose tmux session ended (a crash) while its row still reads running: the identity poll's session_missing
  // verdict for its current session and pane is positive no-receiver evidence, so queued work cold-starts it. A verdict
  // that doesn't prove the session gone (an agent that exited into its shell reads as a mismatch), or one for another pane,
  // changes nothing.
  const verdict = (db: Database.Database, v: { verdict: string; reason: string; pane?: string; observedAt?: string }) => new SeatIdentityStore(db).upsert({
    nodeId: "n0", verdict: v.verdict as never, evidenceSource: "tmux_session" as never, reason: v.reason as never,
    evidence: { registeredPane: v.pane ?? "%0" } as never, sessionName: "dev-peer@home", observedAt: v.observedAt ?? new Date(Date.now() + 1000).toISOString(),
  });
  // A crash the daemon never recorded: the row still reads running, bound to a pane that's gone, and the transport's own
  // current verdict says the session is missing. That's the same evidence as a recorded stop, so the cold start is asked for
  // without a `rig seat clean` first. A running seat with no such verdict isn't.
  it("a crashed seat still recorded running, with the transport's session-missing verdict, requests the cold start", async () => {
    const f = repo(() => {});
    new SeatIdentityStore(f.db).upsert({
      nodeId: "n0", sessionName: "dev-peer@home", verdict: "pane_missing", reason: "session_missing", evidenceSource: "tmux_session",
      evidence: { registeredPane: "%0", observedPid: null, observedCommand: null, matchedLayer: null },
      observedAt: new Date(Date.now() + 1000).toISOString(),
    } as never);
    await f.repo.maybeNudge("q-crash", "dev-peer@home");
    expect(f.notified).toEqual(["dev-peer@home"]);
    f.db.close();
  });
  it.each([
    ["an agent that exited into its shell (mismatch)", { verdict: "mismatch", reason: "process_identity_mismatch" }],
    ["a verdict for another pane", { verdict: "pane_missing", reason: "session_missing", pane: "%9" }],
  ] as const)("%s isn't proof the session is gone: no cold start", async (_name, v) => {
    const f = repo(() => {});
    verdict(f.db, v);
    await f.repo.maybeNudge("q-other", "dev-peer@home");
    expect(f.notified).toEqual([]);
    f.db.close();
  });
  // A session_missing verdict observed before the seat's current session began (as after a restart under the same name)
  // describes an earlier session, so it isn't evidence about this one.
  it("a session_missing verdict from before the current session began requests no cold start", async () => {
    const f = repo(() => {});
    verdict(f.db, { verdict: "pane_missing", reason: "session_missing", observedAt: new Date(Date.now() - 3_600_000).toISOString() });
    await f.repo.maybeNudge("q-stale", "dev-peer@home");
    expect(f.notified).toEqual([]);
    f.db.close();
  });

  // Another sender of wakes (a watchdog reminder) uses the same check, and asks the same cold start.
  it("wakeReceiverFor answers stopped for that crashed seat and asks its cold start, as the queue's own wake does", async () => {
    const f = repo(() => {});
    new SeatIdentityStore(f.db).upsert({
      nodeId: "n0", sessionName: "dev-peer@home", verdict: "pane_missing", reason: "session_missing", evidenceSource: "tmux_session",
      evidence: { registeredPane: "%0", observedPid: null, observedCommand: null, matchedLayer: null },
      observedAt: new Date(Date.now() + 1000).toISOString(),
    } as never);
    expect(f.repo.wakeReceiverFor("dev-peer@home")).toBe("stopped");
    expect(f.notified).toEqual(["dev-peer@home"]);
    expect(f.repo.wakeReceiverFor("dev.impl@no-such-rig")).toBe("unroutable");
    f.db.close();
  });

  it("a running seat with no such verdict doesn't request a cold start", async () => {
    const f = repo(() => {});
    f.repo.attachTransport({ send: async () => ({ ok: true, sent: true }) } as never);
    await f.repo.maybeNudge("q-live", "dev-peer@home");
    expect(f.notified).toEqual([]);
    f.db.close();
  });

  it("fires once per unroutable send", async () => {
    const f = repo(() => {});
    await f.repo.maybeNudge("q-missing", "dev.impl@no-such-rig", undefined);
    await f.repo.maybeNudge("q-missing", "other@no-such-rig", undefined);
    expect(f.notified).toEqual(["dev.impl@no-such-rig", "other@no-such-rig"]);
    f.db.close();
  });

  it("a throwing notifier never breaks the send path", async () => {
    const f = repo(() => { throw new Error("notifier bug"); });
    await expect(f.repo.maybeNudge("q-missing", "dev.impl@no-such-rig", undefined)).resolves.toBeUndefined();
    expect(f.notified).toEqual(["dev.impl@no-such-rig"]);
    f.db.close();
  });

  it("shares an evaluation token within a drain and renews it for the next pass", async () => {
    const f = repo(() => {});
    const outbox = new OutboxHandler(f.db);
    f.repo.attachOutbox(outbox);
    for (let i = 0; i < 2; i++) {
      const item = await f.repo.create({ sourceSession: "dev-peer@home", destinationSession: "dev.impl@no-such-rig", body: `work ${i}` });
      await vi.waitFor(() => expect(outbox.getById(`${WAKE_INTENT_PREFIX}${item.qitemId}`)?.deliveryState).toBe("failed"));
    }
    const passes: Array<object | undefined> = [];
    f.repo.attachWakeWithoutReceiverNotifier((_destination, pass) => { passes.push(pass); });
    await f.repo.drainPendingWakeIntents();
    expect(passes).toHaveLength(2);
    expect(passes[0]).toBeDefined();
    expect(passes[0]).toBe(passes[1]);
    await f.repo.drainPendingWakeIntents();
    expect(passes).toHaveLength(4);
    expect(passes[2]).not.toBe(passes[0]);
    f.db.close();
  });
});
