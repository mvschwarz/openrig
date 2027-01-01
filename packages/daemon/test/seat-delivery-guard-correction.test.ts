import { describe, it, expect } from "vitest";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { ClaimService } from "../src/domain/claim-service.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { StandbySends } from "../src/domain/standby-send.js";
import { confirmedUnwrittenRetry } from "../src/domain/draft-aware-delivery.js";

// Real services and private SQLite; terminal/file effects are injected, never executed.
function fixture(hooks: { file?: () => Promise<void>; exec?: (command: string) => Promise<string>; realPanes?: boolean } = {}) {
  const db = cloneAllMigrationsTestDb();
  db.exec(`INSERT INTO rigs(id,name) VALUES ('r','fixture');
    INSERT INTO nodes(id,rig_id,logical_id) VALUES ('a','r','worker');
    INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('ba','a','worker@fixture','%1');
    INSERT INTO sessions(id,node_id,session_name,status) VALUES ('sa','a','worker@fixture','running');
    INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('ga','a',1,'g1','fresh');`);
  const commands: string[] = [];
  const tmux = new TmuxAdapter(async command => {
    commands.push(command);
    return hooks.exec ? hooks.exec(command)
      : command.includes("list-panes") ? "%1|0|/inert|80|24|1\n"
      : command.startsWith("tmux show-environment") ? "OPENRIG_NODE_ID=a\n"
      : command.startsWith("tmux display-message") && command.includes("#{pid}") ? "$1|4242|1700000000"
      : command.includes("#{session_id}") ? "$1" : "";
  }, { writeFile: async () => { await hooks.file?.(); }, unlink: async () => {}, tmpName: () => "/inert/buffer", bufferName: () => "inert" });
  const guard = new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name)); tmux.deliveryGuard = guard;
  if (!hooks.realPanes) tmux.listPanes = async () => [{ id: "%1" } as never];
  tmux.hasSession = async () => true;
  tmux.getPaneCommand = async () => "bash";
  tmux.probeSession = async () => ({ state: "present" });
  const rigRepo = new RigRepository(db), sessionRegistry = new SessionRegistry(db), eventBus = new EventBus(db);
  const deps = { db, tmuxAdapter: tmux, rigRepo, sessionRegistry, eventBus };
  const claim = new ClaimService({ ...deps, discoveryRepo: { db } as never });
  const teardown = new RigTeardownOrchestrator({ ...deps, snapshotCapture: { db, captureSnapshot: () => ({ id: "private" }) } as never });
  const transport = new SessionTransport({ ...deps, sleep: async () => {} });
  return { ...deps, tmux, guard, commands, claim, teardown, transport, outbox: new OutboxHandler(db) };
}
function signal() { let release!: () => void; const ready = new Promise<void>(r => { release = r; }); return { ready, release }; }

