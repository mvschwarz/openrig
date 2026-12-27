import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { SeatAddressIdentity, seatNodeAtAddress } from "../src/domain/seat-address-identity.js";
import { SeatRenameLifecycle } from "../src/domain/seat-rename-lifecycle.js";
import { seatSkillPaths } from "../src/domain/seat-skill-storage.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import type { SessionProbe } from "../src/adapters/tmux.js";
import type { RigSpec } from "../src/domain/types.js";
import { currentSessionIdentityAction } from "../src/domain/session-identity-action.js";
import { resolveSeat } from "../src/domain/seat-skill-apply.js";
import { finishPendingSeatRenamePaths, assertNoPendingSeatPathReuse } from "../src/domain/seat-rename-paths.js";
import { DeclaredWatchdogs } from "../src/domain/declared-watchdogs.js";
import { RigSpecExporter } from "../src/domain/rigspec-exporter.js";
import { parse as parseYaml } from "yaml";
import { ThreadSeatMap, formatPostedStamp } from "../src/domain/gateway/slack/thread-seat-map.js";
import { seatRenameConfigConflicts } from "../src/domain/seat-rename-config.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { NetworkBindingStore } from "../src/domain/network/network-bindings.js";
import { makeThreadRouteResolver } from "../src/domain/gateway/slack/thread-routing.js";
import { slackSeatAddress, slackSeatNode } from "../src/domain/gateway/slack/seat-identity.js";

