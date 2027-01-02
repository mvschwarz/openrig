import { ClaimService } from "../src/domain/claim-service.js";
import { TerminalSessionBroker } from "../src/terminal/TerminalSessionBroker.js";
import { ClaudeCompactionEnforcer } from "../src/domain/claude-compaction-enforcer.js";
import { ModelDivergenceMonitor } from "../src/domain/model-divergence/model-divergence-monitor.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { downRoutes } from "../src/routes/down.js";
import { rigsRoutes } from "../src/routes/rigs.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { WatchdogHistoryLog } from "../src/domain/watchdog-history-log.js";
import { WatchdogPolicyEngine, formatWatchdogDeliveryMessage } from "../src/domain/watchdog-policy-engine.js";
import { Hono } from "hono";
import { seatRoutes } from "../src/routes/seat.js";
import { transportRoutes } from "../src/routes/transport.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { DiscoveryRepository } from "../src/domain/discovery-repository.js";
import { RigLifecycleService } from "../src/domain/rig-lifecycle-service.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { describe, it, expect, vi } from "vitest";
import Database from "better-sqlite3";
import { SeatDeliveryGuard, type GuardTarget } from "../src/domain/seat-delivery-guard.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { seatDeliveryGuardSchema } from "../src/db/migrations/087_seat_delivery_guard.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

function fixture() {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE nodes(id TEXT PRIMARY KEY); INSERT INTO nodes VALUES ('a'),('b');");
  db.exec(outboxEntriesSchema.sql); db.exec(seatDeliveryGuardSchema.sql);
  const targets: Record<string, GuardTarget> = {
    a: { nodeId: "a", session: "a", occupant: "g1", pane: "%1" },
    b: { nodeId: "b", session: "b", occupant: "g2", pane: "%2" },
  };
  return { db, targets, guard: new SeatDeliveryGuard(db, name => Object.values(targets).find(t => t.nodeId === name || t.session === name || t.pane === name) ?? null), outbox: new OutboxHandler(db) };
}
function signal() { let release!: () => void; const ready = new Promise<void>(r => { release = r; }); return { ready, release }; }

describe("delivery pause and durable custody", () => {
  it("does not activate between paste/submit or before lifecycle finishes", async () => {
    const { db, guard } = fixture(); const pasted = signal(); const finish = signal(); const writes: string[] = [];
    const running = guard.operation("a", async () => {
      await guard.input("a", async () => { writes.push("paste"); }); pasted.release(); await finish.ready;
      await guard.input("a", async () => { writes.push("submit"); }); writes.push("lifecycle complete");
    });
    await pasted.ready;
    const pending = await guard.set("a", true, "actor", "protect draft", 1);
    expect(pending).toMatchObject({ desired: true, effective: false, pending: true });
    finish.release(); await running; await new Promise(r => setTimeout(r, 0));
    expect(writes).toEqual(["paste", "submit", "lifecycle complete"]);
    expect(guard.preference("a")).toMatchObject({ effective: true, pending: false });
    await expect(guard.input("a", async () => { writes.push("bad"); })).rejects.toMatchObject({ code: "typing_guard_enabled" });
    db.close();
  });
  it("one sorted pass leases writing seats and only records custody seats: a paused custody seat isn't refused", async () => {
    const { db, guard } = fixture();
    await guard.set("b", true, "actor", "person typing");
    // Leasing the paused seat for writing is still refused, as before.
    await expect(guard.lifecycle(["a", "b"], async () => {})).rejects.toMatchObject({ code: "typing_guard_enabled" });
    let ran = false;
    await guard.lifecycle(["a"], async () => {
      expect(guard.ownsLifecycle("a")).toBe(true);
      expect(guard.ownsCustody("b")).toBe(true);
      expect(guard.ownsLifecycle("b")).toBe(false);
      ran = true;
    }, ["b"]);
    expect(ran).toBe(true);
    expect(guard.preference("b")).toMatchObject({ desired: true, effective: true });
    // A paused writing seat still refuses, whatever is recorded beside it.
    await expect(guard.lifecycle(["b"], async () => {}, ["a"])).rejects.toMatchObject({ code: "typing_guard_enabled" });
    db.close();
  });
  it("service-level strict pause permits only explicit human input and sibling", async () => {
    const { db, guard } = fixture(); await guard.set("a", true, "actor", "draft"); const writes: string[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(guard.input("a", async () => { writes.push("automated"); })).rejects.toMatchObject({ code: "typing_guard_enabled" });
    }
    await guard.humanInput("a", () => guard.input("a", async () => { writes.push("human"); }));
    await guard.input("b", async () => { writes.push("sibling"); });
    expect(writes).toEqual(["human", "sibling"]);
    await guard.set("a", false, "actor", "resume new delivery");
    await guard.input("a", async () => { writes.push("off"); }); expect(writes.at(-1)).toBe("off"); db.close();
  });
  it("refuses stale occupants, unknown identity and escaped lease writes", async () => {
    const { db, guard, targets } = fixture();
    await guard.operation("a", async () => {
      targets.a = { ...targets.a!, occupant: "replacement" };
      await expect(guard.input("a", async () => {})).rejects.toMatchObject({ code: "guard_target_changed" });
    });
    await expect(guard.input("unknown", async () => {})).rejects.toMatchObject({ code: "guard_target_unknown" });
    const go=signal(); let detached!: Promise<void>;
    await guard.operation("a", async () => { detached = go.ready.then(() => guard.input("a", async () => {})); });
    await guard.set("a", true, "actor", "pause");go.release();
    await expect(detached).rejects.toMatchObject({ code: "typing_guard_enabled" }); db.close();
  });
  it("retains one ID; detects mismatch; retirement frees quota without deleting evidence", () => {
    const { db, targets, outbox } = fixture(); const input = { outboxId: "id", senderSession: "sender", destinationSession: "a", body: "draft-safe" };
    expect(outbox.retain(input, targets.a!).deliveryState).toBe("retained");
    expect(outbox.retain(input, targets.a!).outboxId).toBe("id");
    expect(() => outbox.retain({ ...input, body: "different" }, targets.a!)).toThrow("different content");
    expect(outbox.markDelivered("id").deliveryState).toBe("retained");
    expect(outbox.retire("id", "person", "read outside pane")).toMatchObject({ deliveryState: "retired", deliveredAt: null, body: "draft-safe", retiredBy: "person" });
    expect(outbox.heldForNode("a").total).toBe(0);
    expect(outbox.listPending("id")).toEqual([]); db.close();
  });
  it("keeps one held reminder per watchdog job: a newer one retires the one held before it (#2430)", () => {
    const { db, targets, outbox } = fixture();
    const reminder = (id: string, job: string) => outbox.retain({ outboxId: id, senderSession: "watchdog@system", destinationSession: "a", body: `reminder ${id}`, auditPointer: job }, targets.a!);
    reminder("r1", "job-1"); reminder("r2", "job-1"); reminder("other", "job-2");
    outbox.retain({ outboxId: "agent", senderSession: "planner@test", destinationSession: "a", body: "real work", auditPointer: "job-1" }, targets.a!);
    expect(outbox.heldForNode("a").items.map((entry) => entry.outboxId).sort()).toEqual(["agent", "other", "r2"]);
    expect(outbox.getById("r1")).toMatchObject({ deliveryState: "retired", body: "reminder r1", retiredBy: "watchdog@system" });
    db.close();
  });
  it("rolls back rejected staging but retains committed overflow members with original bodies", () => {
    const { db, targets, outbox } = fixture();
    // Distinct senders fill the quota: a seat holds one message per sender (#2430).
    for(let i=0;i<100;i++) outbox.retain({ outboxId: `h${i}`, senderSession: `s${i}`, destinationSession:"a", body:`body${i}` },targets.a!);
    const next={outboxId:"next",senderSession:"s",destinationSession:"a",body:"new"};
    expect(() => db.transaction(() => { outbox.retain(next,targets.a!); })()).toThrow("quota");
    expect(outbox.getById("next")).toBeNull();
    for(const id of ["committed1","committed2"]) { outbox.record({...next,outboxId:id,body:id});outbox.claimForDelivery(id);outbox.retain({...next,outboxId:id,body:id},targets.a!,true,{sameSend:["committed1","committed2"]}); }
    expect(outbox.heldForNode("a",100).total).toBe(102);expect(outbox.heldForNode("a",100).truncated).toBe(true);
    expect(outbox.getById("committed2")!.body).toBe("committed2");
    outbox.retire("h0","person","ack");outbox.retire("h1","person","ack");outbox.retire("h2","person","ack");
    expect(outbox.retain(next,targets.a!).deliveryState).toBe("retained");db.close();
  });
  it("guard DB failure cannot fall through to input; crash activation honors desired", async () => {
    const { db, guard } = fixture(); let writes=0;
    db.prepare("INSERT INTO seat_delivery_guards VALUES ('a',1,0,'actor','crash','now')").run();
    guard.recoverActivation();expect(guard.preference("a")).toMatchObject({desired:true,effective:true});
    db.exec("DROP TABLE seat_delivery_guards");await expect(guard.input("a", async () => {writes++;})).rejects.toThrow();
    expect(writes).toBe(0);db.close();
  });
});