describe("a send that waits while the daemon puts its seat to sleep", () => {
  it("types nothing into the stopped pane, and says the seat is asleep", async () => {
    const f = fixture();
    try {
      f.db.exec("UPDATE bindings SET attachment_type='tmux'");
      const gate = signal();
      // The reaper's stop holds the seat's lifecycle lease, and records the standby stop before it lets go.
      const stop = f.guard.lifecycle(["a"], async () => {
        await gate.ready;
        f.db.exec("UPDATE sessions SET status='exited', intentionally_stopped=1 WHERE id='sa'");
        f.eventBus.emit({ type: "session.stopped", rigId: "r", nodeId: "a", sessionId: "sa", sessionName: "worker@fixture",
          operator: "daemon:seat-reaper", reason: "work_done", standbyPane: "$1|4242|1700000000|%1" } as never);
      });
      const sent = f.transport.send("worker@fixture", "are you there?", { force: true });
      gate.release();
      await stop;
      expect(await sent).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "seat_asleep" });
      expect(f.commands.some(c => c.includes("paste-buffer") || c.includes("send-keys"))).toBe(false);
    } finally { f.db.close(); }
  });

  it("with the real transport and the caller's deliveryId, a send that waits through the stop can be kept under that same id", async () => {
    const f = fixture();
    try {
      f.db.exec("UPDATE bindings SET attachment_type='tmux'");
      const gate = signal();
      const stop = f.guard.lifecycle(["a"], async () => {
        await gate.ready;
        f.db.exec("UPDATE sessions SET status='exited', intentionally_stopped=1 WHERE id='sa'");
        f.eventBus.emit({ type: "session.stopped", rigId: "r", nodeId: "a", sessionId: "sa", sessionName: "worker@fixture",
          operator: "daemon:seat-reaper", reason: "work_done", standbyPane: "$1|4242|1700000000|%1" } as never);
      });
      const sent = f.transport.send("worker@fixture", "are you there?", { force: true, deliveryId: "d-kept-1" });
      gate.release();
      await stop;
      expect(await sent).toMatchObject({ ok: false, sent: false, reason: "seat_asleep" });
      // As the route does for seat_asleep: keep it for the seat, under the caller's deliveryId.
      const queue = new QueueRepository(f.db, f.eventBus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
      queue.attachOutbox(f.outbox); queue.attachTransport(f.transport as never);
      const keeper = new StandbySends({ db: f.db, wakeStandby: async () => false, wakeRefusal: () => null,
        deliverKept: session => queue.deliverStandbyKeptMessages(session), log: () => {} });
      const seat = keeper.standbyFor("worker@fixture");
      expect(seat).not.toBeNull();
      const kept = keeper.keep({ sessionName: "worker@fixture", text: "are you there?", sender: "sender@fixture", deliveryId: "d-kept-1" }, seat!);
      expect(kept).toMatchObject({ ok: true, outcome: "retained" });
      expect(f.db.prepare("SELECT count(*) AS n FROM outbox_entries WHERE outbox_id = 'd-kept-1'").get()).toEqual({ n: 1 });
      // (Its delivery after the wake isn't shown here: in this fixture the kept-message pass types nothing. standby-send
      // covers that delivery with a stand-in transport.)
    } finally { f.db.close(); }
  });

  it("a send that would wait for idle, to a seat already asleep, answers asleep at once and types nothing", async () => {
    const f = fixture();
    try {
      f.db.exec("UPDATE bindings SET attachment_type='tmux'; UPDATE sessions SET status='exited', intentionally_stopped=1 WHERE id='sa'");
      f.eventBus.emit({ type: "session.stopped", rigId: "r", nodeId: "a", sessionId: "sa", sessionName: "worker@fixture",
        operator: "daemon:seat-reaper", reason: "work_done", standbyPane: "$1|4242|1700000000|%1" } as never);
      const started = Date.now();
      const sent = await f.transport.send("worker@fixture", "are you there?", { waitForIdleMs: 3_000 });
      expect(sent).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "seat_asleep" });
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(f.commands.some(c => c.includes("paste-buffer") || c.includes("send-keys"))).toBe(false);
    } finally { f.db.close(); }
  });

  const putToSleep = (f: ReturnType<typeof fixture>) => {
    f.db.exec("UPDATE sessions SET status='exited', intentionally_stopped=1 WHERE id='sa'");
    f.eventBus.emit({ type: "session.stopped", rigId: "r", nodeId: "a", sessionId: "sa", sessionName: "worker@fixture",
      operator: "daemon:seat-reaper", reason: "work_done", standbyPane: "$1|4242|1700000000|%1" } as never);
  };

  it("a seat that falls asleep during the wait for idle answers asleep (so the send can be kept), not as an unknown wait", async () => {
    // The wait reads the pane over and over without yielding to timers, so the seat is put to sleep from one of those reads.
    let reads = 0;
    const f: ReturnType<typeof fixture> = fixture({ exec: async command => {
      if (command.includes("capture-pane") && ++reads === 20) putToSleep(f);
      return command.includes("list-panes") ? "%1|0|/inert|80|24|1\n"
        : command.startsWith("tmux show-environment") ? "OPENRIG_NODE_ID=a\n"
        : command.startsWith("tmux display-message") && command.includes("#{pid}") ? "$1|4242|1700000000"
        : command.includes("#{session_id}") ? "$1" : "";
    } });
    try {
      f.db.exec("UPDATE bindings SET attachment_type='tmux'");
      const sent = await f.transport.send("worker@fixture", "are you there?", { waitForIdleMs: 600 });
      expect(sent).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "seat_asleep" });
      expect(f.commands.some(c => c.includes("paste-buffer") || c.includes("send-keys"))).toBe(false);
    } finally { f.db.close(); }
  });

  // A retained conditional retry settles by confirmedUnwrittenRetry (both settlement paths): the answer a seat that fell
  // asleep during the wait gives must return the retry to retained custody, not fail the held message.
  it("a retained retry whose seat falls asleep during its wait for idle goes back to retained, and only when nothing was written", async () => {
    let reads = 0;
    const f: ReturnType<typeof fixture> = fixture({ exec: async command => {
      if (command.includes("capture-pane") && ++reads === 20) putToSleep(f);
      return command.includes("list-panes") ? "%1|0|/inert|80|24|1\n"
        : command.startsWith("tmux show-environment") ? "OPENRIG_NODE_ID=a\n"
        : command.startsWith("tmux display-message") && command.includes("#{pid}") ? "$1|4242|1700000000"
        : command.includes("#{session_id}") ? "$1" : "";
    } });
    try {
      f.db.exec("UPDATE bindings SET attachment_type='tmux'");
      const asleep = await f.transport.send("worker@fixture", "are you there?", { waitForIdleMs: 600 });
      expect(asleep).toMatchObject({ reason: "seat_asleep", inputPhase: "not_reached", sent: false });
      expect(confirmedUnwrittenRetry(asleep)).toBe(true);
      // Never when input may have been written, and the ordinary uncertain shapes stay out.
      expect(confirmedUnwrittenRetry(asleep, true)).toBe(false);
      expect(confirmedUnwrittenRetry({ ...asleep, inputPhase: "attempted" })).toBe(false);
      expect(confirmedUnwrittenRetry({ ...asleep, sent: true } as never)).toBe(false);
      expect(confirmedUnwrittenRetry({ ...asleep, reason: "seat_gone" } as never)).toBe(false);
    } finally { f.db.close(); }
  });

  it("control: a seat still awake when the wait for idle fails keeps the wait's own answer", async () => {
    const f = fixture();
    try {
      f.db.exec("UPDATE bindings SET attachment_type='tmux'");
      const sent = await f.transport.send("worker@fixture", "are you there?", { waitForIdleMs: 300 });
      expect(sent.reason).not.toBe("seat_asleep");
      expect(sent).toMatchObject({ ok: false, sent: false });
    } finally { f.db.close(); }
  });

  it("a send whose caller cancels while the stop holds the lease is answered as cancelled, never as asleep", async () => {
    const f = fixture();
    try {
      f.db.exec("UPDATE bindings SET attachment_type='tmux'");
      const gate = signal();
      const stop = f.guard.lifecycle(["a"], async () => { await gate.ready; putToSleep(f); });
      const cancel = new AbortController();
      const sent = f.transport.send("worker@fixture", "are you there?", { force: true, signal: cancel.signal });
      cancel.abort();
      gate.release();
      await stop;
      expect(await sent).toMatchObject({ ok: false, sent: false, reason: "caller_cancelled" });
      expect(f.commands.some(c => c.includes("paste-buffer") || c.includes("send-keys"))).toBe(false);
    } finally { f.db.close(); }
  });

  it("guard: a send to the same seat awake is typed as before", async () => {
    const f = fixture();
    try {
      expect((await f.transport.send("worker@fixture", "hello", { force: true })).ok).toBe(true);
      expect(f.commands.some(c => c.includes("paste-buffer"))).toBe(true);
    } finally { f.db.close(); }
  });
});