// Production SQLite, work writers and lifecycle guard; only read-only tmux observation is simulated.
describe("same-node rename lifecycle and immutable seat storage", () => {
  let db: Database.Database, rigs: RigRepository, sessions: SessionRegistry, queue: QueueRepository;
  let identity: SeatAddressIdentity, service: SeatRenameLifecycle;
  let rigId: string, nodeId: string, sessionId: string, home: string;
  let probe: (name: string) => Promise<SessionProbe>;
  let during: (() => Promise<void>) | undefined;
  const original = "dev-maker@demo", renamed = "build-maker@demo";
  const spec: RigSpec = { version: "1", name: "demo", pods: [{ id: "dev", label: "Development", members: [
    { id: "maker", agentRef: "worker", profile: "default", runtime: "codex", cwd: "/project/keep" },
    { id: "peer", agentRef: "reader", profile: "default", runtime: "codex", cwd: "/project/keep" }], edges: [{ kind: "delegates_to", from: "peer", to: "maker" }] }], edges: [] };

  function add(logicalId: string, address: string) {
    const [namespace, member] = logicalId.split(".") as [string, string];
    const pods = new PodRepository(db);
    const pod = pods.getPodByNamespace(rigId, namespace) ?? pods.createPod(rigId, namespace, namespace);
    const recipe: RigSpec = logicalId === "dev.maker" ? structuredClone(spec) : { ...structuredClone(spec), pods: [
      { id: namespace, label: namespace, members: [{ id: member, agentRef: "worker", profile: "default", runtime: "codex", cwd: "/project/keep" }], edges: [] }] };
    const node = rigs.addNode(rigId, logicalId, { runtime: "codex", podId: pod.id, cwd: "/project/keep",
      launchRecipe: { version: 1, rigRoot: "/specs/keep", rigSpec: recipe } });
    const session = sessions.registerSession(node.id, address);
    sessions.updateStatus(session.id, "running");
    sessions.markIntentionallyStopped(session.id);
    return { nodeId: node.id, sessionId: session.id };
  }
  const work = (destination = original) => queue.create({ sourceSession: original, destinationSession: destination,
    returnRoute: original, body: "same work", nudge: false });
  const paths = (id: string) => {
    const node = rigs.getRig(rigId)!.nodes.find(n => n.id === id)!;
    return seatSkillPaths({ rigId, logicalId: node.logicalId, storageKey: node.seatStorageKey, runtime: "codex", cwd: "/project/keep" }, home);
  };
  const apply = async (id = "rename-one", target = "build.maker", selected = nodeId) => service.apply({ renameId: id,
    plan: await service.preview(selected, target), reason: "new role name", actor: "operator@demo" });

  beforeEach(() => {
    db = cloneAllMigrationsTestDb(); rigs = new RigRepository(db); sessions = new SessionRegistry(db);
    rigId = rigs.createRig("demo").id;
    ({ nodeId, sessionId } = add("dev.maker", original));
    queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    identity = new SeatAddressIdentity(db, queue, new WatchdogJobsRepository(db));
    home = mkdtempSync(join(tmpdir(), "rename-storage-"));
    during = undefined;
    probe = async () => { await during?.(); return { state: "absent" }; };
    service = new SeatRenameLifecycle(db, identity, new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name)),
      { probeSession: name => probe(name) }, { configConflicts: () => [], topologyRoot: () => join(home, "topology") });
  });
  afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

  it("renaming a sender does not take a removed recipient's Slack conversation", async () => {
    const recipient = add("dev.peer", "dev-peer@demo");
    const row = await work("dev-peer@demo");
    rigs.deleteNode(recipient.nodeId);
    await apply();
    expect(slackSeatNode(db, "source", row.qitemId)).not.toBe(nodeId);
    add("dev.peer", "dev-peer@demo");
    const map = new ThreadSeatMap(db);
    map.open({ threadTs: "96.1", channel: "C1", human: "U1", seat: "dev-peer@demo", conversationId: row.qitemId });
    expect(map.resolveByThread("96.1", "C1")?.seat).toBe("dev-peer@demo");
  });

  it.each(["node", "rig", "archive"] as const)("preserves ordinary Slack routing and reuse after an unrenamed %s replacement", async kind => {
    const row = await work("human@people"), map = new ThreadSeatMap(db);
    map.open({ threadTs: "99.1", channel: "C1", human: "human@people", seat: original, conversationId: row.qitemId });
    map.recordPart({ threadTs: "99.1", messageTs: "99.2", channel: "C1", seat: original, conversationId: row.qitemId });
    if (kind === "node") rigs.deleteNode(nodeId);
    else {
      if (kind === "rig") rigs.deleteRig(rigId);
      else rigs.archiveRig(rigId);
      rigId = rigs.createRig("demo").id;
    }
    const replacement = add("dev.maker", original);
    expect(replacement.nodeId).not.toBe(nodeId);
    const route = makeThreadRouteResolver({ map, unroutedDestination: "fallback@demo" });
    expect.soft(route({ type: "message", thread_ts: "99.1", channel: "C1" })).toMatchObject({
      destination: original, correlationQitemId: row.qitemId, routeClass: "existing-thread",
    });
    expect.soft(map.partOf("99.2", "C1")?.seat).toBe(original);
    expect.soft(map.resolveOpenForPair("human@people", original)?.conversationId).toBe(row.qitemId);
    expect.soft(map.resolveOpenForConversation("human@people", original, row.qitemId)?.threadTs).toBe("99.1");
    expect(slackSeatAddress(db, "source", row.qitemId, original)).toBe(original);
  });

  it.each(["node", "rig", "archive"] as const)("does not lend explicitly renamed Slack history to a later holder after %s removal", async kind => {
    const row = await work("human@people"), map = new ThreadSeatMap(db);
    map.open({ threadTs: "98.1", channel: "C1", human: "human@people", seat: original, conversationId: row.qitemId });
    await apply();
    if (kind === "node") rigs.deleteNode(nodeId);
    else {
      if (kind === "rig") rigs.deleteRig(rigId);
      else rigs.archiveRig(rigId);
      rigId = rigs.createRig("demo").id;
    }
    add("dev.maker", original);
    expect(map.resolveByThread("98.1", "C1")).toBeNull();
    expect(map.resolveOpenForPair("human@people", original)).toBeNull();
    expect(slackSeatAddress(db, "source", row.qitemId, original)).toBeNull();
  });

  it("an ordinary replacement's later explicit rename claims its inherited name-based Slack conversations", async () => {
    const row = await work("human@people"), map = new ThreadSeatMap(db);
    map.open({ threadTs: "97.1", channel: "C1", human: "human@people", seat: original, conversationId: row.qitemId });
    rigs.deleteNode(nodeId);
    ({ nodeId, sessionId } = add("dev.maker", original));
    await apply(); add("dev.maker", original);
    expect.soft(map.resolveByThread("97.1", "C1")?.seat).toBe(renamed);
    expect.soft(map.resolveOpenForPair("human@people", renamed)?.conversationId).toBe(row.qitemId);
    expect.soft(map.resolveOpenForPair("human@people", original)).toBeNull();
    expect(slackSeatAddress(db, "source", row.qitemId, original)).toBe(renamed);
  });

  it("Slack roots and reply parts follow their original seat through name reuse and cache rebuild", async () => {
    const map = new ThreadSeatMap(db), row = await work("human@people");
    const root = { threadTs: "100.1", messageTs: "100.1", channel: "C1", human: "U1", seat: original, conversationId: row.qitemId };
    const part = { ...root, messageTs: "100.2" };
    map.open(root); map.recordPart(part);
    await apply(); add("dev.maker", original);
    expect.soft(map.resolveByThread(root.threadTs, root.channel)?.seat).toBe(renamed);
    expect.soft(map.partOf(part.messageTs, part.channel)?.seat).toBe(renamed);
    expect.soft(map.resolveOpenForPair(root.human, renamed)?.conversationId).toBe(row.qitemId);
    expect.soft(map.resolveOpenForPair(root.human, original)).toBeNull();
    db.exec("DELETE FROM thread_seat_map; DELETE FROM thread_part_map");
    map.rebuildFromStamps([formatPostedStamp(root), formatPostedStamp(part)]);
    expect.soft(map.resolveByThread(root.threadTs, root.channel)?.seat).toBe(renamed);
    expect.soft(map.partOf(part.messageTs, part.channel)?.seat).toBe(renamed);
    expect(queue.getById(row.qitemId)?.sourceSession).toBe(original);
  });

  it("a Slack post made after rename from an already owed ask keeps the ask's original seat", async () => {
    const row = await work("human@people"), map = new ThreadSeatMap(db);
    await apply(); add("dev.maker", original);
    map.open({ threadTs: "101.1", channel: "C1", human: "U1", seat: row.sourceSession, conversationId: row.qitemId });
    expect(map.resolveByThread("101.1", "C1")?.seat).toBe(renamed);
    expect(queue.getById(row.qitemId)?.sourceSession).toBe(original);
  });

  it("a person's root minted after the reply's wake finishes keeps the recipient's identity", async () => {
    const row = await queue.create({ sourceSession: "human@people", destinationSession: original, body: "Their words", nudge: false });
    await apply(); add("dev.maker", original);
    const map = new ThreadSeatMap(db);
    map.open({ threadTs: "103.1", channel: "C1", human: "human@people", seat: original, conversationId: row.qitemId, origin: "person" });
    expect(map.resolveByThread("103.1", "C1")?.seat).toBe(renamed);
  });

  it("an already closed but unposted notice keeps its original source identity", async () => {
    const row = await work("human@people");
    queue.update({ qitemId: row.qitemId, actorSession: original, state: "done", closureReason: "no-follow-on" });
    await apply(); add("dev.maker", original);
    const map = new ThreadSeatMap(db);
    map.open({ threadTs: "104.1", channel: "C1", human: "human@people", seat: original, conversationId: row.qitemId });
    expect(map.resolveByThread("104.1", "C1")?.seat).toBe(renamed);
    expect(queue.getById(row.qitemId)?.sourceSession).toBe(original);
  });

  it("a blocked work item's Slack conversation belongs to its recipient, not its historical sender", async () => {
    const peer = "dev-peer@demo";
    add("dev.peer", peer);
    const row = await work(peer);
    await apply(); add("dev.maker", original);
    const map = new ThreadSeatMap(db);
    map.open({ threadTs: "105.1", channel: "C1", human: "human@people", seat: peer, conversationId: row.qitemId });
    expect(map.resolveByThread("105.1", "C1")?.seat).toBe(peer);
  });

  it("a new Slack binding after preview invalidates the rename before any identity changes", async () => {
    const plan = await service.preview(nodeId, "build.maker");
    new ThreadSeatMap(db).open({ threadTs: "102.1", channel: "C1", human: "U1", seat: original, conversationId: "ask" });
    await expect(service.apply({ renameId: "drift", plan, actor: "operator@demo", reason: "role" })).rejects.toThrow(/changed/);
    expect(seatNodeAtAddress(db, original)).toBe(nodeId);
  });

  it.each(["agents.operator_session", "policies.idle_gate_qitem.opt_in_sessions"] as const)("rechecks %s inside the transaction after the process observations", async key => {
    const settings = new SettingsStore(join(home, "config.json"));
    service = new SeatRenameLifecycle(db, identity, new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name)),
      { probeSession: name => probe(name) }, { topologyRoot: () => join(home, "topology"),
        configConflicts: session => seatRenameConfigConflicts(session, { home, settings }) });
    const plan = await service.preview(nodeId, "build.maker");
    during = async () => { settings.set(key, original); };
    await expect(service.apply({ renameId: "settings-drift", plan, actor: "operator@demo", reason: "role" }))
      .rejects.toThrow(key);
    expect(seatNodeAtAddress(db, original)).toBe(nodeId);
    expect(db.prepare("SELECT * FROM seat_renames").all()).toEqual([]);
  });

  it("keeps the network connection and credential revision while projecting its current local name", async () => {
    const bindings = new NetworkBindingStore(db, home);
    const before = bindings.create({ session: original, hubUrl: "https://hub.example/mcp", hubSeat: "maker@demo@host-example",
      token: "synthetic-token", connection: "con_example", network: "net_example" });
    await apply(); add("dev.maker", original);
    expect(bindings.get(before.id)).toEqual({ ...before, localSession: renamed });
    expect(bindings.ofSeat(renamed)?.id).toBe(before.id);
    expect(bindings.ofSeat(original)).toBeNull();
  });

  it("refuses a network binding changed after preview, without changing the local identity", async () => {
    const bindings = new NetworkBindingStore(db, home);
    const plan = await service.preview(nodeId, "build.maker");
    bindings.create({ session: original, hubUrl: "https://hub.example/mcp", hubSeat: "maker@demo@host-example", token: "synthetic-token" });
    await expect(service.apply({ renameId: "network-drift", plan, actor: "operator@demo", reason: "role" })).rejects.toThrow(/changed/);
    expect(seatNodeAtAddress(db, original)).toBe(nodeId);
  });

  it("previews without writes, then keeps files, settings, stable edges and restore recipes when the old name is reused", async () => {
    const row = await work();
    const beforePaths = paths(nodeId);
    mkdirSync(beforePaths.skillsRoot, { recursive: true });
    writeFileSync(beforePaths.catalogPath, "original catalog\n");
    writeFileSync(join(beforePaths.skillsRoot, "original.txt"), "authored bytes reference dev-maker@demo\n");
    const changes = db.prepare("SELECT total_changes() AS n").get();
    const plan = await service.preview(nodeId, "build.maker");
    expect(db.prepare("SELECT total_changes() AS n").get()).toEqual(changes);
    const done = await service.apply({ renameId: "rename-one", plan, actor: "operator@demo", reason: "new role name" });
    expect(done).toMatchObject({ state: "complete", to: renamed });
    expect(seatNodeAtAddress(db, renamed)).toBe(nodeId);
    expect(seatNodeAtAddress(db, original)).toBeNull();
    expect(queue.getById(row.qitemId)).toMatchObject({ destinationSession: renamed, returnRoute: renamed });
    expect(paths(nodeId)).toEqual(beforePaths);
    const later = add("dev.maker", original);
    expect(paths(later.nodeId).root).not.toBe(beforePaths.root);
    expect(existsSync(paths(later.nodeId).catalogPath)).toBe(false);
    expect(readFileSync(join(paths(nodeId).skillsRoot, "original.txt"), "utf8")).toBe("authored bytes reference dev-maker@demo\n");
    const node = rigs.getRig(rigId)!.nodes.find(n => n.id === nodeId)!;
    expect(node).toMatchObject({ logicalId: "build.maker", cwd: "/project/keep", seatStorageKey: "dev.maker" });
    const saved = rigs.getNodeLaunchRecipe(nodeId)!;
    expect(saved.rigRoot).toBe("/specs/keep");
    expect(saved.rigSpec.pods.find(p => p.id === "build")!.members[0]!.id).toBe("maker");
    expect(saved.rigSpec.edges).toContainEqual({ kind: "delegates_to", from: "dev.peer", to: "build.maker" });
    expect(saved.rigSpec.pods.find(p => p.id === "dev")!.members.map(m => m.id)).toEqual(["peer"]);
    // Replay uses the accepted node even though the caller's former spelling now denotes another seat.
    service = new SeatRenameLifecycle(db, identity, new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name)),
      { probeSession: name => probe(name) }, { configConflicts: () => [], topologyRoot: () => join(home, "topology") });
    expect(await service.apply({ renameId: "rename-one", plan, actor: "operator@demo", reason: "new role name" })).toEqual(done);
  });

  it("can rename the later holder too, then rename the original back without handing over either storage", async () => {
    await apply();
    const firstPaths = paths(nodeId);
    const later = add("dev.maker", original);
    const laterPaths = paths(later.nodeId);
    await apply("later", "review.maker", later.nodeId);
    expect(paths(later.nodeId)).toEqual(laterPaths);
    await apply("back", "dev.maker");
    expect(seatNodeAtAddress(db, original)).toBe(nodeId);
    expect(paths(nodeId)).toEqual(firstPaths);
    expect(paths(later.nodeId).root).not.toBe(firstPaths.root);
  });

  it("another rename cannot take the old name while its predecessor's completed move still needs acknowledgment", async () => {
    const before = join(home, "topology", "rigs", "demo", "seats", "dev-maker");
    mkdirSync(before, { recursive: true }); writeFileSync(join(before, "RECAP.md"), "same earned work");
    service = new SeatRenameLifecycle(db, identity, new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name)),
      { probeSession: name => probe(name) }, { configConflicts: () => [], topologyRoot: () => join(home, "topology"),
        move: (from, to) => { renameSync(from, to); throw new Error("move acknowledgment lost"); } });
    await expect(apply()).rejects.toThrow("move acknowledgment lost");
    const later = add("dev.peer", "dev-peer@demo");
    await expect(service.preview(later.nodeId, "dev.maker")).rejects.toThrow(/unfinished rename|unfinished.*move/);
    finishPendingSeatRenamePaths(db, nodeId);
    await expect(service.preview(later.nodeId, "dev.maker")).resolves.toMatchObject({ readiness: { canApply: true } });
  });

  it("retrying an older completed receipt flushes the writer for the actual later pending move", async () => {
    const preparation = (name: string) => join(home, "compaction", "preparation", name);
    mkdirSync(preparation(original), { recursive: true });
    writeFileSync(join(preparation(original), "final.json"), "original record");
    let failMoves = false;
    service = new SeatRenameLifecycle(db, identity, new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name)),
      { probeSession: name => probe(name) }, { configConflicts: () => [], topologyRoot: () => join(home, "topology"),
        native: { home, transcriptsRoot: join(home, "transcripts"), invalidate: () => {},
          beforeMove: from => writeFileSync(join(preparation(from), "final.json"), `final record for ${from}`) },
        move: (from, to) => { if (failMoves) throw new Error("second move interrupted"); renameSync(from, to); } });
    await apply("first", "build.maker");
    failMoves = true;
    await expect(apply("second", "review.maker")).rejects.toThrow("second move interrupted");
    writeFileSync(join(preparation(renamed), "final.json"), "retiring writer still owes its final record");
    failMoves = false;
    expect(await service.retry({ renameId: "first", source: nodeId, to: "build.maker", reason: "new role name", actor: "operator@demo" }))
      .toMatchObject({ renameId: "first", to: renamed, state: "complete" });
    expect(readFileSync(join(preparation("review-maker@demo"), "final.json"), "utf8")).toBe(`final record for ${renamed}`);
    expect(existsSync(preparation(renamed))).toBe(false);
  });

  it("keeps a declared watchdog on its renamed node through old-name reuse, export and member removal", async () => {
    const declaration = { id: "reminder", policy: "periodic-reminder" as const, target: "dev.maker", intervalSeconds: 60, message: "same authored reminder" };
    rigs.setRigWatchdogs(rigId, [declaration]);
    const recipe = rigs.getNodeLaunchRecipe(nodeId)!;
    recipe.rigSpec.watchdogs = [declaration];
    db.prepare("UPDATE nodes SET launch_recipe_json=? WHERE id=?").run(JSON.stringify(recipe), nodeId);
    const jobs = new WatchdogJobsRepository(db), declared = new DeclaredWatchdogs({ db, rigRepo: rigs, jobsRepo: jobs });
    expect(declared.armForNode(rigId, nodeId)).toEqual([]);
    const originalJob = jobs.listDeclaredOwnedBy(rigId)[0]!;
    await apply();
    expect(jobs.getByIdOrThrow(originalJob.jobId).targetSession).toBe(renamed);
    const later = add("dev.maker", original);
    expect(declared.armForNode(rigId, later.nodeId)).toEqual([]);
    expect.soft(jobs.listDeclaredOwnedBy(rigId).filter(job => job.state === "active").map(job => ({ id: job.jobId, target: job.targetSession })))
      .toEqual([{ id: originalJob.jobId, target: renamed }]);
    expect.soft(rigs.getRigWatchdogs(rigId)).toEqual({ list: [{ ...declaration, target: "build.maker" }] });
    expect.soft(rigs.getNodeLaunchRecipe(nodeId)?.rigSpec.watchdogs).toEqual([{ ...declaration, target: "build.maker" }]);
    expect.soft(parseYaml(jobs.getByIdOrThrow(originalJob.jobId).specYaml)).toMatchObject({ context: { target_member: "build.maker" }, message: declaration.message });
    const exporter = new RigSpecExporter({ rigRepo: rigs, sessionRegistry: sessions, podRepo: new PodRepository(db) });
    expect.soft(exporter.exportRig(rigId)).toMatchObject({ watchdogs: [{ ...declaration, target: "build.maker" }] });
    expect.soft(exporter.watchdogsNotCarried(rigId)).toEqual([]);
    expect(declared.armForNode(rigId, nodeId)).toEqual([]);
    expect.soft(jobs.listDeclaredOwnedBy(rigId).filter(job => job.state === "active").map(job => job.jobId)).toEqual([originalJob.jobId]);
    declared.retireForMember(rigId, "build.maker");
    expect.soft(jobs.getByIdOrThrow(originalJob.jobId)).toMatchObject({ state: "terminal", terminalReason: "member removed" });
  });

  it("refuses a changed declaration even when no watchdog has armed yet", async () => {
    const plan = await service.preview(nodeId, "build.maker");
    rigs.setRigWatchdogs(rigId, [{ id: "late", policy: "periodic-reminder", target: "dev.maker", intervalSeconds: 60, message: "new declaration" }]);
    await expect(service.apply({ renameId: "declaration-drift", plan, reason: "rename", actor: "operator" })).rejects.toThrow(/changed/);
    expect(seatNodeAtAddress(db, original)).toBe(nodeId);
  });

  it("keeps main's ordinary remove-and-add storage path and retained files for a seat that was never renamed", () => {
    const first = paths(nodeId);
    mkdirSync(first.skillsRoot, { recursive: true });
    writeFileSync(join(first.skillsRoot, "kept.txt"), "cleanup kept this authored file\n");
    rigs.deleteNode(nodeId);
    const later = add("dev.maker", original);
    expect(paths(later.nodeId).root).toBe(first.root);
    expect(readFileSync(join(paths(later.nodeId).skillsRoot, "kept.txt"), "utf8")).toBe("cleanup kept this authored file\n");
  });

  it("retains a removed renamed seat's storage reservation so a later holder cannot inherit its files", async () => {
    const first = paths(nodeId);
    await apply();
    rigs.deleteNode(nodeId);
    const later = add("dev.maker", original);
    expect(paths(later.nodeId).root).not.toBe(first.root);
  });

  it("returns a running seat's preview with its stop step and refuses apply without native mutation", async () => {
    sessions.updateStatus(sessionId, "running");
    sessions.updateBinding(nodeId, { tmuxSession: original, tmuxPane: "%1" });
    const plan = await service.preview(nodeId, "build.maker");
    expect(plan.readiness).toMatchObject({ canApply: false, message: expect.stringContaining("rig seat stop " + original) });
    await expect(service.apply({ renameId: "running", plan, reason: "rename", actor: "operator@demo" })).rejects.toThrow(/Stop this seat first/);
    expect(sessions.resolveAddress(original)?.nodeId).toBe(nodeId);
  });

  it.each(["present", "transport_unavailable"] as const)("does not rename when the old or target process is %s", async state => {
    for (const name of [original, renamed]) {
      probe = async n => n === name ? state === "present" ? { state } : { state, cause: "socket permission denied" } : { state: "absent" };
      const plan = await service.preview(nodeId, "build.maker");
      expect(plan.readiness.canApply).toBe(false);
      await expect(service.apply({ renameId: "not-stopped", plan, reason: "rename", actor: "operator@demo" })).rejects.toThrow(/nothing renamed/);
    }
  });

  it("allows confirmed intentional stop when the private tmux server itself no longer exists", async () => {
    probe = async () => ({ state: "transport_unavailable", cause: "no server running on /synthetic/socket" });
    expect(await apply()).toMatchObject({ state: "complete" });
  });

  it("refuses forged or stale plans, including work and definition drift during read-only probes", async () => {
    const plan = await service.preview(nodeId, "build.maker");
    await expect(service.apply({ renameId: "forged", plan: { ...plan, nextSession: "foreign@elsewhere" }, reason: "rename", actor: "operator@demo" })).rejects.toThrow(/changed/);
    let lateId = "";
    during = async () => { during = undefined; lateId = (await work()).qitemId; };
    await expect(service.apply({ renameId: "late", plan, reason: "rename", actor: "operator@demo" })).rejects.toThrow(/changed/);
    expect(queue.getById(lateId)?.destinationSession).toBe(original);
    const fresh = await service.preview(nodeId, "build.maker");
    during = async () => { during = undefined; db.prepare("UPDATE nodes SET cwd='/new/choice' WHERE id=?").run(nodeId); };
    await expect(service.apply({ renameId: "drift", plan: fresh, reason: "rename", actor: "operator@demo" })).rejects.toThrow(/changed/);
    expect(queue.getById(lateId)?.destinationSession).toBe(original);
    expect(await apply()).toMatchObject({ state: "complete" });
    expect(queue.getById(lateId)?.destinationSession).toBe(renamed);
  });

  it("rolls the whole definition, work and ownership reservation back when the receipt cannot commit; retry is atomic", async () => {
    const row = await work();
    const plan = await service.preview(nodeId, "build.maker");
    const request = { renameId: "atomic", plan, reason: "rename", actor: "operator@demo" };
    db.exec("CREATE TRIGGER break_rename BEFORE INSERT ON seat_renames BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
    await expect(service.apply(request)).rejects.toThrow(/fixture failure/);
    expect(rigs.getRig(rigId)!.nodes.find(n => n.id === nodeId)?.logicalId).toBe("dev.maker");
    expect(queue.getById(row.qitemId)?.destinationSession).toBe(original);
    expect(db.prepare("SELECT * FROM seat_identity_carries").all()).toEqual([]);
    expect(db.prepare("SELECT * FROM seat_renames").all()).toEqual([]);
    db.exec("DROP TRIGGER break_rename");
    expect(await service.apply(request)).toMatchObject({ state: "complete" });
    expect(queue.getById(row.qitemId)?.destinationSession).toBe(renamed);
    await expect(service.apply({ ...request, reason: "different" })).rejects.toThrow(/different request/);
  });

  it("rejects occupied, cross-rig and ambiguous target identities before effects", async () => {
    add("review.other", "review-other@demo");
    await expect(service.preview(nodeId, "review.other")).rejects.toThrow(/conflict|exists/);
    await expect(service.preview(nodeId, "maker@another-rig")).rejects.toThrow(/pod.member/);
  });

  it.each(["pi", "omp", "omp-tui"])("refuses %s clearly because its native session files hold absolute paths", async runtime => {
    db.prepare("UPDATE nodes SET runtime=? WHERE id=?").run(runtime, nodeId);
    await expect(service.preview(nodeId, "build.maker")).rejects.toThrow(/their own session files hold absolute paths/);
    expect(db.prepare("SELECT * FROM seat_renames").all()).toEqual([]);
  });

  it("refuses a move into a live pod with different continuity instead of changing the seat's behavior", async () => {
    new PodRepository(db).createPod(rigId, "review", "Review", { continuityPolicyJson: '{"on_failure":"hold"}' });
    await expect(service.preview(nodeId, "review.maker")).rejects.toThrow(/different continuity policy/);
  });

  it("builds generated startup identity from the renamed seat, and doesn't resolve its old history as current skill ownership", async () => {
    const latest = sessions.registerSession(nodeId, original);
    sessions.markIntentionallyStopped(latest.id);
    await apply();
    const current = currentSessionIdentityAction(db, nodeId, renamed, "codex");
    expect(current?.value).toContain("- logical_id: build.maker");
    expect(current?.value).toContain("- session: " + renamed);
    expect(current?.value).not.toContain(original);
    expect(current?.value).not.toContain("- pod: dev");
    expect(resolveSeat(db, original)).toMatchObject({ ok: false });
    expect(resolveSeat(db, renamed)).toMatchObject({ ok: true, seat: { nodeId, storageKey: "dev.maker" } });
    const later = add("dev.maker", original);
    expect(resolveSeat(db, original)).toMatchObject({ ok: true, seat: { nodeId: later.nodeId } });
  });

  const tree = (seat: string) => join(home, "topology", "rigs", "demo", "seats", seat);
  function recap(seat = "dev-maker", content = "earned recap\n") {
    mkdirSync(tree(seat), { recursive: true });
    writeFileSync(join(tree(seat), "RECAP.md"), content);
  }
  const folderPending = () => db.prepare("SELECT path_moves_pending AS pending FROM seat_renames ORDER BY seq DESC LIMIT 1").get() as { pending: number };

  it.each([false, true])("reserves the flattened session path across alternate pod/member splits while a move is pending, removed node=%s", removed => {
    db.prepare(`INSERT INTO seat_renames(rename_id,node_id,from_logical_id,to_logical_id,from_session,to_session,request_json,result_json,path_moves_pending)
      VALUES ('flattened',?,'dev.a-b','ops.maker','dev-a-b@demo','ops-maker@demo','{}','{}',1)`).run(nodeId);
    if (removed) db.prepare("DELETE FROM nodes WHERE id=?").run(nodeId);
    expect(() => assertNoPendingSeatPathReuse(db, rigId, "dev.a-b")).toThrow(/unfinished rename/);
    expect(() => assertNoPendingSeatPathReuse(db, rigId, "dev-a.b")).toThrow(/unfinished rename/);
    expect(() => assertNoPendingSeatPathReuse(db, rigId, "dev.other")).not.toThrow();
  });

  it("changes active external edges while leaving archived rig history untouched", async () => {
    const archived = rigs.createRig("archived").id, historicalNode = rigs.addNode(archived, "dev.old");
    const oldEdge = rigs.addEdge(archived, historicalNode.id, original, "escalates_to");
    const liveEdge = rigs.addEdge(rigId, nodeId, original, "escalates_to");
    db.prepare("UPDATE rigs SET archived_at=CURRENT_TIMESTAMP WHERE id=?").run(archived);
    await apply();
    expect(db.prepare("SELECT target_ref AS target FROM edges WHERE id=?").get(oldEdge.id)).toEqual({ target: original });
    expect(db.prepare("SELECT target_ref AS target FROM edges WHERE id=?").get(liveEdge.id)).toEqual({ target: renamed });
  });

  it("moves the entire topology folder, keeps a later holder empty, then moves both earned trees back by identity", async () => {
    recap();
    mkdirSync(join(tree("dev-maker"), "recap-superseded"));
    writeFileSync(join(tree("dev-maker"), "recap-superseded", "earlier.md"), "earlier decisions\n");
    await apply();
    expect(existsSync(tree("dev-maker"))).toBe(false);
    expect(readFileSync(join(tree("build-maker"), "RECAP.md"), "utf8")).toBe("earned recap\n");
    expect(readFileSync(join(tree("build-maker"), "recap-superseded", "earlier.md"), "utf8")).toBe("earlier decisions\n");
    expect(folderPending().pending).toBe(0);
    const later = add("dev.maker", original);
    expect(existsSync(tree("dev-maker"))).toBe(false);
    recap("dev-maker", "later holder's recap\n");
    await apply("later-folder", "review.maker", later.nodeId);
    await apply("return-folder", "dev.maker");
    expect(readFileSync(join(tree("dev-maker"), "RECAP.md"), "utf8")).toBe("earned recap\n");
    expect(readFileSync(join(tree("review-maker"), "RECAP.md"), "utf8")).toBe("later holder's recap\n");
  });

  it("refuses even an empty target folder in preview and rechecks it before committing", async () => {
    recap();
    const plan = await service.preview(nodeId, "build.maker");
    mkdirSync(tree("build-maker"));
    await expect(service.preview(nodeId, "build.maker")).rejects.toThrow(tree("build-maker"));
    await expect(service.apply({ renameId: "folder-collision", plan, reason: "rename", actor: "operator" })).rejects.toThrow(/already exists/);
    expect(readFileSync(join(tree("dev-maker"), "RECAP.md"), "utf8")).toBe("earned recap\n");
    expect(db.prepare("SELECT * FROM seat_renames").all()).toEqual([]);
  });

  it.each(["before move", "after move"])("finishes an interrupted folder move %s on exact retry without repeating the move", async where => {
    recap();
    let calls = 0;
    const mover = (from: string, to: string) => {
      calls++;
      if (where === "after move") renameSync(from, to);
      throw new Error("lost folder acknowledgement");
    };
    service = new SeatRenameLifecycle(db, identity, new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name)),
      { probeSession: name => probe(name) }, { configConflicts: () => [], topologyRoot: () => join(home, "topology"), move: mover });
    const request = { renameId: "folder-interrupt", plan: await service.preview(nodeId, "build.maker"), actor: "operator", reason: "rename" };
    await expect(service.apply(request)).rejects.toThrow(/lost folder acknowledgement/);
    expect(folderPending().pending).toBe(1);
    expect(seatNodeAtAddress(db, renamed)).toBe(nodeId);
    expect(() => add("dev.maker", original)).toThrow(/unfinished rename/);
    service = new SeatRenameLifecycle(db, identity, new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name)),
      { probeSession: name => probe(name) }, { configConflicts: () => [], topologyRoot: () => join(home, "topology") });
    expect(await service.apply(request)).toMatchObject({ state: "complete" });
    expect(calls).toBe(1);
    expect(folderPending().pending).toBe(0);
    expect(existsSync(tree("dev-maker"))).toBe(false);
    expect(readFileSync(join(tree("build-maker"), "RECAP.md"), "utf8")).toBe("earned recap\n");
  });

  it("preserves both trees when completion finds a destination created after the database commit", async () => {
    recap();
    service = new SeatRenameLifecycle(db, identity, new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name)),
      { probeSession: name => probe(name) }, { configConflicts: () => [], topologyRoot: () => join(home, "topology"), move: () => { throw new Error("interrupted"); } });
    await expect(apply()).rejects.toThrow(/interrupted/);
    recap("build-maker", "someone else's folder\n");
    expect(() => finishPendingSeatRenamePaths(db, nodeId)).toThrow(/will not be overwritten/);
    expect(folderPending().pending).toBe(1);
    expect(readFileSync(join(tree("build-maker"), "RECAP.md"), "utf8")).toBe("someone else's folder\n");
    expect(readFileSync(join(tree("dev-maker"), "RECAP.md"), "utf8")).toBe("earned recap\n");
  });
});