function transportFixture() {
  const f = fixture();
  const commands: string[] = [];
  const files: string[] = [];
  const tmux = new TmuxAdapter(async command => { commands.push(command); return ""; }, {
    writeFile: async (_path, text) => { files.push(text); }, unlink: async () => {},
    tmpName: () => "/inert/launch", bufferName: () => "inert-buffer",
  });
  tmux.deliveryGuard = f.guard;
  vi.spyOn(tmux, "listPanes").mockImplementation(async name => {
    const target = f.guard.maybeTarget(name);
    return target?.pane ? [{ id: target.pane } as never] : [];
  });
  const transport = new SessionTransport({ db: f.db, tmuxAdapter: tmux, rigRepo: {} as never, sessionRegistry: {} as never, sleep: async () => {} });
  return { ...f, tmux, transport, commands, files };
}

describe("real adapter/transport guard boundaries with no external effects", () => {
  it("retains ordinary/force/verify/wait sends without capturing or writing; submit-only refuses", async () => {
    const f = transportFixture(); await f.guard.set("a", true, "person", "draft");
    for (const options of [{}, {force:true}, {verify:true}, {waitForIdleMs:10}]) {
      const result = await f.transport.send("a", "message", options);
      expect(result).toMatchObject({ok:true,outcome:"retained",sent:false,verified:false});
      expect(result.outboxIds).toHaveLength(1);
    }
    expect(await f.transport.send("a", "", {submitOnly:true,expectedStagedText:"message"})).toMatchObject({ok:false,reason:"typing_guard_enabled",sent:false});
    expect(f.commands).toEqual([]);expect(f.files).toEqual([]);expect(f.tmux.listPanes).not.toHaveBeenCalled();
    expect(f.outbox.heldForNode("a").total).toBe(4);f.db.close();
  });
  it("an explicit override under hold reads the composer and delivers on unreadable input, saying it couldn't read it", async () => {
    // This send reaches session metadata; use the existing migrated fixture, not the hold-only schema.
    const f = queueFixture(); await f.guard.set("a", true, "person", "draft");
    f.db.prepare("UPDATE nodes SET runtime = 'terminal' WHERE id = 'a'").run();
    const observer = { record: vi.fn() };
    const transport = new SessionTransport({ db: f.db, tmuxAdapter: f.tmux, rigRepo: f.rigRepo, sessionRegistry: f.sessionRegistry,
      sleep: async () => {}, captureObserver: observer });
    const capture = vi.spyOn(f.tmux, "captureComposerSnapshot").mockResolvedValue(null);
    const result = await transport.send("worker@test", "message", { dangerouslyInteract: true, reason: "explicit" });
    // Unknown is reported as unknown, never as empty, and it doesn't stop the explicit override.
    expect(result).toMatchObject({ ok: true,
      existingInput: { classification: "unreadable", fullContentsVisible: false, reason: expect.any(String) } });
    expect(result.warning).toContain("Input could not be read and was not cleared; this send may join or submit existing text.");
    expect(capture).toHaveBeenCalledTimes(1);
    expect(f.writes.some(command => /paste-buffer/.test(command))).toBe(true);
    // The override is not retained behind the hold, and the capture observer stays off for overrides.
    expect(f.outbox.heldForNode("a").total).toBe(0);
    expect(f.db.prepare("SELECT count(*) AS n FROM outbox_entries").get()).toEqual({ n: 0 });
    expect(observer.record).not.toHaveBeenCalled(); f.db.close();
  });
  it("manual hold preserves coalesced bodies; changing preference or retiring history does not type", async () => {
    const f = transportFixture();await f.guard.set("a",true,"person","draft");
    const opts={deliveryId:"exact",actorSession:"sender"};
    await f.transport.send("a","body",opts);await f.transport.send("a","body",opts);
    expect(f.outbox.heldForNode("a").total).toBe(1);
    expect(await f.transport.send("a","changed",opts)).toMatchObject({ok:false,reason:"delivery_identity_conflict"});
    for (const id of ["wake1","wake2"]) { f.outbox.record({outboxId:id,senderSession:"sender",destinationSession:"a",body:`original ${id}`});f.outbox.claimForDelivery(id); }
    expect(await f.transport.send("a","combined",{committedOutboxIds:["wake1","wake2"]})).toMatchObject({outcome:"retained",outboxIds:["wake1","wake2"]});
    expect(f.outbox.getById("wake2")!.body).toBe("original wake2");
    await f.guard.set("a",false,"person","new sends only");f.outbox.retire("exact","person","acknowledge");
    expect(f.outbox.getById("exact")!.deliveryState).toBe("retired");
    expect(f.commands).toEqual([]);expect(f.db.prepare("SELECT count(*) AS n FROM outbox_entries").get()).toEqual({n:3});f.db.close();
  });
  it("automatic low-level keys/text/shell and lifecycle creation refuse, human broker path and sibling write", async () => {
    const f=transportFixture();await f.guard.set("a",true,"person","draft");
    expect(await f.tmux.sendText("a","automatic")).toMatchObject({ok:false,code:"typing_guard_enabled"});
    expect(await f.tmux.sendKeys("%1",["Enter"])).toMatchObject({ok:false,code:"typing_guard_enabled"});
    expect(await f.tmux.sendShellCommand("a","command")).toMatchObject({ok:false,code:"typing_guard_enabled"});
    expect(await f.tmux.createSession("a",undefined,{OPENRIG_NODE_ID:"a"})).toMatchObject({ok:false,code:"guard_lease_required"});
    expect(f.commands).toEqual([]);
    expect(await f.tmux.humanInput("a",()=>f.tmux.sendKeys("a",["x"]))).toEqual({ok:true});
    expect(await f.tmux.sendKeys("b",["Enter"])).toEqual({ok:true});
    expect(f.commands).toHaveLength(2);expect(f.commands[0]).toContain("%1");expect(f.commands[1]).toContain("%2");f.db.close();
  });
  it("checks actual pane identity after asynchronous observation and refuses replacement/unknown targets", async () => {
    const f=transportFixture();
    vi.mocked(f.tmux.listPanes).mockResolvedValue([{id:"%replacement"} as never]);
    expect(await f.tmux.sendText("a","bad")).toMatchObject({ok:false,code:"guard_target_unknown"});
    expect(await f.tmux.sendKeys("unknown",["Enter"])).toMatchObject({ok:false,code:"guard_target_unknown"});
    vi.mocked(f.tmux.listPanes).mockImplementation(async () => { f.targets.a={...f.targets.a!,occupant:"other"};return [{id:"%1"} as never]; });
    expect(await f.tmux.sendKeys("a",["Enter"])).toMatchObject({ok:false,code:"guard_target_changed"});
    expect(f.commands).toEqual([]);expect(f.files).toEqual([]);f.db.close();
  });
  it("allows a sibling pane while writing only to the recorded bound pane", async () => {
    const f = transportFixture();
    vi.mocked(f.tmux.listPanes).mockResolvedValue([{ id: "%1" } as never, { id: "%sibling" } as never]);
    expect(await f.tmux.sendText("a", "bound pane only")).toMatchObject({ ok: true });
    expect(f.commands.some(command => command.includes("%1"))).toBe(true);
    expect(f.commands.some(command => command.includes("%sibling"))).toBe(false);
    f.db.close();
  });
  it("whole multi-node lifecycle keeps activation pending through rebind and final submit", async () => {
    const f=transportFixture();const started=signal(),finish=signal();
    const work=f.guard.lifecycle(["b","a"],async()=>{
      started.release();await finish.ready;
      f.targets.a={...f.targets.a!,occupant:"new",pane:"%3"};f.guard.rebindLifecycle("a");
      await f.guard.lifecycle(["a"],async()=>{expect(await f.tmux.sendKeys("a",["Enter"])).toEqual({ok:true});});
    });
    await started.ready;expect(await f.guard.set("a",true,"person","draft",1)).toMatchObject({pending:true,effective:false});
    finish.release();await work;await new Promise(r=>setTimeout(r,0));
    expect(f.guard.preference("a").effective).toBe(true);expect(f.commands).toHaveLength(1);expect(f.commands[0]).toContain("%3");f.db.close();
  });
  it.each([true, false])("a lifecycle pane renamed under its lease keeps a fresh standing only its launch noted (noted: %s)", async noted => {
    // psmux addresses a pane by its session's name, so the runtime switch's rename gives the same pane a new address.
    const f=queueFixture();f.guard.attachInputInspection(async()=>null,async()=>true);
    await f.guard.set("a",{mode:"draft-aware"},"operator","protect input");
    await f.guard.lifecycle(["a"],async()=>{
      if(noted)f.guard.noteFreshLifecyclePane("a","staging:%1");
      f.db.prepare("UPDATE bindings SET tmux_pane='seat:%1' WHERE node_id='a'").run();f.guard.rebindLifecycle("a");
      f.guard.moveFreshLifecyclePane("a","staging:%1","seat:%1");
      expect(f.guard.needsInputCheck("a")).toBe(!noted);
    });
    f.db.close();
  });
  it("private probe exemption requires fresh allocation, never an existing managed or recycled pane", async () => {
    const f=transportFixture();await f.guard.set("a",true,"person","draft");
    expect(await f.tmux.createProbeSession("a")).toMatchObject({ok:false,code:"guard_target_managed"});
    expect(f.commands).toEqual([]);
    vi.mocked(f.tmux.listPanes).mockResolvedValue([{id:"%probe"} as never]);
    expect(await f.tmux.createProbeSession("private-probe")).toEqual({ok:true});
    expect(await f.tmux.sendKeys("private-probe",["Enter"])).toEqual({ok:true});
    const count=f.commands.length;
    vi.mocked(f.tmux.listPanes).mockResolvedValue([{id:"%recycled"} as never]);
    expect(await f.tmux.sendText("private-probe","bad")).toMatchObject({ok:false});
    expect(await f.tmux.killSession("private-probe")).toMatchObject({ok:false});
    expect(f.commands).toHaveLength(count);f.db.close();
  });
});