describe("missing-pane repair through real guard/adapter/transport", () => {
  it("keeps a matching-binding send working without adopting it", async () => {
    const f = fixture();
    try {
      expect((await f.transport.send("worker@fixture", "control", { force: true })).ok).toBe(true);
      const before = f.guard.target("a");
      const opts = { sessionName: "worker@fixture", repairMissingPane: true as const };
      expect(await f.claim.reconcileSession(opts)).toMatchObject({ ok: false, code: "repair_not_applicable" });
      expect(f.guard.target("a")).toEqual(before);
    } finally { f.db.close(); }
  });
  it("refuses a NULL-pane send, repairs only the binding, then sends through the same guard", async () => {
    const f = fixture();
    try {
      f.db.exec("UPDATE bindings SET tmux_pane=NULL; UPDATE sessions SET origin='launched'");
      f.tmux.listSessions = async () => [{ name: "worker@fixture", windows: 1, created: "123", attached: false }];
      f.tmux.getPanePid = async () => 4242;
      const before = f.db.prepare("SELECT * FROM sessions").all();
      f.outbox.retain({ outboxId: "old-held", senderSession: "sender@fixture", destinationSession: "worker@fixture", body: "held" }, f.guard.target("a"));
      expect(await f.transport.send("worker@fixture", "before", { force: true })).toMatchObject({ ok: false });
      expect(f.commands.some(c => c.includes("paste-buffer") || c.includes("send-keys"))).toBe(false);
      const count = f.commands.length;
      const opts = { sessionName: "worker@fixture", repairMissingPane: true as const };
      expect(await f.claim.reconcileSession(opts)).toMatchObject({ ok: true, result: { mode: "repair-missing-pane", sessionId: "sa", pane: "%1" } });
      expect(f.commands).toHaveLength(count);
      expect(f.db.prepare("SELECT * FROM sessions").all()).toEqual(before);
      expect(f.guard.target("a")).toEqual({ nodeId: "a", session: "worker@fixture", occupant: "g1", pane: "%1" });
      expect((await f.transport.send("worker@fixture", "after", { force: true })).ok).toBe(true);
      expect(f.commands.filter(c => c.includes("paste-buffer"))).toHaveLength(1);
      expect(f.commands.filter(c => c.includes("send-keys"))).toHaveLength(1);
      const countAfter = f.commands.length;
      expect(await f.transport.send("worker@fixture", "held", { committedOutboxIds: ["old-held"] })).toMatchObject({ ok: false, reason: "guard_target_changed" });
      expect(f.outbox.getById("old-held")).toMatchObject({ deliveryState: "retained", guardBinding: { pane: null } });
      expect(f.commands).toHaveLength(countAfter);
    } finally { f.db.close(); }
  });
});

