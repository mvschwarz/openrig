import { MissionControlReadLayer } from "../src/domain/mission-control/mission-control-read-layer.js";
import { MissionControlFleetCliCapability } from "../src/domain/mission-control/mission-control-fleet-cli-capability.js";
import { ViewProjector } from "../src/domain/view-projector.js";
import { writeSeatRecapAt } from "../src/domain/context-packs/seat-recap-store.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { seatRoutes } from "../src/routes/seat.js";
import { nodesRoutes } from "../src/routes/sessions.js";
import { mcpTokenFilePath, readStoredGrants } from "../src/domain/mcp-grant-store.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { SeatAddressIdentity } from "../src/domain/seat-address-identity.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { SeatRenameLifecycle } from "../src/domain/seat-rename-lifecycle.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { ClaudeCompactionEnforcer } from "../src/domain/claude-compaction-enforcer.js";
import { resolveSeatRef } from "../src/routes/context-check.js";
import { getSelfHostId, setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { ThreadSeatMap } from "../src/domain/gateway/slack/thread-seat-map.js";
import { whoamiRoutes } from "../src/routes/whoami.js";
import { WhoamiService } from "../src/domain/whoami-service.js";
import { TranscriptStore } from "../src/domain/transcript-store.js";
import { subscribe, listSubscriptions } from "../src/domain/stream-subscriptions.js";
import { DEFAULT_CONFIG, configPathFor, loadConfig, saveConfig } from "../src/domain/gateway/slack/config.js";
import { applySeatRenameConfigMove } from "../src/domain/seat-rename-config.js";

describe("the native rename API", () => {
  let db: Database.Database, home: string, rigId: string, nodeId: string;
  let rigs: RigRepository, sessions: SessionRegistry, queue: QueueRepository, tmux: TmuxAdapter, app: Hono;
  let mcReadLayer: MissionControlReadLayer;
  const invalidate = vi.fn(), beforeMove = vi.fn(), pending = vi.fn(() => null);
  const source = "dev-maker@demo", destination = "build-maker@demo";
  const add = (id: string, address: string) => {
    const [namespace, member] = id.split(".") as [string, string];
    const pods = new PodRepository(db), pod = pods.getPodByNamespace(rigId, namespace) ?? pods.createPod(rigId, namespace, namespace);
    const node = rigs.addNode(rigId, id, { runtime: "claude-code", podId: pod.id, cwd: join(home, "project"),
      launchRecipe: { version: 1, rigRoot: join(home, "specs"), rigSpec: { version: "1", name: "demo", pods: [
        { id: namespace, label: namespace, members: [{ id: member, agentRef: "worker", profile: "default", runtime: "claude-code", cwd: join(home, "project") }], edges: [] }], edges: [] } } });
    const session = sessions.registerSession(node.id, address);
    sessions.updateStatus(session.id, "running"); sessions.markIntentionallyStopped(session.id);
    return node;
  };
  const request = (body: unknown) => app.request("/api/seat/rename", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const fakeGrants = () => ({ principals: [{ name: "local-reader", tokenSha256: "made-up-only", seat: source,
    peerSeats: [source, "dev-peer@demo"], rigs: ["demo"], roots: ["/kept"], objects: { queue: ["read"] }, readOnly: true, workspace: false, owner: false, createdAt: "fixture" }] });
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "rename-api-")); mkdirSync(join(home, "project"));
    vi.stubEnv("OPENRIG_HOME", home); vi.stubEnv("OPENRIG_TOPOLOGY_ROOT", join(home, "topology"));
    db = cloneAllMigrationsTestDb(); rigs = new RigRepository(db); sessions = new SessionRegistry(db);
    const eventBus = new EventBus(db); queue = new QueueRepository(db, eventBus, { validateRig: () => true });
    rigId = rigs.createRig("demo").id; nodeId = add("dev.maker", source).id;
    mcReadLayer = new MissionControlReadLayer({db,queueRepo:queue,viewProjector:new ViewProjector(db,eventBus),
      fleetCliCapability:new MissionControlFleetCliCapability({db,eventBus,rigRepo:rigs}),defaultOperatorSession:source});
    tmux = new TmuxAdapter(async () => { throw new Error("No real process is used"); });
    tmux.deliveryGuard = new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name));
    vi.spyOn(tmux, "probeSession").mockResolvedValue({ state: "absent" });
    invalidate.mockClear(); beforeMove.mockReset(); pending.mockReset().mockReturnValue(null);
    app = new Hono(); app.use("*", async (c, next) => {
      for (const [key, value] of Object.entries({ rigRepo: rigs, sessionRegistry: sessions, queueRepo: queue, eventBus, tmuxAdapter: tmux,
        compactionEnforcer: { getOwedRestore: pending, getPreparationState: () => null, invalidateOccupant: beforeMove },
        missionControlReadLayer: mcReadLayer, occupantInvalidator: { invalidateRetiringOccupant: invalidate } })) c.set(key as never, value);
      await next();
    }); app.route("/api/seat", seatRoutes);
    writeFileSync(mcpTokenFilePath(home), JSON.stringify(fakeGrants()));
  });
  afterEach(() => { setSelfHostId(null); db.close(); vi.unstubAllEnvs(); vi.restoreAllMocks(); rmSync(home, { recursive: true, force: true }); });

  it("carries Mission Control's running operator binding while ordinary setting edits keep main's cached behavior", async () => {
    const settings=new SettingsStore(join(home,"config.json"));settings.set("workspace.operator_seat_name",source);
    const row=await queue.create({sourceSession:"dev-peer@demo",destinationSession:source,body:"Needs operator",summary:"Choose a role",evidenceRef:"https://example.test/role",tier:"human-gate",nudge:false});
    expect((await mcReadLayer.readView("my-queue")).rows.map(row=>row.qitemId)).toContain(row.qitemId);
    expect((await request({source,to:"build.maker",renameId:"live-mc",reason:"role",operator:"owner@demo"})).status).toBe(200);
    expect(mcReadLayer.getDefaultOperatorSession()).toBe(destination);
    expect((await mcReadLayer.readView("my-queue")).rows.map(row=>row.qitemId)).toContain(row.qitemId);
    settings.set("workspace.operator_seat_name","another@demo");
    expect(mcReadLayer.getDefaultOperatorSession()).toBe(destination);
  });

  it("allows an actor-free read-only preview while apply still needs an actor", async () => {
    const preview = await request({ source, to: "build.maker", dryRun: true });
    expect(preview.status).toBe(200);
    expect(db.prepare("SELECT COUNT(*) AS n FROM seat_renames").get()).toEqual({ n: 0 });
    expect((await request({ source, to: "build.maker", renameId: "missing-actor", reason: "role" })).status).toBe(400);
  });

  const unrelatedSlack = () => {
    const cfg = { ...DEFAULT_CONFIG, inboundDestination: source,
      secretsEnvFile: "/fixture/other-seat.env", queueUrl: "https://fixture.invalid/other-queue",
      channelMap: [{ match: "dev-other@other", channel: "C_UNRELATED_SEAT" }], futureField: "unrelated-authored-value" };
    saveConfig(cfg, home);
  };
  const expectNoSlackSnapshot = (value: unknown) => {
    const text = JSON.stringify(value);
    for (const unrelated of ["/fixture/other-seat.env", "https://fixture.invalid/other-queue", "C_UNRELATED_SEAT", "unrelated-authored-value", '"previous":'])
      expect(text).not.toContain(unrelated);
  };

  it("keeps unrelated Slack configuration out of an actor-free preview", async () => {
    unrelatedSlack();
    const response = await request({ source, to: "build.maker", dryRun: true });
    expect(response.status).toBe(200);
    const preview = await response.json();
    expect(preview.moves).toContainEqual({ kind: "slack", key: "inboundDestination", file: configPathFor(home), from: source, to: destination });
    expectNoSlackSnapshot(preview);
    expect(db.prepare("SELECT COUNT(*) AS n FROM seat_renames").get()).toEqual({ n: 0 });
  });

  it("keeps unrelated Slack configuration out of initial and retried receipts", async () => {
    unrelatedSlack();
    const body = { source, to: "build.maker", renameId: "private-receipt", reason: "role", operator: "owner@demo" };
    for (let i = 0; i < 2; i++) {
      const response = await request(body);
      expect(response.status).toBe(200);
      expectNoSlackSnapshot(await response.json());
    }
  });

  it("removes the private Slack snapshot from both journal columns after an interrupted save finishes", async () => {
    unrelatedSlack();
    const file = configPathFor(home), write = fs.writeFileSync;
    const fault = vi.spyOn(fs, "writeFileSync").mockImplementation((...args) => {
      if (args[0] === file) { write(file, '{"inboundDestination":'); throw new Error("interrupted real Slack save"); }
      return write(...args);
    });
    const body = { source, to: "build.maker", renameId: "private-journal", reason: "role", operator: "owner@demo" };
    expect((await request(body)).status).toBe(409);
    const pending = db.prepare("SELECT request_json,result_json,path_moves_pending FROM seat_renames WHERE rename_id=?").get(body.renameId) as
      { request_json: string; result_json: string; path_moves_pending: number };
    expect(pending.path_moves_pending).toBe(1);
    expect(JSON.parse(pending.request_json).plan.moves.find((m: { kind: string }) => m.kind === "slack").previous)
      .toMatchObject({ secretsEnvFile: "/fixture/other-seat.env", channelMap: [{ channel: "C_UNRELATED_SEAT" }] });
    expectNoSlackSnapshot(JSON.parse(pending.result_json));
    fault.mockRestore();
    const response = await request(body);
    expect(response.status).toBe(200);
    expectNoSlackSnapshot(await response.json());
    const finished = db.prepare("SELECT request_json,result_json,path_moves_pending FROM seat_renames WHERE rename_id=?").get(body.renameId) as typeof pending;
    expect(finished.path_moves_pending).toBe(0);
    expectNoSlackSnapshot(JSON.parse(finished.request_json));
    expectNoSlackSnapshot(JSON.parse(finished.result_json));
    expect(loadConfig(home, { strict: true })).toMatchObject({ inboundDestination: destination, secretsEnvFile: "/fixture/other-seat.env",
      channelMap: [{ match: "dev-other@other", channel: "C_UNRELATED_SEAT" }], futureField: "unrelated-authored-value" });
  });

  it("drops the private snapshot once Slack is saved even if a later completion step fails", async () => {
    unrelatedSlack();
    invalidate.mockImplementationOnce(() => { throw new Error("completion interrupted after Slack save"); });
    const body = { source, to: "build.maker", renameId: "private-after-save", reason: "role", operator: "owner@demo" };
    expect((await request(body)).status).toBe(409);
    const pending = db.prepare("SELECT request_json,result_json,path_moves_pending FROM seat_renames WHERE rename_id=?").get(body.renameId) as
      { request_json: string; result_json: string; path_moves_pending: number };
    expect(pending.path_moves_pending).toBe(1);
    expectNoSlackSnapshot(pending);
    expect(loadConfig(home, { strict: true }).inboundDestination).toBe(destination);
    expect((await request(body)).status).toBe(200);
  });

  it("does not change Mission Control when a hand edit removed its setting from the recorded moves", async () => {
    const settings = new SettingsStore(join(home, "config.json"));
    settings.set("workspace.operator_seat_name", "alex@external");
    const preview = await (await request({ source, to: "build.maker", dryRun: true })).json();
    expect(preview.moves.some((move: { key?: string }) => move.key === "workspace.operator_seat_name")).toBe(false);
    expect((await request({ source, to: "build.maker", renameId: "unrecorded-mc", reason: "role", operator: "owner@demo" })).status).toBe(200);
    expect(mcReadLayer.getDefaultOperatorSession()).toBe(source);
    expect(settings.resolveOne("workspace.operator_seat_name").value).toBe("alex@external");
  });

  it("preserves a running Mission Control binding that no longer names the old seat", async () => {
    const settings = new SettingsStore(join(home, "config.json"));
    settings.set("workspace.operator_seat_name", source);
    mcReadLayer.applySeatRenameMove(source, "alex@external");
    expect((await request({ source, to: "build.maker", renameId: "changed-cache", reason: "role", operator: "owner@demo" })).status).toBe(200);
    expect(settings.resolveOne("workspace.operator_seat_name").value).toBe(destination);
    expect(mcReadLayer.getDefaultOperatorSession()).toBe("alex@external");
  });

  it("previews and carries saved settings and Slack routes through their native writers", async () => {
    const settings=new SettingsStore(join(home,"config.json"));
    settings.set("agents.operator_session",source);
    saveConfig({...DEFAULT_CONFIG,inboundDestination:source,channelMap:[{match:source,channel:"C1",inbound:source}],
      outboundDestinations:[source,"dev-peer@demo"]},home);
    const preview=await request({source,to:"build.maker",dryRun:true});
    expect(preview.status).toBe(200);
    const plan=await preview.json();
    expect(plan.readiness.canApply).toBe(true);
    expect(plan.moves).toEqual(expect.arrayContaining([
      expect.objectContaining({kind:"setting",key:"agents.operator_session",from:source,to:destination}),
      expect.objectContaining({kind:"slack",key:"channelMap[0].inbound",from:source,to:destination})]));
    expect(settings.resolveOne("agents.operator_session").value).toBe(source);
    const result=await request({source,to:"build.maker",renameId:"config-carry",reason:"role",operator:"owner@demo"});
    expect(result.status).toBe(200);
    expect((await result.json()).moves).toEqual(plan.moves);
    expect(settings.resolveOne("agents.operator_session").value).toBe(destination);
    expect(loadConfig(home)).toMatchObject({inboundDestination:destination,channelMap:[{match:destination,channel:"C1",inbound:destination}],
      outboundDestinations:[destination,"dev-peer@demo"]});
  });

  it.each(["ordinary", "symlink", "hardlink"])("recovers an interrupted real Slack save without replacing its %s file", async kind => {
    saveConfig({ ...DEFAULT_CONFIG, inboundDestination: source, sourceLabel: "kept label" }, home);
    const file = configPathFor(home), linked = join(home, "linked-slack.json");
    if (kind === "symlink") { fs.renameSync(file, linked); fs.symlinkSync(linked, file); }
    if (kind === "hardlink") fs.linkSync(file, linked);
    fs.chmodSync(file, 0o640);
    const before = fs.statSync(file), write = fs.writeFileSync;
    const fault = vi.spyOn(fs, "writeFileSync").mockImplementation((...args) => {
      if (args[0] === file) { write(file, '{"inboundDestination":'); throw new Error("interrupted real Slack save"); }
      return write(...args);
    });
    const body = { source, to: "build.maker", renameId: "interrupted-slack", reason: "role", operator: "owner@demo" };
    expect((await request(body)).status).toBe(409);
    expect(db.prepare("SELECT path_moves_pending FROM seat_renames WHERE rename_id=?").get(body.renameId)).toEqual({ path_moves_pending: 1 });
    expect(() => loadConfig(home, { strict: true })).toThrow();
    fault.mockRestore();
    expect((await request(body)).status).toBe(200);
    expect(loadConfig(home, { strict: true })).toMatchObject({ inboundDestination: destination, sourceLabel: "kept label" });
    const after = fs.statSync(file);
    expect([after.ino, after.dev, after.mode]).toEqual([before.ino, before.dev, before.mode]);
    if (kind === "symlink") expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    if (kind !== "ordinary") expect(fs.readFileSync(linked, "utf8")).toBe(fs.readFileSync(file, "utf8"));
    expect(db.prepare("SELECT path_moves_pending FROM seat_renames WHERE rename_id=?").get(body.renameId)).toEqual({ path_moves_pending: 0 });
  });

  it.each(["collision", "newer map field", "newer reactions", "newer unfurl"])("refuses unsavable Slack changes before committing: %s", async kind => {
    const cfg = { ...DEFAULT_CONFIG, inboundDestination: source,
      channelMap: [{ match: source, channel: "C1" }, ...(kind === "collision" ? [{ match: destination, channel: "C2" }] : [])],
      ...(kind === "newer reactions" ? { reactions: "future" } : {}), ...(kind === "newer unfurl" ? { unfurl: "future" } : {}) };
    if (kind === "newer map field") Object.assign(cfg.channelMap[0]!, { futurePolicy: true });
    writeFileSync(configPathFor(home), JSON.stringify(cfg));
    const before = readFileSync(configPathFor(home), "utf8");
    const preview = await request({ source, to: "build.maker", dryRun: true });
    expect(preview.status).toBe(200);
    const plan = await preview.json();
    expect(plan.readiness.canApply).toBe(false);
    expect(plan.configurationBlocked).toEqual([expect.stringMatching(/Slack.*(two entries|futurePolicy|reactions|unfurl)/)]);
    expect((await request({ source, to: "build.maker", renameId: "unsavable-slack", reason: "role", operator: "owner@demo" })).status).toBe(409);
    expect(rigs.getRig(rigId)!.nodes.find(n => n.id === nodeId)?.logicalId).toBe("dev.maker");
    expect(db.prepare("SELECT 1 FROM seat_renames").get()).toBeUndefined();
    expect(readFileSync(configPathFor(home), "utf8")).toBe(before);
  });

  it.each(["tmux", "external_cli"] as const)("reserves the former session against %s claims until recovery finishes", async attachmentType => {
    new SettingsStore(join(home, "config.json")).set("agents.operator_session", source);
    const service = new SeatRenameLifecycle(db, new SeatAddressIdentity(db, queue, new WatchdogJobsRepository(db)),
      tmux.deliveryGuard!, tmux, { native: { home, transcriptsRoot: join(home, "transcripts"), invalidate,
        applyConfigMove: () => { throw new Error("interrupt-before-config"); } } });
    await expect(service.apply({ renameId: "reserved-external", plan: await service.preview(nodeId, "build.maker"),
      reason: "role", actor: "owner@demo" })).rejects.toThrow("interrupt-before-config");
    const other = add("ops.imported", "ops-imported@demo");
    sessions.updateBinding(other.id, { attachmentType, ...(attachmentType === "external_cli" ? { externalSessionName: "ops-imported@demo" } : {}) });
    expect(() => sessions.registerClaimedSession(other.id, source)).toThrow(/unfinished rename/);
    expect(sessions.getSessionsForRig(rigId).filter(s => s.nodeId === other.id).map(s => s.sessionName)).toEqual(["ops-imported@demo"]);
    expect((await request({ source, to: "build.maker", renameId: "reserved-external", reason: "role", operator: "owner@demo" })).status).toBe(200);
    expect(sessions.registerClaimedSession(other.id, source).sessionName).toBe(source);
  });

  it("names an external launch override in preview without changing it", async () => {
    vi.stubEnv("OPENRIG_AGENTS_OPERATOR_SESSION",source);
    const response=await request({source,to:"build.maker",dryRun:true});
    expect(response.status).toBe(200);
    const plan=await response.json();
    expect(plan.readiness.canApply).toBe(false);
    expect(plan.configurationBlocked).toEqual([expect.stringContaining("OPENRIG_AGENTS_OPERATOR_SESSION")]);
    expect(plan.configurationBlocked[0]).toContain(destination);
    expect(process.env.OPENRIG_AGENTS_OPERATOR_SESSION).toBe(source);
  });

  it.each(["Saved specs that name this seat's old address as an escalation target", "Returns from other hosts addressed to the released name on this host"])("names a retained limitation in the preview: %s", async limitation => {
    const response=await request({source,to:"build.maker",dryRun:true});
    expect(response.status).toBe(200);
    expect((await response.json()).bindings.leftUnchanged).toContain(limitation);
  });

  it.each(["dev.maker@demo", "dev.maker", "dev-maker@demo"])("retries a qualified logical spelling against the recorded seat: %s", async spelling => {
    const body={source:spelling,to:"build.maker",renameId:"source-spelling",reason:"role",operator:"owner@demo"};
    expect((await request(body)).status).toBe(200);
    add("dev.maker",source);
    expect(await (await request(body)).json()).toMatchObject({ok:true,nodeId});
  });

  it("normalizes a self-host full address on preview, apply and exact retry", async () => {
    setSelfHostId("self-host-1");
    const host = getSelfHostId(); expect(host).toBeTruthy();
    const full = `${source}@${host}`;
    expect((await request({ source: full, to: "build.maker", dryRun: true, operator: "owner@demo" })).status).toBe(200);
    const body = { source: full, to: "build.maker", renameId: "full-address", reason: "role", operator: "owner@demo" };
    expect(await (await request(body)).json()).toMatchObject({ ok: true, nodeId });
    add("dev.maker", source);
    expect(await (await request(body)).json()).toMatchObject({ ok: true, nodeId });
  });

  it.each([false, true])("blocks a target stream subscription without overwriting it, source subscription=%s", async own => {
    if (own) subscribe(db,{readerSession:source,actor:source});
    subscribe(db,{readerSession:destination,actor:destination},"2026-12-01T00:00:00Z");
    const before = db.serialize();
    const message=`The target already has a stream subscription; nothing renamed. Choose another name, or deliberately run rig stream unsubscribe ${destination}, which drops that reader's read position, then preview again.`;
    const preview=await request({source,to:"build.maker",dryRun:true});
    expect(preview.status).toBe(200);
    expect((await preview.json()).readiness).toEqual({canApply:false,message});
    const apply=await request({source,to:"build.maker",renameId:"subscription-conflict",reason:"role",operator:"owner@demo"});
    expect(apply.status).toBe(409);
    expect((await apply.json()).message).toBe(message);
    expect(rigs.getNode(nodeId)?.logicalId).toBe("dev.maker");
    expect(listSubscriptions(db).find(item=>item.readerSession===destination)?.readThrough.ts).toBe("2026-12-01T00:00:00Z");
    expect(db.serialize()).toEqual(before);
  });

  it("keeps Slack unchanged and the rename pending when its private save check runs out of space, then retries", async () => {
    const file = saveConfig({ ...DEFAULT_CONFIG, inboundDestination: source }, home), before = fs.readFileSync(file, "utf8");
    const write = fs.writeFileSync.bind(fs), body = { source, to: "build.maker", renameId: "checked-slack", reason: "role", operator: "owner@demo" };
    let injected = false;
    const fault = vi.spyOn(fs, "writeFileSync").mockImplementation((target, content, options) => {
      if (String(target).includes(".seat-rename-slack-")) {
        injected = true;
        write(target, String(content).slice(0, 5), options);
        throw Object.assign(new Error("disk full during check"), { code: "ENOSPC" });
      }
      return write(target, content, options);
    });
    let response: Response;
    try { response = await request(body); } finally { fault.mockRestore(); }
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "rename_committed_moves_pending" });
    expect(injected).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(db.prepare("SELECT path_moves_pending AS pending FROM seat_renames WHERE rename_id=?").get(body.renameId)).toEqual({ pending: 1 });
    expect(fs.readdirSync(home).filter(name => name.startsWith(".seat-rename-slack-"))).toEqual([]);
    expect((await request(body)).status).toBe(200);
    expect(loadConfig(home).inboundDestination).toBe(destination);
    expect(db.prepare("SELECT path_moves_pending AS pending FROM seat_renames WHERE rename_id=?").get(body.renameId)).toEqual({ pending: 0 });
    expect(fs.readdirSync(home).filter(name => name.startsWith(".seat-rename-slack-"))).toEqual([]);
  });

  it.each(["file", "link", "hard link"])("preserves Slack inode, ownership and permissions on rename through a %s", async kind => {
    const file = saveConfig({ ...DEFAULT_CONFIG, inboundDestination: source }, home), parent = join(home, "slack-storage");
    fs.mkdirSync(parent);
    const target = kind === "link" ? join(parent, "target.json") : file, alias = join(parent, "alias.json");
    if (kind === "link") { fs.renameSync(file, target); fs.symlinkSync(target, file); }
    if (kind === "hard link") fs.linkSync(file, alias);
    fs.chmodSync(target, 0o640);
    const before = fs.statSync(target), make = fs.mkdtempSync.bind(fs);
    let checked: string | undefined;
    const probe = vi.spyOn(fs, "mkdtempSync").mockImplementation((prefix, options) => {
      const dir = make(prefix, options);
      if (String(prefix).includes(".seat-rename-slack-")) {
        checked = String(dir);
        expect(fs.realpathSync(join(String(dir), "..")).replaceAll("\\", "/")).toBe(fs.realpathSync(kind === "link" ? parent : home).replaceAll("\\", "/"));
        if (process.platform !== "win32") expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      }
      return dir;
    });
    try { expect((await request({ source, to: "build.maker", renameId: "slack-metadata", reason: "role", operator: "owner@demo" })).status).toBe(200); }
    finally { probe.mockRestore(); }
    expect(fs.statSync(target)).toMatchObject({ ino: before.ino, uid: before.uid, gid: before.gid, mode: before.mode });
    expect(checked).toBeDefined();
    expect(fs.existsSync(checked!)).toBe(false);
    if (kind === "link") expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    if (kind === "hard link") expect(JSON.parse(fs.readFileSync(alias, "utf8")).inboundDestination).toBe(destination);
    expect(loadConfig(home).inboundDestination).toBe(destination);
  });

  it.each(["EACCES", "EPERM", "EROFS", "EIO"])("uses native Slack save only for an unavailable private folder: %s", async code => {
    const file = saveConfig({ ...DEFAULT_CONFIG, inboundDestination: source }, home), before = fs.readFileSync(file, "utf8");
    const make = fs.mkdtempSync.bind(fs);
    let injected = false;
    const fault = vi.spyOn(fs, "mkdtempSync").mockImplementation((prefix, options) => {
      if (String(prefix).includes(".seat-rename-slack-")) { injected = true; throw Object.assign(new Error("check folder unavailable"), { code }); }
      return make(prefix, options);
    });
    let response: Response;
    try { response = await request({ source, to: "build.maker", renameId: "check-folder", reason: "role", operator: "owner@demo" }); }
    finally { fault.mockRestore(); }
    expect(injected).toBe(true);
    expect(response.status).toBe(code === "EIO" ? 409 : 200);
    if (code === "EIO") expect(fs.readFileSync(file, "utf8")).toBe(before);
    else expect(loadConfig(home).inboundDestination).toBe(destination);
    expect(fs.readdirSync(home).filter(name => name.startsWith(".seat-rename-slack-"))).toEqual([]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("renames a writable Slack target in an unwritable folder without replacing its inode", async () => {
    const file = saveConfig({ ...DEFAULT_CONFIG, inboundDestination: source }, home), parent = join(home, "slack-readonly-parent");
    fs.mkdirSync(parent);
    const target = join(parent, "target.json");
    fs.renameSync(file, target); fs.symlinkSync(target, file); fs.chmodSync(target, 0o600);
    const before = fs.statSync(target);
    fs.chmodSync(parent, 0o500);
    try {
      expect((await request({ source, to: "build.maker", renameId: "writable-file", reason: "role", operator: "owner@demo" })).status).toBe(200);
      expect(loadConfig(home).inboundDestination).toBe(destination);
      expect(fs.statSync(target)).toMatchObject({ ino: before.ino, uid: before.uid, gid: before.gid, mode: before.mode });
      expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    } finally { fs.chmodSync(parent, 0o700); }
  });

  it("looks up the renamed identity equally through local and self-host whoami addresses", async () => {
    setSelfHostId("self-host-1");
    await request({ source, to: "build.maker", renameId: "whoami-address", reason: "role", operator: "owner@demo" });
    const lookup = new Hono();
    lookup.use("*", async (c, next) => {
      c.set("rigRepo" as never, rigs);
      c.set("whoamiService" as never, new WhoamiService({ db, rigRepo: rigs, sessionRegistry: sessions,
        transcriptStore: new TranscriptStore({ transcriptsDir: join(home, "transcripts") }) }));
      await next();
    });
    lookup.route("/api/whoami", whoamiRoutes());
    for (const address of [destination, `${destination}@self-host-1`]) {
      const result = await lookup.request(`/api/whoami?compact=1&sessionName=${encodeURIComponent(address)}`);
      expect(result.status).toBe(200);
      expect((await result.json()).identity).toMatchObject({ nodeId, logicalId: "build.maker" });
    }
  });

  it("context lookup never revives a released historical name or overshadows an unlaunched holder", async () => {
    sessions.registerSession(nodeId, source);
    const latest = sessions.findResumeContextByName(source)!;
    sessions.updateStatus(latest.sessionId, "running"); sessions.markIntentionallyStopped(latest.sessionId);
    await request({ source, to: "build.maker", renameId: "context-name", reason: "role", operator: "owner@demo" });
    expect(resolveSeatRef(db, source)).toBeNull();
    expect(resolveSeatRef(db, destination)).toEqual({ rigId, logicalId: "build.maker" });
    rigs.addNode(rigId, "dev.maker", { runtime: "claude-code", podId: new PodRepository(db).getPodByNamespace(rigId, "dev")!.id });
    expect(resolveSeatRef(db, source)).toEqual({ rigId, logicalId: "dev.maker" });
  });

  it("includes pinned grants on the second rename without assigning them to a later holder", async () => {
    await request({ source, to: "build.maker", renameId: "grant-one", reason: "role", operator: "owner@demo" });
    const second = await (await request({ source: destination, to: "ops.maker", dryRun: true, operator: "owner@demo" })).json();
    expect(second.bindings.grants).toEqual([{ name: "local-reader", references: [{ address: source, nodeId }] }]);
    const later = add("dev.maker", source);
    const other = await (await request({ source, to: "qa.maker", dryRun: true, operator: "owner@demo" })).json();
    expect(other.nodeId).toBe(later.id); expect(other.bindings.grants).toEqual([]);
  });

  it("previews the Slack roots and parts actually following the node on every rename", async () => {
    const map = new ThreadSeatMap(db);
    map.open({ threadTs: "1.0", channel: "C1", human: "U1", seat: source, conversationId: "conversation" });
    map.recordPart({ threadTs: "1.0", messageTs: "1.1", channel: "C1", human: "U1", seat: source, conversationId: "conversation" });
    await request({ source, to: "build.maker", renameId: "slack-one", reason: "role", operator: "owner@demo" });
    const second = await (await request({ source: destination, to: "ops.maker", dryRun: true, operator: "owner@demo" })).json();
    expect(second.bindings.slack).toEqual({ roots: 1, parts: 1 });
    add("dev.maker", source);
    const later = await (await request({ source, to: "qa.maker", dryRun: true, operator: "owner@demo" })).json();
    expect(later.bindings.slack).toEqual({ roots: 0, parts: 0 });
    await request({ source: destination, to: "ops.maker", renameId: "slack-two", reason: "role", operator: "owner@demo" });
    expect(map.resolveByThread("1.0", "C1")?.seat).toBe("ops-maker@demo");
    expect(map.partOf("1.1", "C1")?.seat).toBe("ops-maker@demo");
  });

  it("keeps a newly written recap intact until its target folder is moved aside and the exact rename retried", async () => {
    const root = join(home, "topology"), parent = join(root, "rigs", "demo", "seats");
    const oldFolder = join(parent, "dev-maker"), newFolder = join(parent, "build-maker"), aside = join(parent, "build-maker-aside");
    mkdirSync(oldFolder, { recursive: true });
    writeFileSync(join(oldFolder, "RECAP.md"), "earned original recap\n");
    const service = new SeatRenameLifecycle(db, new SeatAddressIdentity(db, queue, new WatchdogJobsRepository(db)), tmux.deliveryGuard!, tmux,
      { topologyRoot: () => root, move: () => { throw new Error("interrupted"); },
        native: { home, transcriptsRoot: join(home, "transcripts"), invalidate } });
    const body = { source, to: "build.maker", renameId: "recap-collision", reason: "role", operator: "owner@demo" };
    await expect(service.apply({ renameId: body.renameId, plan: await service.preview(nodeId, body.to), actor: body.operator, reason: body.reason })).rejects.toThrow("interrupted");
    const content = "# Recap\n\n## Decisions\n\nManually written while the move waits.\n";
    await writeSeatRecapAt({ topologyRoot: root, rig: "demo", seat: "build-maker", content });
    const bytes = readFileSync(join(newFolder, "RECAP.md"), "utf8");
    const blocked = await request(body);
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ code: "rename_committed_moves_pending", message: expect.stringContaining(newFolder) });
    expect(readFileSync(join(newFolder, "RECAP.md"), "utf8")).toBe(bytes);
    expect(readFileSync(join(oldFolder, "RECAP.md"), "utf8")).toBe("earned original recap\n");
    renameSync(newFolder, aside);
    expect((await request(body)).status).toBe(200);
    expect(readFileSync(join(newFolder, "RECAP.md"), "utf8")).toBe("earned original recap\n");
    expect(readFileSync(join(aside, "RECAP.md"), "utf8")).toBe(bytes);
    expect(existsSync(oldFolder)).toBe(false);
    expect(db.prepare("SELECT path_moves_pending AS pending FROM seat_renames WHERE rename_id=?").get(body.renameId)).toEqual({ pending: 0 });
  });

  it("native start finishes interrupted moves and invalidates the old occupant before launch", async () => {
    const settings=new SettingsStore(join(home,"config.json")); settings.set("agents.operator_session",source);
    saveConfig({...DEFAULT_CONFIG,inboundDestination:source},home);
    const tree = join(home, "topology", "rigs", "demo", "seats", "dev-maker"); mkdirSync(tree, { recursive: true });
    const service = new SeatRenameLifecycle(db, new SeatAddressIdentity(db, queue, new WatchdogJobsRepository(db)), tmux.deliveryGuard!, tmux,
      { topologyRoot: () => join(home, "topology"), move: () => { throw new Error("interrupted"); },
        native: { home, transcriptsRoot: join(home, "transcripts"), invalidate } });
    await expect(service.apply({ renameId: "start-recovery", plan: await service.preview(nodeId, "build.maker"), actor: "owner", reason: "role" })).rejects.toThrow("interrupted");
    expect(invalidate).not.toHaveBeenCalled();
    vi.spyOn(tmux, "createSession").mockResolvedValue({ ok: false, error: "fixture stops after recovery" });
    const launcher = new NodeLauncher({ db, rigRepo: rigs, sessionRegistry: sessions, eventBus: new EventBus(db), tmuxAdapter: tmux,
      onSeatRenameComplete: invalidate });
    await launcher.launchNode(rigId, "build.maker", { sessionName: destination });
    expect(invalidate).toHaveBeenCalledExactlyOnceWith(source, destination);
    expect(db.prepare("SELECT path_moves_pending AS n FROM seat_renames WHERE node_id=?").get(nodeId)).toEqual({ n: 0 });
    expect(settings.resolveOne("agents.operator_session").value).toBe(destination);
    expect(loadConfig(home).inboundDestination).toBe(destination);
  });

  it("pending renames give move-work and another seat's start a structured address conflict", async () => {
    const other = add("ops.imported", "ops-imported@demo");
    db.prepare(`INSERT INTO seat_renames(rename_id,node_id,from_logical_id,to_logical_id,from_session,to_session,request_json,result_json,path_moves_pending)
      VALUES ('reserved',?,'dev.maker','build.maker',?,?,'{}','{}',1)`).run(nodeId, source, destination);
    const response = await app.request("/api/seat/move-work", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ source, destination: "ops-imported@demo", operator: "owner@demo", dryRun: true }) });
    expect(response.status).toBe(409);
    const refusal = await response.json();
    expect(refusal).toMatchObject({ ok: false, code: "rename_committed_moves_pending", message: expect.stringContaining("reserved") });
    expect(refusal.message).toContain("nothing was moved");
    expect(refusal.message).not.toContain("can't be told apart");
    const launcher = new NodeLauncher({ db, rigRepo: rigs, sessionRegistry: sessions, eventBus: new EventBus(db), tmuxAdapter: tmux });
    const before = sessions.getSessionsForRig(rigId);
    const result = await launcher.launchNode(rigId, other.logicalId, { sessionName: destination });
    expect(result).toMatchObject({ ok: false, code: "rename_committed_moves_pending", message: expect.stringContaining("reserved") });
    expect(sessions.getSessionsForRig(rigId)).toEqual(before);
    const legacy = rigs.addNode(rigId, "ops.legacy", { runtime: "codex" });
    db.prepare("UPDATE seat_renames SET to_session='ops-legacy@demo' WHERE rename_id='reserved'").run();
    const starts = new Hono();
    starts.use("*", async (c, next) => {
      c.set("rigRepo" as never, rigs); c.set("nodeLauncher" as never, launcher);
      await next();
    });
    starts.route("/api/rigs/:rigId/nodes", nodesRoutes);
    const start = await starts.request(`/api/rigs/${rigId}/nodes/${legacy.logicalId}/launch`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(start.status).toBe(409);
    expect(await start.json()).toMatchObject({ ok: false, code: "rename_committed_moves_pending" });
  });

  it("an exact retry finishes the same list after a setting was written but its acknowledgement was lost", async () => {
    const settings=new SettingsStore(join(home,"config.json")); settings.set("agents.operator_session",source);
    saveConfig({...DEFAULT_CONFIG,inboundDestination:source},home);
    const service=new SeatRenameLifecycle(db,new SeatAddressIdentity(db,queue,new WatchdogJobsRepository(db)),tmux.deliveryGuard!,tmux,
      {topologyRoot:()=>join(home,"topology"),native:{home,transcriptsRoot:join(home,"transcripts"),invalidate,
        applyConfigMove:(move,from,to)=>{applySeatRenameConfigMove(move,from,to);if(move.kind==="setting")throw new Error("lost-setting-ack");}}});
    const plan=await service.preview(nodeId,"build.maker");
    await expect(service.apply({renameId:"config-ack",plan,reason:"role",actor:"owner@demo"})).rejects.toThrow("lost-setting-ack");
    expect(rigs.getNode(nodeId)?.logicalId).toBe("build.maker");
    expect(settings.resolveOne("agents.operator_session").value).toBe(destination);
    expect(loadConfig(home).inboundDestination).toBe(source);
    const result=await request({source,to:"build.maker",renameId:"config-ack",reason:"role",operator:"owner@demo"});
    expect(result.status).toBe(200);
    expect((await result.json()).moves).toEqual(plan.moves);
    expect(loadConfig(home).inboundDestination).toBe(destination);
    expect(db.prepare("SELECT path_moves_pending AS pending FROM seat_renames WHERE rename_id='config-ack'").get()).toEqual({pending:0});
  });

  it.each(["retry","start"].flatMap(recovery=>["receiver","list","map"].map(edit=>({recovery,edit}))))(
    "carries remaining references after a concurrent $edit edit through $recovery", async ({recovery,edit}) => {
      const settings=new SettingsStore(join(home,"config.json")), listKey="policies.idle_gate_qitem.opt_in_sessions";
      if(edit==="receiver") settings.set("agents.operator_session",source);
      if(edit==="list") settings.set(listKey,`dev-peer@demo, ${source}`);
      if(edit==="map") saveConfig({...DEFAULT_CONFIG,channelMap:[{match:source,channel:"C_OLD"}]},home);
      mkdirSync(join(home,"topology","rigs","demo","seats","dev-maker"),{recursive:true});
      const service=new SeatRenameLifecycle(db,new SeatAddressIdentity(db,queue,new WatchdogJobsRepository(db)),tmux.deliveryGuard!,tmux,
        {topologyRoot:()=>join(home,"topology"),move:()=>{throw new Error("interrupt-before-config");},native:{home,transcriptsRoot:join(home,"transcripts"),invalidate}});
      const plan=await service.preview(nodeId,"build.maker");
      await expect(service.apply({renameId:"concurrent-config",plan,reason:"role",actor:"owner@demo"})).rejects.toThrow("interrupt-before-config");
      if(edit==="receiver") settings.set("agents.operator_session","another@demo");
      if(edit==="list") settings.set(listKey,`dev-peer@demo, ${source}, late@demo`);
      if(edit==="map") saveConfig({...DEFAULT_CONFIG,channelMap:[{match:"another@demo",channel:"C_PREFIX"},{match:source,channel:"C_OLD"}]},home);
      if(recovery==="retry") {
        const result=await request({source,to:"build.maker",renameId:"concurrent-config",reason:"role",operator:"owner@demo"});
        expect(result.status).toBe(200);
        expect((await result.json()).moves).toEqual(plan.moves);
      } else {
        vi.spyOn(tmux,"createSession").mockResolvedValue({ok:false,error:"fixture stops after recovery"});
        const launcher=new NodeLauncher({db,rigRepo:rigs,sessionRegistry:sessions,eventBus:new EventBus(db),tmuxAdapter:tmux,onSeatRenameComplete:invalidate});
        await launcher.launchNode(rigId,"build.maker",{sessionName:destination});
      }
      if(edit==="receiver") expect(settings.resolveOne("agents.operator_session").value).toBe("another@demo");
      if(edit==="list") expect(settings.resolveOne(listKey).value).toBe(`dev-peer@demo, ${destination}, late@demo`);
      if(edit==="map") expect(loadConfig(home).channelMap).toEqual([{match:"another@demo",channel:"C_PREFIX"},{match:destination,channel:"C_OLD"}]);
      expect(db.prepare("SELECT path_moves_pending AS pending FROM seat_renames WHERE rename_id='concurrent-config'").get()).toEqual({pending:0});
    });

  it("previews without writing, pins grants before release, moves files and retries by identity after reuse", async () => {
    const row = await queue.create({ sourceSession: "human@people", destinationSession: source, returnRoute: source, body: "kept", nudge: false });
    const tree = (name: string) => join(home, "topology", "rigs", "demo", "seats", name);
    mkdirSync(tree("dev-maker"), { recursive: true }); writeFileSync(join(tree("dev-maker"), "RECAP.md"), "earned bytes");
    const bytes = readFileSync(mcpTokenFilePath(home), "utf8"), dump = db.prepare("SELECT COUNT(*) AS n FROM seat_renames").get();
    const preview = await request({ source, to: "build.maker", dryRun: true, operator: "owner@demo" });
    const plan = await preview.json();
    expect(preview.status).toBe(200); expect(plan.readiness.canApply).toBe(true);
    expect(plan.bindings.grants).toEqual([{ name: "local-reader", references: [{ address: source, nodeId }] }]);
    expect(JSON.stringify(plan)).not.toContain("made-up-only"); expect(JSON.stringify(plan.bindings)).not.toContain("check");
    expect(readFileSync(mcpTokenFilePath(home), "utf8")).toBe(bytes);
    expect(db.prepare("SELECT COUNT(*) AS n FROM seat_renames").get()).toEqual(dump);
    const input = { source, to: "build.maker", renameId: "native-one", reason: "new role", operator: "owner@demo" };
    invalidate.mockImplementationOnce(() => { expect(existsSync(`${mcpTokenFilePath(home)}.lock`)).toBe(true); });
    const applied = await request(input); expect(await applied.json()).toMatchObject({ ok: true, state: "complete", nodeId });
    expect(queue.getById(row.qitemId)).toMatchObject({ destinationSession: destination, returnRoute: destination });
    expect(readFileSync(join(tree("build-maker"), "RECAP.md"), "utf8")).toBe("earned bytes"); expect(existsSync(tree("dev-maker"))).toBe(false);
    expect(readStoredGrants(mcpTokenFilePath(home))?.[0]).toEqual({ ...fakeGrants().principals[0], seatNodes: { [source]: nodeId } });
    expect(invalidate).toHaveBeenCalledOnce();
    const later = add("dev.maker", source); expect(later.id).not.toBe(nodeId);
    const replayed = await request(input); expect(await replayed.json()).toMatchObject({ ok: true, nodeId, to: destination });
    expect(invalidate).toHaveBeenCalledOnce(); // An old retry cannot invalidate the later holder.
    expect(queue.list({ destinationSession: source, limit: 100 }).map(item => item.qitemId)).not.toContain(row.qitemId);
    expect((await request({ ...input, to: "other.maker" })).status).toBe(409);
  });

  it("does not mistake the stopped occupant's cached compaction debt for an undelivered marker", async () => {
    pending.mockReturnValue({ stage: "restore_prompt" } as never);
    const result = await request({ source, to: "build.maker", renameId: "old-debt", reason: "role", operator: "owner@demo" });
    expect(await result.json()).toMatchObject({ ok: true, state: "complete", nodeId });
    expect(invalidate).toHaveBeenCalledOnce();
  });

  it("does not release a name when an exact native setting still refers to it", async () => {
    vi.stubEnv("OPENRIG_ACP_TO", source);
    const result = await request({ source, to: "build.maker", dryRun: true, operator: "owner@demo" });
    expect((await result.json()).readiness).toMatchObject({canApply:false,message:expect.stringContaining("OPENRIG_ACP_TO")});
    expect(db.prepare("SELECT logical_id FROM nodes WHERE id=?").get(nodeId)).toEqual({ logical_id: "dev.maker" });
  });

  it.each(["same", "different", "unknown-saved", "unknown-marker", "hook-rotation", "sentinel-only", "sentinel-delivered"] as const)("checks the shipped marker against the saved conversation: %s", async kind => {
    const original = "conversation-before", current = "conversation-after", cwd = join(home, "project");
    const transcript = join(home, `${original}.jsonl`), newer = join(home, `${current}.jsonl`);
    for (const [file, sessionId] of [[transcript, original], [newer, current]])
      writeFileSync(file!, JSON.stringify({ sessionId, cwd, message: { role: "user", content: "Synthetic work." } }) + "\n");
    const hook = (script: string, input: object) => {
      const result = spawnSync(process.execPath, [join(import.meta.dirname, "../assets/plugins/openrig-core", script)], {
        input: JSON.stringify({ cwd, ...input }), encoding: "utf8", timeout: 15_000,
        env: { ...process.env, HOME: home, OPENRIG_HOME: home, RIGGED_HOME: undefined, OPENRIG_SESSION_NAME: source,
          CLAUDE_CONFIG_DIR: join(home, ".claude"), OPENRIG_COMPACTION_OUT_ROOT: join(home, "packets") },
      });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout;
    };
    hook("skills/claude-compaction-restore/scripts/precompact-hook.mjs", {
      transcript_path: transcript, ...(kind === "unknown-marker" ? {} : { session_id: original }),
    });
    const marker = join(home, "compaction", "restore-pending", `${source}.json`);
    const bytes = readFileSync(marker, "utf8");
    const sentinel = join(home, "compaction", "restore-pending", `${source}.expected.json`), expected = readFileSync(sentinel, "utf8");
    expect(JSON.parse(bytes)).toMatchObject({ sessionId: kind === "unknown-marker" ? null : original, deliveredAt: null });
    for (let i = 0; i < 2; i++) expect(hook("hooks/scripts/compaction-restore-bridge.cjs", {
      hook_event_name: "UserPromptSubmit", transcript_path: newer, session_id: current,
    })).toBe("");
    expect(readFileSync(marker, "utf8")).toBe(bytes);
    const session = { id: sessions.findResumeContextByName(source)!.sessionId };
    if (kind === "hook-rotation") {
      const process = { pid: 4242, startedAt: "synthetic-process-start" };
      sessions.recordResumeLaunch(session.id, original);
      sessions.recordResumeLaunchProcess(session.id, original, process);
      sessions.updateResumeToken(session.id, "claude_id", original, "scrape");
      expect(sessions.recordHookSessionIdentity(session.id, "claude_id", current,
        { source: "resume", currentGeneration: true, resumeLaunch: original, launchedProcess: process })).toBe(true);
      expect(db.prepare("SELECT resume_rotated_from FROM sessions WHERE id=?").get(session.id)).toEqual({ resume_rotated_from: original });
    } else if (kind !== "unknown-saved") sessions.updateResumeToken(session.id, "claude_id", kind === "same" || kind.startsWith("sentinel-") ? original : current, "hook");
    if (kind.startsWith("sentinel-")) {
      if (kind === "sentinel-delivered") {
        hook("hooks/scripts/compaction-restore-bridge.cjs", { hook_event_name: "UserPromptSubmit", transcript_path: transcript, session_id: original });
        writeFileSync(sentinel, expected);
      } else rmSync(marker);
    }
    const result = await request({ source, to: "build.maker", renameId: `marker-${kind}`, reason: "role", operator: "owner@demo" });
    if (kind === "different" || kind === "hook-rotation") {
      expect(await result.json()).toMatchObject({ ok: true, state: "complete", nodeId });
      expect(readFileSync(join(home, "compaction", "restore-pending", `${destination}.json`), "utf8")).toBe(bytes);
      expect(existsSync(marker)).toBe(false);
      expect(readFileSync(join(home, "compaction", "restore-pending", `${destination}.expected.json`), "utf8")).toBe(expected);
    } else {
      expect(result.status).toBe(409);
      expect((await result.json()).message).toContain("start it once");
      expect(db.prepare("SELECT logical_id FROM nodes WHERE id=?").get(nodeId)).toEqual({ logical_id: "dev.maker" });
      if (kind !== "sentinel-delivered") expect(hook("hooks/scripts/compaction-restore-bridge.cjs", {
        hook_event_name: "UserPromptSubmit", transcript_path: transcript, session_id: original,
      })).toContain("additionalContext");
    }
  });

  it("refuses a changed private grant check without printing credential bytes or hashes", async () => {
    const service = new SeatRenameLifecycle(db, new SeatAddressIdentity(db, queue, new WatchdogJobsRepository(db)), tmux.deliveryGuard!, tmux,
      { topologyRoot: () => join(home, "topology"), native: { home, transcriptsRoot: join(home, "transcripts"),
        invalidate } });
    const plan = await service.preview(nodeId, "build.maker");
    const changed = fakeGrants(); changed.principals[0]!.roots = ["/changed"];
    writeFileSync(mcpTokenFilePath(home), JSON.stringify(changed));
    await expect(service.apply({ renameId: "changed", plan, actor: "owner@demo", reason: "role" })).rejects.toThrow(/grants changed/);
    expect(db.prepare("SELECT COUNT(*) AS n FROM seat_renames").get()).toEqual({ n: 0 });
    writeFileSync(mcpTokenFilePath(home), '{"principals": secret-material-broken');
    const result = await request({ source, to: "build.maker", dryRun: true, operator: "owner@demo" });
    expect(JSON.stringify(await result.json())).not.toContain("secret-material");
  });

  it("an interrupted native move retains its pinned grants and completes once before the old name can be reused", async () => {
    const tree = join(home, "topology", "rigs", "demo", "seats", "dev-maker"); mkdirSync(tree, { recursive: true });
    writeFileSync(join(tree, "RECAP.md"), "earned bytes");
    const extra = join(home, "compaction", "post-compact-extra"); mkdirSync(extra, { recursive: true });
    writeFileSync(join(extra, `${source}.md`), "own instruction\n");
    let moves = 0;
    const beforeMove = vi.fn();
    const service = new SeatRenameLifecycle(db, new SeatAddressIdentity(db, queue, new WatchdogJobsRepository(db)), tmux.deliveryGuard!, tmux,
      { topologyRoot: () => join(home, "topology"), configConflicts: () => [],
        move: (a, b) => { if (++moves === 2) throw new Error("power loss during file list"); renameSync(a, b); },
        native: { home, transcriptsRoot: join(home, "transcripts"),
          beforeMove, invalidate } });
    const plan = await service.preview(nodeId, "build.maker");
    await expect(service.apply({ renameId: "interrupted", plan, actor: "owner@demo", reason: "role" })).rejects.toThrow("power loss");
    expect(readStoredGrants(mcpTokenFilePath(home))?.[0]?.seatNodes).toEqual({ [source]: nodeId });
    expect(() => add("dev.maker", source)).toThrow(/unfinished rename/);
    expect(invalidate).not.toHaveBeenCalled();
    expect(await service.retry({ renameId: "interrupted", source, to: "build.maker", reason: "role", actor: "owner@demo" })).toMatchObject({ state: "complete", nodeId });
    expect(readFileSync(join(extra, `${destination}.md`), "utf8")).toBe("own instruction\n");
    expect(invalidate).toHaveBeenCalledOnce(); expect(beforeMove).toHaveBeenCalledTimes(2);
    add("dev.maker", source);
    await service.retry({ renameId: "interrupted", source, to: "build.maker", reason: "role", actor: "owner@demo" });
    expect(invalidate).toHaveBeenCalledOnce(); expect(beforeMove).toHaveBeenCalledTimes(2);
  });

  it.each(["dev-maker@demo", "dev.maker@demo"])("reports a committed rename with pending moves separately from an unchanged refusal: %s", async spelling => {
    const tree = join(home,"topology","rigs","demo","seats","dev-maker"); mkdirSync(tree,{recursive:true});
    beforeMove.mockImplementationOnce(() => { throw new Error("move interrupted"); });
    const body = { source:spelling,to:"build.maker",renameId:"committed-pending",reason:"role",operator:"owner@demo" };
    const response = await request(body);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ok:false,code:"rename_committed_moves_pending",renameId:body.renameId,retryCommand:expect.stringContaining(body.renameId)});
    expect(rigs.getRig(rigId)?.nodes.find(n=>n.id===nodeId)?.logicalId).toBe("build.maker");
    expect(await (await request(body)).json()).toMatchObject({ok:true,nodeId,state:"complete"});
  });

  it("a held native grant-writer lock refuses without releasing the name or changing its token file", async () => {
    const bytes = readFileSync(mcpTokenFilePath(home), "utf8");
    writeFileSync(`${mcpTokenFilePath(home)}.lock`, "fixture lock");
    const result = await request({ source, to: "build.maker", renameId: "locked", reason: "role", operator: "owner@demo" });
    expect(result.status).toBe(409); expect((await result.json()).message).toContain("writer lock");
    expect(db.prepare("SELECT logical_id FROM nodes WHERE id=?").get(nodeId)).toEqual({ logical_id: "dev.maker" });
    expect(readFileSync(mcpTokenFilePath(home), "utf8")).toBe(bytes);
  });

  it.each(["done", "ended", "preparing", "map-only"] as const)("a native start after rename owes the same %s history as an ordinary stopped-seat start", async phase => {
    const control = add("dev.control", "dev-control@demo");
    const eventBus = new EventBus(db), settings = new SettingsStore(join(home, "config.json"));
    settings.set("policies.claude_compaction.enabled", "true");
    vi.spyOn(tmux, "createSession").mockResolvedValue({ ok: true });
    vi.spyOn(tmux, "listWindows").mockResolvedValue([]);
    vi.spyOn(tmux, "listPanes").mockResolvedValue([{ id: "%1", index: 0, cwd: join(home, "project"), width: 80, height: 24, active: true }]);
    const transport = new SessionTransport({ db, rigRepo: rigs, sessionRegistry: sessions, eventBus, tmuxAdapter: tmux, listProcesses: async () => [] });
    vi.spyOn(transport, "send").mockResolvedValue({ ok: true });
    const observed: unknown[] = [];
    for (const [id, before, rename] of [[control.id, "dev-control@demo", false], [nodeId, source, true]] as const) {
      const generation = sessions.currentOccupantTenure(id)!.generationUuid, now = Date.now();
      const directory = join(home, "compaction", "preparation", before, "finished");
      if (phase !== "preparing") {
        mkdirSync(directory, { recursive: true });
        writeFileSync(join(directory, "RESTORE-MAP.md"), "finished map\n");
      }
      const record = { daemon: "before-restart", attemptId: "finished", session: before, occupantGeneration: generation,
        mode: "manual", phase, delivery: "delivered", deadlineAt: null, sends: 1, mapPath: join(directory, "RESTORE-MAP.md"),
        marker: "fixture", compactInstruction: "", preparationRoot: null, updatedAt: now, compactSubmitted: true,
        compactWriteAt: now - 10, admittedOrder: 1,
        ...(phase === "done" ? { doneAt: now } : { reason: "compaction_cancelled", endedAt: now, cancelledOrder: 2 }) };
      const old = new ClaudeCompactionEnforcer(settings, transport, { openrigHome: home, daemonInstance: "old-controller", now: () => now,
        resolveOccupantGeneration: name => sessions.currentOccupantGenerationForSession(name) });
      if (phase === "preparing") {
        await old.maybeAutoCompact({ sessionName: before, runtime: "claude-code", cwd: join(home, "project"), usedPercentage: 90 });
        expect(old.getPreparationState(before)).toMatchObject({ status: "waiting" });
        const attempt = old.getPreparationState(before)!;
        expect(JSON.parse(readFileSync(join(attempt.mapPath, "..", "COMPACTION-STATE.json"), "utf8"))).toMatchObject({ phase: "preparing", occupantGeneration: generation });
      } else if (phase !== "map-only") {
        writeFileSync(join(directory, "COMPACTION-STATE.json"), JSON.stringify(record));
        old.recoverAfterRestart({ sessionName: before, runtime: "claude-code", cwd: join(home, "project") }, null);
      }
      if (phase === "done") expect(await old.maybeAutoCompact({ sessionName: before, runtime: "claude-code", usedPercentage: 90 })).toMatchObject({ reason: "post_restore_cooldown" });
      else if (phase === "ended") expect(old.getPreparationState(before)).toMatchObject({ status: "stopped", reason: "compaction_cancelled" });
      if (rename) {
        const service = new SeatRenameLifecycle(db, new SeatAddressIdentity(db, queue, new WatchdogJobsRepository(db)), tmux.deliveryGuard!, tmux,
          { topologyRoot: () => join(home, "topology"), native: { home, transcriptsRoot: join(home, "transcripts"),
            beforeMove: name => old.invalidateOccupant(name), invalidate: () => {} } });
        await service.apply({ renameId: `comparison-${phase}`, plan: await service.preview(id, "build.maker"), reason: "fixture", actor: "owner@demo" });
        expect(existsSync(join(home, "compaction", "preparation", before))).toBe(false);
        expect(old.getPreparationState(before)).toBeNull(); expect(old.getOwedRestore(before)).toBeNull();
      }
      const logical = rename ? "build.maker" : "dev.control", address = rename ? destination : before;
      const launcher = new NodeLauncher({ db, rigRepo: rigs, sessionRegistry: sessions, eventBus, tmuxAdapter: tmux, listProcesses: async () => [] });
      const started = await launcher.launchNode(rigId, logical, { sessionName: address });
      expect(started).toMatchObject({ ok: true, sessionName: address });
      expect(sessions.currentOccupantTenure(id)!.generationUuid).not.toBe(generation);
      const uptake = vi.fn(async () => {});
      const current = new ClaudeCompactionEnforcer(settings, transport, { openrigHome: home, daemonInstance: "new-controller", now: () => now,
        resolveOccupantGeneration: name => sessions.currentOccupantGenerationForSession(name), onRestoreUptakeUnknown: uptake });
      current.recoverAfterRestart({ sessionName: address, runtime: "claude-code", cwd: join(home, "project") }, null);
      await current.drainPendingPreparedCompact({ sessionName: address, runtime: "claude-code" });
      observed.push({ owed: current.getOwedRestore(address), preparation: current.getPreparationState(address), manual: current.getManualCompactionState(address),
        unconfirmed: current.getUnconfirmedCompaction(address), notices: uptake.mock.calls.length });
    }
    expect(observed[1]).toEqual(observed[0]);
    expect(observed[0]).toEqual({ owed: null, preparation: null, manual: null, unconfirmed: null, notices: 0 });
  });
});