function queueFixture() {
  const db = cloneAllMigrationsTestDb();
  db.exec(`INSERT INTO rigs(id,name) VALUES ('rig','test');
    INSERT INTO nodes(id,rig_id,logical_id) VALUES ('a','rig','worker'),('b','rig','sibling');
    INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('ba','a','worker@test','%1'),('bb','b','sibling@test','%2');
    INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('ga','a',1,'g1','fresh'),('gb','b',1,'g2','fresh');`);
  const guard = new SeatDeliveryGuard(db, name=>resolveGuardTarget(db,name));
  const writes:string[]=[];
  const tmux = new TmuxAdapter(async command=>{writes.push(command);return "";}); tmux.deliveryGuard=guard;
  const rigRepo=new RigRepository(db), sessionRegistry=new SessionRegistry(db);
  db.exec("INSERT INTO sessions(id,node_id,session_name,status) VALUES ('sa','a','worker@test','running'),('sb','b','sibling@test','running');");
  vi.spyOn(tmux,"probeSession").mockResolvedValue({state:"present"});
  vi.spyOn(tmux,"getPaneCommand").mockResolvedValue("bash");
  vi.spyOn(tmux,"listPanes").mockImplementation(async name=>[{id:guard.target(name).pane!} as never]);
  const transport=new SessionTransport({db,tmuxAdapter:tmux,rigRepo,sessionRegistry,sleep:async()=>{}});
  const bus=new EventBus(db), outbox=new OutboxHandler(db);
  const repo=new QueueRepository(db,bus,{validateRig:()=>true,transport,loadHumanRegistry:()=>({ok:true,entities:[],warnings:[]})});
  repo.attachOutbox(outbox);
  return {db,guard,transport,outbox,bus,repo,writes,tmux,rigRepo,sessionRegistry};
}