describe("guard-wired teardown", () => {
  it("cleans positively missing session through actual exec-to-listPanes", async () => {
    const f = fixture({ realPanes: true, exec: async () => { throw Error("can't find session: worker@fixture"); } });
    expect(await f.teardown.teardown("r")).toMatchObject({ sessionsKilled: 0, errors: [] });
    expect(f.sessionRegistry.getBindingForNode("a")).toBeNull();
    expect(f.db.prepare("SELECT status FROM sessions WHERE id='sa'").get()).toEqual({ status: "exited" });
    expect(f.commands).toHaveLength(1); expect(f.commands[0]).toContain("tmux list-panes"); f.db.close();
  });
  it.each(["no server running on /inert/socket", "permission denied", "operation not permitted: can't find session", "error connecting to /inert/socket (Connection refused)", "error connecting to /inert/socket (No such file or directory)", "probe timed out"])("preserves custody for uncertain failure: %s", async message => {
    const f = fixture({ realPanes: true, exec: async () => { throw Error(message); } });
    const result = await f.teardown.teardown("r");
    expect(result.sessionsKilled).toBe(0); expect(result.errors).toHaveLength(1);
    expect(f.sessionRegistry.getBindingForNode("a")?.tmuxPane).toBe("%1");
    expect(f.db.prepare("SELECT status FROM sessions WHERE id='sa'").get()).toEqual({ status: "running" });
    expect(f.commands).toHaveLength(1); expect(f.commands[0]).toContain("tmux list-panes"); f.db.close();
  });
  it("refuses before probing when on, and terminates the present immutable session when off", async () => {
    const f = fixture({ realPanes: true });
    await f.guard.set("a", true, "person", "draft");
    await expect(f.teardown.teardown("r")).rejects.toMatchObject({ code: "typing_guard_enabled" });
    expect(f.commands).toEqual([]);
    expect(f.sessionRegistry.getBindingForNode("a")?.tmuxPane).toBe("%1");
    await f.guard.set("a", false, "person", "stop");
    expect(await f.teardown.teardown("r")).toMatchObject({ sessionsKilled: 1, errors: [] });
    expect(f.commands.some(c => /^tmux if-shell -F -t '\$1' .*#\{==:#\{pid\},4242\}.*kill-session -t .*\$1/.test(c))).toBe(true);
    expect(f.commands.filter(c => c.includes("list-panes"))).toHaveLength(1);
    expect(f.db.prepare("SELECT status FROM sessions WHERE id='sa'").get()).toEqual({ status: "exited" });
    expect(f.sessionRegistry.getBindingForNode("a")).toBeNull(); f.db.close();
  });
});

describe("occupant fencing through payload preparation", () => {
  it("rechecks identity after the asynchronous PID observation before signalling", async () => {
    const f = fixture();
    f.tmux.getPanePid = async () => {
      f.db.exec("INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('new','a',2,'g-new','adopt')");
      return 123;
    };
    expect(await f.tmux.signalPaneProcess("worker@fixture", "TERM")).toMatchObject({ ok: false, code: "guard_target_changed" });
    expect(f.commands).toEqual([]); f.db.close();
  });
  for (const boundary of ["file", "load"] as const) {
    for (const fullTransport of [false, true]) {
      it(`refuses real reconciliation during ${boundary}, preserving ${fullTransport ? "whole send" : "adapter send"}`, async () => {
        let f: ReturnType<typeof fixture>; let reconciled: unknown;
        const reconcile = async () => { reconciled = await f.claim.reconcileSession({ sessionName: "worker@fixture" }); };
        f = fixture({ file: boundary === "file" ? reconcile : undefined, exec: async c => { if (boundary === "load" && c.includes("load-buffer")) await reconcile(); return ""; } });
        const before = f.guard.target("a");
        const result = fullTransport ? await f.transport.send("worker@fixture", "message", { force: true }) : await f.tmux.sendText("worker@fixture", "message");
        expect(reconciled).toMatchObject({ ok: false, code: "reconcile_error", message: expect.stringContaining("operation in progress") });
        expect(f.guard.target("a")).toEqual(before); expect(result.ok).toBe(true);
        expect(f.commands.filter(c => c.includes("paste-buffer"))).toHaveLength(1);
        expect(f.commands.filter(c => c.includes("send-keys"))).toHaveLength(fullTransport ? 1 : 0);
        // After the operation finishes the same supported reconcile route succeeds.
        expect((await f.claim.reconcileSession({ sessionName: "worker@fixture" })).ok).toBe(true);
        expect(f.guard.target("a").occupant).not.toBe(before.occupant); f.db.close();
      });
    }
    it(`rejects externally invalidated identity before paste after ${boundary}`, async () => {
      let f: ReturnType<typeof fixture>;
      const replace = async () => { f.db.exec("INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('new','a',2,'g-new','adopt')"); };
      f = fixture({ file: boundary === "file" ? replace : undefined, exec: async c => { if (boundary === "load" && c.includes("load-buffer")) await replace(); return ""; } });
      expect(await f.tmux.sendText("worker@fixture", "old")).toMatchObject({ ok: false, code: "guard_target_changed" });
      expect(f.commands.some(c => c.includes("paste-buffer") || c.includes("send-keys"))).toBe(false);
      expect(f.commands.some(c => c.includes("delete-buffer"))).toBe(true); f.db.close();
    });
  }
  it("does not reconcile during explicit human input; no nested wait or identity adoption", async () => {
    const f = fixture(); const before = f.guard.target("a");
    await f.guard.humanInput("a", async () => {
      expect(await f.claim.reconcileSession({ sessionName: "worker@fixture" })).toMatchObject({ ok: false });
      expect(f.guard.target("a")).toEqual(before);
      expect(await f.tmux.sendText("worker@fixture", "human")).toEqual({ ok: true });
    });
    expect((await f.claim.reconcileSession({ sessionName: "worker@fixture" })).ok).toBe(true); f.db.close();
  });
  it("activation waits for paste+submit, reconciliation refuses promptly, retained custody survives", async () => {
    const entered = signal(), finish = signal();
    const f = fixture({ file: async () => { entered.release(); await finish.ready; } });
    const sending = f.transport.send("worker@fixture", "old", { force: true }); await entered.ready;
    const before = f.guard.target("a");
    expect(await f.guard.set("a", true, "person", "draft", 1)).toMatchObject({ pending: true, effective: false });
    expect(await f.claim.reconcileSession({ sessionName: "worker@fixture" })).toMatchObject({ ok: false });
    expect(f.guard.target("a")).toEqual(before);
    finish.release(); expect((await sending).ok).toBe(true); await new Promise(r => setTimeout(r, 0));
    expect(f.guard.preference("a").effective).toBe(true);
    const count = f.commands.length;
    expect(await f.transport.send("worker@fixture", "held", { deliveryId: "held", force: true })).toMatchObject({ outcome: "retained", sent: false });
    expect(await f.claim.reconcileSession({ sessionName: "worker@fixture" })).toMatchObject({ ok: false, message: expect.stringContaining("protection is enabled") });
    expect(f.commands).toHaveLength(count); expect(f.outbox.getById("held")?.deliveryState).toBe("retained");
    expect(f.guard.target("a")).toEqual(before); f.db.close();
  });
  it("rejects observation made stale by another reconciliation without superseding again", async () => {
    const f = fixture(), entered = signal(), finish = signal(); let first = true;
    f.tmux.hasSession = async () => { if (first) { first = false; entered.release(); await finish.ready; } return true; };
    const pending = f.claim.reconcileSession({ sessionName: "worker@fixture" }); await entered.ready;
    expect((await f.claim.reconcileSession({ sessionName: "worker@fixture" })).ok).toBe(true);
    const current = f.guard.target("a"); finish.release();
    expect(await pending).toMatchObject({ ok: false, message: expect.stringContaining("changed during observation") });
    expect(f.guard.target("a")).toEqual(current); f.db.close();
  });
});