function fenceQueueWake(db: Database.Database, id: string): void {
  db.exec(`INSERT INTO queue_transfer_ledger (record_id, side, kind, transfer_id, archive_digest, origin_host_id,
    origin_minted_at, destination_host_id, authorization_digest, mapping_digest, actor, recorded_at)
    VALUES ('rel', 'origin', 'relinquished', 'transfer', 'digest', 'origin', 'minted', 'target', 'auth', 'map', 'operator', '1')`);
  db.prepare(`INSERT INTO queue_transfer_relinquished (qitem_id, record_id, archive_digest, destination_host_id, source_state)
    VALUES (?, 'rel', 'digest', 'target', 'pending')`).run(id);
}

describe("queue transfer fencing during a seat lease wait", () => {
  it("does not paste a legacy nudge fenced after entering transport", async () => {
    const f = queueFixture();
    try {
      const row = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "work", nudge: false });
      const pasted = vi.spyOn(f.tmux, "sendText").mockResolvedValue({ ok: true });
      const release = signal();
      const entered = signal();
      const lease = f.guard.operation("worker@test", async () => { entered.release(); await release.ready; });
      await entered.ready;
      const delivery = f.repo.maybeNudge(row.qitemId, "worker@test", true);
      try { fenceQueueWake(f.db, row.qitemId); } finally { release.release(); await Promise.all([lease, delivery]); }
      expect(pasted).not.toHaveBeenCalled();
    } finally { f.db.close(); }
  });
  it.each([
    { held: false, groupSize: 1, fencedIndex: 0 },
    { held: true, groupSize: 1, fencedIndex: 0 },
    { held: false, groupSize: 2, fencedIndex: 1 },
    { held: true, groupSize: 2, fencedIndex: 1 },
    { held: false, groupSize: 2, fencedIndex: 0 },
  ])("excludes a fenced member (held=$held, group=$groupSize, index=$fencedIndex)", async ({ held, groupSize, fencedIndex }) => {
    const f = queueFixture();
    const ids = await Promise.all(Array.from({ length: groupSize }, async () => {
      const row = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "work", nudge: false });
      f.repo.stageWakeIntent(row.qitemId, "sender@test", "worker@test", null, true);
      f.db.prepare("UPDATE outbox_entries SET tags = ? WHERE audit_pointer = ?").run(JSON.stringify(["queue:return:common"]), row.qitemId);
      return row.qitemId;
    }));
    if (held) await f.guard.set("a", true, "person", "pause");
    const release = signal();
    const entered = signal();
    const lease = f.guard.operation("worker@test", async () => { entered.release(); await release.ready; },
      async () => { entered.release(); await release.ready; });
    await entered.ready;
    const pasted = vi.spyOn(f.tmux, "sendText").mockResolvedValue({ ok: true });
    const delivery = f.repo.deliverWakeForSuccessor(ids[0]!, "worker@test", true, "sender@test");
    try {
      expect(ids.map(id => f.outbox.getById(`wake-intent-${id}`)?.deliveryState)).toEqual(ids.map(() => "sending"));
      fenceQueueWake(f.db, ids[fencedIndex]!);
      release.release();
      await delivery;
      const live = ids.filter((_, i) => i !== fencedIndex);
      expect(pasted.mock.calls.map(([, text]) => text)).toEqual(held ? [] : live.map(id => expect.stringContaining(id)));
      for (const [, text] of pasted.mock.calls) expect(text).not.toContain(ids[fencedIndex]);
      expect(f.outbox.heldForNode("a").items.map(item => item.auditPointer)).toEqual(held ? live : []);
      expect(f.outbox.getById(`wake-intent-${ids[fencedIndex]}`)?.deliveryState).toBe("pending");
    } finally {
      release.release();
      await Promise.allSettled([lease, delivery]);
      f.db.close();
    }
  });
});

describe("real queue transaction and retained delivery",()=>{
  async function createWithFullHeldQuota() {
    const f=queueFixture();
    try {
      await f.guard.set("a",true,"person","draft");
      // Other senders fill the quota; the creator holds nothing there, so its wake has no room (#2430).
      for(let i=0;i<100;i++) f.outbox.retain({outboxId:`full${i}`,senderSession:`filler-${i}@test`,destinationSession:"worker@test",body:"held"},f.guard.target("a"));
      const row=await f.repo.create({sourceSession:"sender@test",destinationSession:"worker@test",body:"keep this task"});
      expect(f.repo.getById(row.qitemId)!.body).toBe("keep this task");
      expect(row.lastNudgeResult).toMatch(/^failed:.*quota/i);
      expect(f.db.prepare("SELECT count(*) n FROM queue_items").get()).toEqual({n:1});
      expect(f.outbox.heldForNode("a").total).toBe(100);
      expect(f.outbox.getById(`wake-intent-${row.qitemId}`)).toBeNull();
      expect(f.writes).toEqual([]);
      return row;
    } finally { f.db.close(); }
  }
  it("ordinary create survives full held quota without bypassing retention limits",async()=>{
    await createWithFullHeldQuota();
  });
  it("ordinary create full-quota receipt names the unretained wake",async()=>{
    const row=await createWithFullHeldQuota();
    expect(row.lastNudgeResult).toContain("wake not retained");
  });
  // #2430 reverses the earlier contract here, which rolled the whole handoff back: a full held quota is about one
  // seat's pane, and the row is durable, so the work moves and only its wake is recorded as not retained.
  it("a handoff to a seat whose held quota is full still moves the work, its wake recorded as not retained",async()=>{
    const f=queueFixture();const source=await f.repo.create({sourceSession:"sender@test",destinationSession:"relay@test",body:"work",nudge:false});
    await f.guard.set("a",true,"person","draft");
    for(let i=0;i<100;i++) f.outbox.retain({outboxId:`full${i}`,senderSession:`filler-${i}@test`,destinationSession:"worker@test",body:"held"},f.guard.target("a"));
    const {closed,created}=await f.repo.handoff({qitemId:source.qitemId,fromSession:"relay@test",toSession:"worker@test"});
    expect(f.repo.getById(closed.qitemId)!.state).toBe("handed-off");
    expect(f.repo.getById(created.qitemId)).toMatchObject({state:"pending",destinationSession:"worker@test",body:"work",
      lastNudgeResult:expect.stringMatching(/^failed:wake not retained: Held-message quota is full/)});
    expect(f.outbox.getById(`wake-intent-${created.qitemId}`)).toBeNull();
    expect(f.outbox.heldForNode("a").total).toBe(100);
    expect(f.writes).toEqual([]);f.db.close();
  });
  it("a mission control handoff to a seat whose held quota is full moves the work too, as a queue handoff does",async()=>{
    const f=queueFixture();const source=await f.repo.create({sourceSession:"sender@test",destinationSession:"relay@test",body:"work",nudge:false});
    await f.guard.set("a",true,"person","draft");
    for(let i=0;i<100;i++) f.outbox.retain({outboxId:`full${i}`,senderSession:`filler-${i}@test`,destinationSession:"worker@test",body:"held"},f.guard.target("a"));
    const contract=new MissionControlWriteContract({db:f.db,eventBus:f.bus,queueRepo:f.repo,actionLog:new MissionControlActionLog(f.db)});
    const result=await contract.act({verb:"handoff",qitemId:source.qitemId,actorSession:"human@test",destinationSession:"worker@test"});
    expect(f.repo.getById(source.qitemId)!.state).toBe("handed-off");
    expect(f.repo.getById(result.createdQitemId!)).toMatchObject({state:"pending",destinationSession:"worker@test",body:"work",
      lastNudgeResult:expect.stringMatching(/^failed:wake not retained: Held-message quota is full/)});
    expect(f.outbox.heldForNode("a").total).toBe(100);f.db.close();
  });
  it("a queue notification to a seat at a full quota takes the place of its sender's held message there (#2430)",async()=>{
    const f=queueFixture();await f.guard.set("a",true,"person","draft");
    f.outbox.retain({outboxId:"older",senderSession:"sender@test",destinationSession:"worker@test",body:"older wake"},f.guard.target("a"));
    for(let i=1;i<100;i++) f.outbox.retain({outboxId:`full${i}`,senderSession:`filler-${i}@test`,destinationSession:"worker@test",body:"held"},f.guard.target("a"));
    const row=await f.repo.create({sourceSession:"sender@test",destinationSession:"worker@test",body:"new work"});
    const id=`wake-intent-${row.qitemId}`;
    expect(f.repo.getById(row.qitemId)!.lastNudgeResult).not.toMatch(/^failed/);
    expect(f.outbox.getById(id)!.deliveryState).toBe("retained");
    expect(f.outbox.coalescedInto(id)).toEqual(["older"]);
    expect(f.outbox.getById("older")).toMatchObject({deliveryState:"retired",retiredBy:"outbox@system",body:"older wake"});
    expect(f.outbox.heldForNode("a").total).toBe(100);expect(f.writes).toEqual([]);f.db.close();
  });
  it("handoff retains one audited intent without duplicate transport record or delivered label",async()=>{
    const f=queueFixture();const source=await f.repo.create({sourceSession:"sender@test",destinationSession:"relay@test",body:"work",nudge:false});
    await f.guard.set("a",true,"person","draft");
    const {created,closed}=await f.repo.handoff({qitemId:source.qitemId,fromSession:"relay@test",toSession:"worker@test"});
    expect(closed.state).toBe("handed-off");expect(created.state).toBe("pending");
    await vi.waitFor(()=>expect(f.repo.getById(created.qitemId)!.lastNudgeResult).toBe("retained:typing_guard"));
    const held=f.outbox.heldForNode("a");expect(held.total).toBe(1);
    expect(held.items[0]).toMatchObject({outboxId:`wake-intent-${created.qitemId}`,auditPointer:created.qitemId,deliveryState:"retained",deliveredAt:null,guardBinding:{nodeId:"a",occupant:"g1",pane:"%1"}});
    expect(held.items[0]!.body).toContain(created.qitemId);
    await f.repo.deliverWakeForSuccessor(created.qitemId,"worker@test",true,"relay@test");
    await f.guard.set("a",false,"person","new sends");
    expect(await f.repo.drainPendingWakeIntents()).toEqual({delivered:0,indeterminate:0,failed:0,retained:0});
    f.outbox.retire(held.items[0]!.outboxId,"person","read");
    expect(f.repo.getById(created.qitemId)!.state).toBe("pending");expect(f.writes).toEqual([]);f.db.close();
  });
  it("postcommit activation retains exact staged intent beyond quota, without fictional rollback",async()=>{
    const f=queueFixture();const source=await f.repo.create({sourceSession:"sender@test",destinationSession:"relay@test",body:"work",nudge:false});
    for(let i=0;i<100;i++) f.outbox.retain({outboxId:`full${i}`,senderSession:`filler-${i}@test`,destinationSession:"worker@test",body:"held"},f.guard.target("a"));
    let activation:Promise<unknown>|undefined;
    const off=f.bus.subscribe(event=>{if(event.type==="queue.handed_off") activation=f.guard.set("a",true,"person","postcommit");});
    const {created,closed}=await f.repo.handoff({qitemId:source.qitemId,fromSession:"relay@test",toSession:"worker@test"});
    await activation;off();expect(closed.state).toBe("handed-off");
    await vi.waitFor(()=>expect(f.repo.getById(created.qitemId)!.lastNudgeResult).toBe("retained:typing_guard"));
    expect(f.outbox.heldForNode("a").total).toBe(101);expect(f.outbox.getById(`wake-intent-${created.qitemId}`)!.body).toContain(created.qitemId);
    expect(f.writes).toEqual([]);f.db.close();
  });
  // A wake never sent follows its seat to the current occupant (same node and session): it's typed there once, not refused.
  // One already attempted for the earlier occupant isn't replayed: it stays bound to that occupant and is refused.
  it("pending coalesced members retain individual frozen bodies; a never-sent wake follows a changed occupant, an attempted one doesn't",async()=>{
    const f=queueFixture();const ids:string[]=[];
    for(let i=0;i<2;i++) {
      const item=await f.repo.create({sourceSession:"sender@test",destinationSession:"worker@test",body:`work${i}`,nudge:false});
      f.repo.stageWakeIntent(item.qitemId,"sender@test","worker@test",null,true);ids.push(`wake-intent-${item.qitemId}`);
      f.db.prepare("UPDATE outbox_entries SET tags=? WHERE outbox_id=?").run(JSON.stringify(["queue:return:common"]),ids[i]);
    }
    const bodies=ids.map(id=>f.outbox.getById(id)!.body);
    await f.guard.set("a",true,"person","pause");await f.repo.drainPendingWakeIntents();
    for(let i=0;i<2;i++) expect(f.outbox.getById(ids[i]!)!).toMatchObject({body:bodies[i],deliveryState:"retained",deliveredAt:null});
    expect(f.outbox.heldForNode("a").total).toBe(2);expect(f.writes).toEqual([]);
    const item=await f.repo.create({sourceSession:"sender@test",destinationSession:"sibling@test",body:"old generation",nudge:false});
    f.repo.stageWakeIntent(item.qitemId,"sender@test","sibling@test",null,true);
    const tried=await f.repo.create({sourceSession:"sender@test",destinationSession:"sibling@test",body:"tried before",nudge:false});
    f.repo.stageWakeIntent(tried.qitemId,"sender@test","sibling@test",null,true);
    f.db.prepare("UPDATE outbox_entries SET delivery_state='failed' WHERE outbox_id=?").run(`wake-intent-${tried.qitemId}`);
    f.db.prepare("INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('gb2','b',2,'new','fresh')").run();
    await f.repo.drainPendingWakeIntents();
    // Typed into the new occupant's pane once; this fixture's pane can't confirm it landed, so it reads sent, unconfirmed.
    expect(f.outbox.getById(`wake-intent-${item.qitemId}`)!).toMatchObject({deliveryState:"indeterminate",guardBinding:{nodeId:"b",session:"sibling@test",pane:"%2",occupant:"new"}});
    expect(f.repo.getById(item.qitemId)!.lastNudgeResult).not.toMatch(/identity changed/);
    expect(f.writes.filter(w=>w.startsWith("tmux paste-buffer -t '%2'")).length).toBe(1);
    expect(f.outbox.getById(`wake-intent-${tried.qitemId}`)!).toMatchObject({deliveryState:"failed",guardBinding:{occupant:"g2"}});
    expect(f.repo.getById(tried.qitemId)!.lastNudgeResult).toContain("identity changed");
    expect(f.writes.filter(w=>w.startsWith("tmux send-keys")).length).toBe(1);f.db.close();
  });
});

function httpFixture() {
  const f=queueFixture();const app=new Hono();
  app.use("*",async(c,next)=>{
    c.set("tmuxAdapter" as never,f.tmux);c.set("rigRepo" as never,f.rigRepo);
    c.set("sessionRegistry" as never,f.sessionRegistry);c.set("eventBus" as never,f.bus);
    c.set("sessionTransport" as never,f.transport);c.set("outboxHandler" as never,f.outbox);await next();
  });
  app.route("/api/rigs",rigsRoutes);app.route("/api/seat",seatRoutes);app.route("/api/transport",transportRoutes());
  const post=async(path:string,body:unknown)=>app.request(path,{method:"POST",headers:{"content-type":"application/json","x-openrig-session":"human@test"},body:JSON.stringify(body)});
  return {...f,app,post};
}
describe("supported route effects and lifecycle preflight",()=>{
  it("enable/read/send/retire/read-by-ID/disable exposes actual custody once, no body actor override",async()=>{
    const f=httpFixture();
    expect((await f.post("/api/seat/set-typing-guard/worker@test",{enabled:true,reason:"draft"})).status).toBe(200);
    const status=await (await f.app.request("/api/seat/status/worker@test")).json();expect(status.typingGuard).toMatchObject({desired:true,effective:true,heldCount:0});
    for(let i=0;i<2;i++) {
      const r=await f.post("/api/transport/send",{session:"worker@test",text:"message",deliveryId:"http-id",actorSession:"spoof@test",verify:true,force:true});
      expect(r.status).toBe(200);expect(await r.json()).toMatchObject({outcome:"retained",sent:false,outboxIds:["http-id"]});
    }
    expect(f.outbox.getById("http-id")!).toMatchObject({senderSession:"human@test",deliveryState:"retained",deliveredAt:null});
    expect(f.db.prepare("SELECT count(*) n FROM outbox_entries").get()).toEqual({n:1});
    expect((await f.post("/api/transport/send",{session:"worker@test",text:"",submitOnly:true})).status).toBe(409);
    const list=await (await f.app.request("/api/seat/held-messages/worker@test")).json();expect(list.total).toBe(1);
    expect((await f.post("/api/seat/retire-held-message/sibling@test/http-id",{reason:"read"})).status).toBe(404);
    expect((await f.post("/api/seat/retire-held-message/worker@test/http-id",{reason:"read outside pane"})).status).toBe(200);
    const retired=await (await f.app.request("/api/seat/held-messages/worker@test?id=http-id")).json();
    expect(retired.entry).toMatchObject({deliveryState:"retired",body:"message",retiredBy:"human@test",retirementReason:"read outside pane",deliveredAt:null});
    await f.post("/api/seat/set-typing-guard/worker@test",{enabled:false,reason:"new sends"});
    expect(f.writes).toEqual([]);expect(f.db.prepare("SELECT count(*) n FROM seat_delivery_guard_changes").get()).toEqual({n:2});f.db.close();
  });
  it("broadcast and concurrent senders retain protected targets while sibling normal send remains active",async()=>{
    const f=httpFixture();await f.guard.set("a",true,"person","draft");
    const r=await f.post("/api/transport/broadcast",{sessions:["worker@test","sibling@test"],text:"broadcast",force:true});
    expect(r.status).toBe(200);expect(await r.json()).toMatchObject({total:2,sent:1,retained:1,failed:0});
    expect(f.writes.some(x=>x.includes("%2"))).toBe(true);expect(f.writes.some(x=>x.includes("%1"))).toBe(false);
    await Promise.all(["first","second"].map(actor=>f.transport.send("worker@test",actor,{actorSession:actor,deliveryId:actor})));
    expect(f.outbox.heldForNode("a").total).toBe(3);f.db.close();
  });
  it("remove refuses before fallback queue mutation and any terminal effect",async()=>{
    const f=queueFixture();const work=await f.repo.create({sourceSession:"sender@test",destinationSession:"worker@test",body:"owned",nudge:false});
    const lifecycle=new RigLifecycleService({db:f.db,rigRepo:f.rigRepo,sessionRegistry:f.sessionRegistry,discoveryRepo:new DiscoveryRepository(f.db),eventBus:f.bus,queueRepo:f.repo,tmuxAdapter:f.tmux});
    await f.guard.set("a",true,"person","draft");
    await expect(lifecycle.removeNode("rig","a",{fallbackDestination:"sibling@test"})).rejects.toMatchObject({code:"typing_guard_enabled"});
    expect(f.repo.getById(work.qitemId)!.destinationSession).toBe("worker@test");
    expect(f.rigRepo.getRig("rig")!.nodes).toHaveLength(2);expect(f.writes).toEqual([]);f.db.close();
  });
  it("reopens persisted preference/retention and reconciles attempted wakes without replay",async()=>{
    const f=queueFixture();await f.guard.set("a",true,"person","draft");await f.transport.send("worker@test","held",{deliveryId:"survivor"});
    f.outbox.record({outboxId:"wake-intent-crash",senderSession:"s",destinationSession:"worker@test",body:"attempted"});f.outbox.claimForDelivery("wake-intent-crash");
    const db=new Database(f.db.serialize());f.db.close();
    const guard=new SeatDeliveryGuard(db,name=>resolveGuardTarget(db,name));guard.recoverActivation();
    const outbox=new OutboxHandler(db);expect(guard.preference("a")).toMatchObject({desired:true,effective:true});
    outbox.reconcileAbandonedSending("wake-intent-");expect(outbox.getById("wake-intent-crash")!.deliveryState).toBe("indeterminate");
    expect(outbox.getById("survivor")!).toMatchObject({deliveryState:"retained",body:"held"});expect(outbox.listPending("")).toEqual([]);db.close();
  });
});

it("automatic reminder records retained custody and no delivered fire or input",async()=>{
  const f=queueFixture();await f.guard.set("a",true,"person","draft");
  const jobs=new WatchdogJobsRepository(f.db), history=new WatchdogHistoryLog(f.db);
  const job=jobs.register({policy:"periodic-reminder",targetSession:"worker@test",specYaml:"target:\n  session: worker@test\nmessage: reminder\n",intervalSeconds:60,registeredBySession:"sender@test"});
  const attempts:string[]=[];
  const engine=new WatchdogPolicyEngine({jobsRepo:jobs,historyLog:history,eventBus:f.bus,resolveTargetGeneration:()=>"g1",onWakeAttempt:x=>{attempts.push(x.deliveryStatus);},
    deliver:async(request,source)=>{
      const id=`guard-watchdog-${source.occurrenceId}`;
      const body=f.outbox.getById(id)?.body??formatWatchdogDeliveryMessage(source,request.message);
      const result=await f.transport.send(request.targetSession,body,{deliveryId:id,actorSession:"watchdog@system",auditPointer:source.jobId});
      return {status:result.outcome==="retained"?"retained":result.ok?"ok":"failed",outboxIds:result.outboxIds};
    }});
  const result=await engine.evaluate(job);
  expect(result.delivery?.status).toBe("retained");expect(result.history).toMatchObject({outcome:"skipped",skipReason:"typing_guard_retained",deliveryStatus:"retained"});
  expect(result.history!.evaluationNotes).toMatchObject({retainedNotDelivered:true});
  expect(attempts).toEqual(["retained"]);expect(f.outbox.heldForNode("a").items[0]!.auditPointer).toBe(job.jobId);
  expect(f.writes).toEqual([]);f.db.close();
});

 it("whole lifecycle refuses launch, teardown, stop, clean and delete before effects with typed HTTP refusal",async()=>{
  const f=httpFixture();await f.guard.set("a",true,"person","draft");
  const snapshot={db:f.db,capture:vi.fn()} as never;
  const launcher=new NodeLauncher({db:f.db,rigRepo:f.rigRepo,sessionRegistry:f.sessionRegistry,eventBus:f.bus,tmuxAdapter:f.tmux});
  const teardown=new RigTeardownOrchestrator({db:f.db,rigRepo:f.rigRepo,sessionRegistry:f.sessionRegistry,eventBus:f.bus,tmuxAdapter:f.tmux,snapshotCapture:snapshot});
  await expect(launcher.launchNode("rig","worker")).rejects.toMatchObject({code:"typing_guard_enabled"});
  await expect(teardown.teardown("rig",{delete:true,force:true})).rejects.toMatchObject({code:"typing_guard_enabled"});
  for(const verb of ["stop","clean","launch"]) {
    const res=await f.post(`/api/seat/${verb}/worker@test`,{reason:"test",fresh:true,stop:true});
    expect(res.status).toBe(409);expect(await res.json()).toMatchObject({code:"typing_guard_enabled"});
  }
  const down=new Hono();down.use("*",async(c,next)=>{c.set("teardownOrchestrator" as never,teardown);await next();});down.route("/",downRoutes);
  expect((await down.request("/",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({rigId:"rig",delete:true,force:true})})).status).toBe(409);
  expect((await f.app.request("/api/rigs/rig",{method:"DELETE"})).status).toBe(409);
  expect(f.rigRepo.getRig("rig")!.nodes).toHaveLength(2);expect(f.writes).toEqual([]);expect((snapshot as any).capture).not.toHaveBeenCalled();f.db.close();
 });
 it("fresh launch off rebinds the original lease, then protection prevents lifecycle and stale writes",async()=>{
  const f=queueFixture();f.db.exec("INSERT INTO nodes(id,rig_id,logical_id) VALUES ('c','rig','fresh');");
  vi.mocked(f.tmux.listPanes).mockImplementation(async name=>[{id:name==="r00-test-fresh"?"%3":f.guard.target(name).pane!} as never]);
  const launcher=new NodeLauncher({db:f.db,rigRepo:f.rigRepo,sessionRegistry:f.sessionRegistry,eventBus:f.bus,tmuxAdapter:f.tmux});
  const launched=await launcher.launchNode("rig","fresh");expect(launched.ok).toBe(true);
  expect(f.guard.target("c")).toMatchObject({pane:"%3",session:"r00-test-fresh"});
  await f.guard.set("c",true,"person","draft");const count=f.writes.length;
  expect(await f.tmux.sendText("r00-test-fresh","no")).toMatchObject({ok:false,code:"typing_guard_enabled"});expect(f.writes).toHaveLength(count);f.db.close();
 });
 it("guarded session termination binds the immutable session ID, never recycled name",async()=>{
  const {db,guard}=fixture();const commands:string[]=[];
  const tmux=new TmuxAdapter(async command=>{commands.push(command);return command.startsWith("tmux show-environment")?"OPENRIG_NODE_ID=a\n":command.startsWith("tmux display-message")?"$123|4242|1700000000\n":"";});tmux.deliveryGuard=guard;
  vi.spyOn(tmux,"listPanes").mockResolvedValue([{id:"%1"} as never]);
  expect(await guard.lifecycle(["a"],()=>tmux.killSession("a"))).toEqual({ok:true});
  expect(commands.at(-1)).toMatch(/^tmux if-shell -F -t '\$123' '#\{&&:#\{==:#\{session_id\},\$123\},#\{&&:#\{==:#\{pid\},4242\},#\{==:#\{start_time\},1700000000\}\}\}' 'kill-session -t .*\$123.*' 'display-message -p openrig-stop-target-changed'$/);db.close();
 });

 it("failed first binding compensates only its proven fresh session under the same lifecycle lease",async()=>{
  const f=queueFixture();f.db.exec("INSERT INTO nodes(id,rig_id,logical_id) VALUES ('c','rig','fresh');");
  const commands:string[]=[];const tmux=new TmuxAdapter(async command=>{commands.push(command);return command.startsWith("tmux show-environment")?"OPENRIG_NODE_ID=c\n":command.startsWith("tmux display-message")?"$44|4242|1700000000\n":"";});tmux.deliveryGuard=f.guard;
  vi.spyOn(tmux,"listPanes").mockResolvedValue([{id:"%3"} as never]);
  vi.spyOn(f.bus,"persistWithinTransaction").mockImplementation(()=>{throw Error("injected DB failure");});
  const launcher=new NodeLauncher({db:f.db,rigRepo:f.rigRepo,sessionRegistry:f.sessionRegistry,eventBus:f.bus,tmuxAdapter:tmux});
  expect(await launcher.launchNode("rig","fresh")).toMatchObject({ok:false,code:"db_error"});
  expect(commands.at(-1)).toMatch(/^tmux if-shell -F -t '\$44' .*#\{==:#\{pid\},4242\}.*kill-session -t .*\$44/);expect(f.guard.target("c").pane).toBeNull();f.db.close();
 });
 it("private probe termination uses only its positively allocated session identity",async()=>{
  const {db,guard}=fixture();const commands:string[]=[];
  const tmux=new TmuxAdapter(async command=>{commands.push(command);return command.startsWith("tmux show-environment")?"OPENRIG_NODE_ID=none\n":command.startsWith("tmux display-message")?"$55|4242|1700000000\n":"";});tmux.deliveryGuard=guard;
  vi.spyOn(tmux,"listPanes").mockResolvedValue([{id:"%55"} as never]);
  expect(await tmux.createProbeSession("probe")).toEqual({ok:true});expect(await tmux.killSession("probe")).toEqual({ok:true});
  expect(commands.at(-1)).toMatch(/^tmux if-shell -F -t '\$55' .*#\{==:#\{pid\},4242\}.*kill-session -t .*\$55/);const count=commands.length;
  expect(await tmux.sendKeys("probe",["Enter"])).toMatchObject({ok:false});expect(commands).toHaveLength(count);db.close();
 });

 it("claim hint is one retained notification, not an injected adoption message",async()=>{
  const f=queueFixture();await f.guard.set("a",true,"person","draft");
  const claim=new ClaimService({db:f.db,rigRepo:f.rigRepo,sessionRegistry:f.sessionRegistry,discoveryRepo:new DiscoveryRepository(f.db),eventBus:f.bus,tmuxAdapter:f.tmux});
  for(let i=0;i<2;i++)await (claim as any).deliverClaimHint("worker@test",{rigName:"test",logicalId:"worker"});
  expect(f.outbox.heldForNode("a").total).toBe(1);expect(f.outbox.heldForNode("a").items[0]).toMatchObject({senderSession:"claim@system",deliveryState:"retained",deliveredAt:null});
  expect(f.writes).toEqual([]);f.db.close();
 });
 it("broker explicit human text survives while its automatic redraw and compaction refuse",async()=>{
  const f=queueFixture();await f.guard.set("a",true,"person","draft");
  const broker=new TerminalSessionBroker("worker@test",f.tmux);
  await broker.input({type:"text",text:"human draft"});
  expect(f.writes.filter(command=>command.includes("paste-buffer"))).toHaveLength(1);
  expect(f.writes.some(command=>command.includes("send-keys"))).toBe(false);const count=f.writes.length;
  expect(await f.tmux.sendKeys("worker@test",["",""])).toMatchObject({ok:false,code:"typing_guard_enabled"});
  const settings={
    resolveClaudeCompactionPolicy:()=>({enabled:true,thresholdPercent:80,preCompactInstruction:"prep",compactInstruction:"",messageInline:"",messageFilePath:"",postRestoreAuditInstruction:"audit"}),
    resolveOne:()=>{throw Error("unexpected individual setting read while guarded");},
  } as never;
  const enforcer=new ClaudeCompactionEnforcer(settings,f.transport,{openrigHome:process.env.OPENRIG_HOME});
  const input={sessionName:"worker@test",runtime:"claude-code",usedPercentage:99};
  expect(await enforcer.maybeAutoCompact(input)).toMatchObject({triggered:false,reason:"typing_guard_enabled"});
  expect(await enforcer.triggerManualCompact(input,{operatorInitiated:true})).toMatchObject({triggered:false,reason:"typing_guard_enabled"});
  expect(f.writes).toHaveLength(count);f.db.close();
 });
 it("model notice channels label retained custody and reuse producer identity without delivery claim",async()=>{
  const f=queueFixture();await f.guard.set("a",true,"person","draft");const recorded:any[]=[];
  const monitor=new ModelDivergenceMonitor({listPinnedSeats:()=>[{nodeId:"b",sessionName:"sibling@test",rigId:"rig",rigName:"test",runtime:"codex",pinnedModel:"gpt-5.1-codex-mini",generation:"g2"}],
   readEffectiveModel:()=>({ok:true,model:"gpt-5.4-mini"}),resolveOrchSeats:()=>["worker@test"],resolveOperatorSeat:()=>null,resolveOversightSeat:()=>null,recordProclamation:p=>recorded.push(p),warn:()=>{},
   sendToSession:async(target,message,id)=>{
    const result=await f.transport.send(target,f.outbox.getById(id!)?.body??message,{deliveryId:id,actorSession:"model-monitor@system",auditPointer:id});return {ok:result.ok,outcome:result.outcome};
   }});
  await monitor.checkOnce();expect(recorded).toHaveLength(1);expect(recorded[0].channels[0]).toMatchObject({status:"retained",target:"worker@test"});
  await monitor.checkOnce();expect(f.outbox.heldForNode("a").total).toBe(1);expect(f.writes).toEqual([]);f.db.close();
 });

 it("two wake drainers preserve one original intent without duplicate retained ownership",async()=>{
  const f=queueFixture();const item=await f.repo.create({sourceSession:"sender@test",destinationSession:"worker@test",body:"work",nudge:false});
  f.repo.stageWakeIntent(item.qitemId,"sender@test","worker@test",null,true);const id=`wake-intent-${item.qitemId}`;const body=f.outbox.getById(id)!.body;
  await f.guard.set("a",true,"person","draft");await Promise.all([f.repo.drainPendingWakeIntents(),f.repo.drainPendingWakeIntents()]);
  expect(f.outbox.heldForNode("a").items.map(entry=>entry.outboxId)).toEqual([id]);expect(f.outbox.getById(id)).toMatchObject({body,deliveryState:"retained",deliveredAt:null});expect(f.writes).toEqual([]);f.db.close();
 });
