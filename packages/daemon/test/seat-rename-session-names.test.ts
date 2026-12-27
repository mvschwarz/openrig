import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { SeatAddressIdentity } from "../src/domain/seat-address-identity.js";
import { SeatRenameLifecycle } from "../src/domain/seat-rename-lifecycle.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { resolveSessionNodeId } from "../src/domain/queue-owner.js";
import { resolveSeat } from "../src/domain/seat-skill-apply.js";
import { resolveForkSourceNode } from "../src/routes/agent-images.js";
import { resolveSeatNode } from "../src/routes/compaction.js";
import { resolveCaller } from "../src/domain/claude-fleet-restart.js";
import { nodeRuntimeOf } from "../src/domain/workflow-projector.js";
import { seatRuntimeHomeBySession } from "../src/domain/seat-runtime-home.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { resolveDefaultReceiver } from "../src/domain/default-receiver.js";
import { promptSeatRemoval } from "../src/domain/queue-wake-ladder.js";
import type { RigSpec } from "../src/domain/types.js";
import { createDaemon } from "../src/startup.js";
import { eraseQueue } from "../src/domain/queue-erasure.js";
import { WorkflowRuntime } from "../src/domain/workflow-runtime.js";
import { routingDependencies } from "../src/domain/routing-dependencies.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { withWatchdogReceipts } from "../src/domain/watchdog-delivery-receipts.js";

describe("current readers after renaming a seat with several saved sessions", () => {
  let db: Database.Database, rigs: RigRepository, sessions: SessionRegistry, queue: QueueRepository;
  let rename: SeatRenameLifecycle, rigId: string, home: string;
  let daemon: Awaited<ReturnType<typeof createDaemon>> | undefined;
  function wire(database: Database.Database, nativeQueue?: QueueRepository) {
    db = database; rigs = new RigRepository(db); sessions = new SessionRegistry(db);
    rigId = rigs.createRig("demo").id;
    queue = nativeQueue ?? new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    rename = new SeatRenameLifecycle(db,
      new SeatAddressIdentity(db, queue, new WatchdogJobsRepository(db)),
      new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name)),
      { probeSession: async () => ({ state: "absent" }) },
      { configConflicts: () => [], topologyRoot: () => join(home, "topology") });
  }
  function add(member: string) {
    const pod = new PodRepository(db).getPodByNamespace(rigId, "dev")
      ?? new PodRepository(db).createPod(rigId, "dev", "Development");
    const rigSpec: RigSpec = { version: "1", name: "demo", pods: [{ id: "dev", label: "Development", members: [
      { id: member, runtime: "codex", agentRef: "worker", profile: "default", cwd: home }], edges: [] }], edges: [] };
    const node = rigs.addNode(rigId, `dev.${member}`, { runtime: "codex", podId: pod.id, cwd: home,
      env: { CODEX_HOME: join(home, member) }, launchRecipe: { version: 1, rigRoot: home, rigSpec } });
    const name = `dev-${member}@demo`;
    const first = sessions.registerSession(node.id, name);
    sessions.updateStatus(first.id, "running");
    const latest = sessions.registerSession(node.id, name);
    sessions.updateStatus(latest.id, "running"); sessions.markIntentionallyStopped(latest.id);
    const generation = sessions.mintOccupantTenure(node.id, "fresh").generationUuid;
    return { nodeId: node.id, firstId: first.id, sessionId: latest.id, generation, member };
  }
  async function move(nodeId: string, member: string) {
    return rename.apply({ renameId: `move-${nodeId}-${member}`, plan: await rename.preview(nodeId, `dev.${member}`),
      actor: "operator@demo", reason: "new role" });
  }
  const readers = [
    ["queue owner", (name: string) => resolveSessionNodeId(db, name)],
    ["resume context", (name: string) => sessions.findResumeContextByName(name)?.nodeId ?? null],
    ["skills", (name: string) => { const r = resolveSeat(db, name); return r.ok ? r.seat.nodeId : null; }],
    ["fork", (name: string) => resolveForkSourceNode(db, name)?.nodeId ?? null],
    ["compaction", (name: string) => resolveSeatNode(db, name)?.node.node_id ?? null],
    ["fleet", (name: string) => resolveCaller(db, name)?.nodeId ?? null],
    ["activity", (name: string) => new AgentActivityStore({ db, eventBus: new EventBus(db) }).resolveSession({ sessionName: name })?.nodeId ?? null],
  ] as const;
  function current(name: string, seat: ReturnType<typeof add>) {
    for (const [label, read] of readers) expect.soft(read(name), label).toBe(seat.nodeId);
    expect.soft(nodeRuntimeOf(db, name), "workflow runtime").toBe("codex");
    expect.soft(seatRuntimeHomeBySession(db, name, "codex"), "runtime home").toBe(join(home, seat.member));
    expect.soft(resolveDefaultReceiver(db, () => name), "default receiver").toMatchObject({ state: "stopped" });
    expect.soft(sessions.currentOccupantGenerationForSession(name), "occupant generation").toBe(seat.generation);
  }
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "rename-session-names-")); wire(cloneAllMigrationsTestDb()); });
  afterEach(() => {
    daemon?.eventLoopMonitor.stop(); db.close(); daemon = undefined;
    vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true });
  });

  it("all eleven readers follow the older stopped seat in a swap, a second rename and rename-back", async () => {
    const alpha = add("alpha"), beta = add("beta");
    await move(beta.nodeId, "temp"); await move(alpha.nodeId, "beta");
    current("dev-beta@demo", alpha); current("dev-temp@demo", beta);
    await move(alpha.nodeId, "gamma"); current("dev-gamma@demo", alpha);
    await move(alpha.nodeId, "alpha"); current("dev-alpha@demo", alpha);
    await move(beta.nodeId, "beta"); current("dev-beta@demo", beta);
    for (const [label, read] of readers) expect.soft(read("dev-temp@demo"), label).toBeNull();
  });

  it("node-scoped activity resolution never borrows another node's same-named session", () => {
    const alpha = add("alpha");
    rigs.archiveRig(rigId); rigId = rigs.createRig("demo").id;
    add("alpha");
    expect(new AgentActivityStore({ db, eventBus: new EventBus(db) }).resolveSession({ nodeId: alpha.nodeId }))
      .toMatchObject({ nodeId: alpha.nodeId, sessionId: alpha.sessionId });
  });

  it("after a rename, no row of the node carries an address from its release entries", async () => {
    const alpha = add("alpha");
    const otherHistory = sessions.registerSession(alpha.nodeId, "dev-earlier@demo");
    const current = sessions.registerSession(alpha.nodeId, "dev-alpha@demo");
    sessions.updateStatus(current.id, "running"); sessions.markIntentionallyStopped(current.id);
    await move(alpha.nodeId, "beta");
    expect(db.prepare(`SELECT 1 FROM sessions s JOIN seat_address_releases h
      ON h.node_id = s.node_id AND h.address = s.session_name WHERE s.node_id = ?`).get(alpha.nodeId)).toBeUndefined();
    expect(sessions.findResumeContextByName("dev-earlier@demo")?.sessionId).toBe(otherHistory.id);
    for (const name of ["dev-alpha@demo"]) {
      for (const [label, read] of readers) expect.soft(read(name), `${label}: ${name}`).toBeNull();
      expect.soft(queue.classifyDestinationOf(name), name).toMatchObject({ class: "unroutable" });
    }
  });

  it("refuses mixed logical and saved physical names in preview and apply without changing their files", async () => {
    const alpha = add("alpha");
    const transcriptsRoot = join(home, "transcripts"); mkdirSync(join(transcriptsRoot, "demo"), { recursive: true });
    const oldLog = join(transcriptsRoot, "demo", "dev-alpha@demo.log");
    writeFileSync(oldLog, "logical-name history\n");
    writeFileSync(join(transcriptsRoot, "demo", "dev-pinned@demo.log"), "physical-name history\n");
    rename = new SeatRenameLifecycle(db, new SeatAddressIdentity(db, queue, new WatchdogJobsRepository(db)),
      new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name)), { probeSession: async () => ({ state: "absent" }) },
      { configConflicts: () => [], topologyRoot: () => join(home, "topology"),
        native: { home, transcriptsRoot, invalidate: () => {} } });
    const plan = await rename.preview(alpha.nodeId, "dev.beta");
    const pinned = sessions.registerSession(alpha.nodeId, "dev-pinned@demo");
    sessions.updateStatus(pinned.id, "running"); sessions.markIntentionallyStopped(pinned.id);
    const refusal = /unsupported.*saved session 'dev-pinned@demo'.*address 'dev-alpha@demo'/;
    await expect(rename.preview(alpha.nodeId, "dev.beta")).rejects.toThrow(refusal);
    await expect(rename.apply({ renameId: "changed-name", plan, actor: "operator@demo", reason: "new role" })).rejects.toThrow(refusal);
    expect(readFileSync(oldLog, "utf8")).toBe("logical-name history\n");
    expect(readFileSync(join(transcriptsRoot, "demo", "dev-pinned@demo.log"), "utf8")).toBe("physical-name history\n");
    expect(existsSync(join(transcriptsRoot, "demo", "dev-beta@demo.log"))).toBe(false);
    expect(rigs.getRig(rigId)?.nodes.find(n => n.id === alpha.nodeId)?.logicalId).toBe("dev.alpha");
    expect(db.prepare("SELECT 1 FROM seat_address_releases WHERE node_id=?").get(alpha.nodeId)).toBeUndefined();
  });

  it("a freed name has no terminal receiver or wake receiver while the renamed seat runs", async () => {
    const alpha = add("alpha"); await move(alpha.nodeId, "beta");
    const live = sessions.registerSession(alpha.nodeId, "dev-beta@demo");
    sessions.updateStatus(live.id, "running"); sessions.updateBinding(alpha.nodeId, { tmuxSession: "dev-beta@demo" });
    expect(queue.classifyDestinationOf("dev-alpha@demo")).toMatchObject({ class: "unroutable" });
    expect(queue.noWakeReceiverNow("dev-alpha@demo")).toBe(true);
    const later = add("alpha"); sessions.updateStatus(later.sessionId, "running");
    sessions.updateBinding(later.nodeId, { tmuxSession: "dev-alpha@demo" });
    expect(queue.classifyDestinationOf("dev-alpha@demo")).toMatchObject({ class: "pane-bound" });
    expect(queue.noWakeReceiverNow("dev-alpha@demo")).toBe(false);
  });

  it("an archived rig's released running row cannot keep an old prompt alive", async () => {
    const alpha = add("alpha"); await move(alpha.nodeId, "beta");
    // An old running row may survive a later stopped registration.
    sessions.updateStatus(alpha.firstId, "running"); rigs.archiveRig(rigId);
    expect(promptSeatRemoval(db, "dev-alpha@demo", [`prompt-rig:${rigId}`])).toBe("rig archived");
  });

  it("a deliberate stop at a former name cannot suppress a missed-duty report for its later use", async () => {
    const alpha = add("alpha"); sessions.markIntentionallyStopped(alpha.firstId); await move(alpha.nodeId, "beta");
    const outbox = new OutboxHandler(db), id = "watchdog-occurrence-later-duty";
    outbox.record({ outboxId: id, senderSession: "watchdog@system", destinationSession: "dev-alpha@demo", body: "do the duty" });
    outbox.markFailed(id);
    db.prepare("UPDATE outbox_entries SET guard_delivery = ? WHERE outbox_id = ?").run(JSON.stringify({ watchdog: {
      attempts: 1, message: "do the duty", dueAt: "2026-01-01T00:00:00Z", owedUntil: "2026-01-02T00:00:00Z", everySeconds: 86400,
    } }), id);
    const deliver = withWatchdogReceipts(async () => { throw new Error("reconciliation must not type"); },
      { outbox, now: () => new Date("2026-01-03T00:00:00Z"), retryIntervalSeconds: 300, retryCap: 3 });
    expect(deliver.reconcile?.({ jobId: "duty", policy: "periodic-reminder", occurrenceId: "later-duty" }))
      .toMatchObject({ missedDuty: { phase: "missed" }, occurrenceComplete: true });
  });

  it("a workflow warns about a freed preferred target even while its former node is running", async () => {
    const alpha = add("alpha"); await move(alpha.nodeId, "beta");
    const live = sessions.registerSession(alpha.nodeId, "dev-beta@demo"); sessions.updateStatus(live.id, "running");
    const runtime = new WorkflowRuntime({ db, eventBus: new EventBus(db), queueRepo: queue,
      exceptionDial: { hostDefault: () => null, humanFallbackSeat: "human@host" } });
    const spec = join(home, "workflow.yaml");
    writeFileSync(spec, `workflow:
  id: rename-liveness
  version: 1
  objective: choose the current target
  entry: {role: worker}
  roles: {worker: {preferred_targets: [dev-alpha@demo]}}
  steps: [{id: act, actor_role: worker, allowed_exits: [done]}]
  invariants: {allowed_exits: [done]}
`);
    expect(runtime.validate(spec).issues.some(i => i.code === "role_no_live_preferred_target")).toBe(true);
    const later = add("alpha"); sessions.updateStatus(later.sessionId, "running");
    expect(runtime.validate(spec).issues.some(i => i.code === "role_no_live_preferred_target")).toBe(false);
  });

  it("rig-wide queue erasure requires every released name, without making those names current aliases", async () => {
    const alpha = add("alpha"); await move(alpha.nodeId, "beta"); await move(alpha.nodeId, "gamma");
    await expect(eraseQueue(db, { scope: { kind: "members", rig: rigId, members: ["dev-gamma@demo"] }, apply: false }))
      .rejects.toMatchObject({ code: "erase_rig_mismatch" });
    await expect(eraseQueue(db, { scope: { kind: "members", rig: rigId,
      members: ["dev-alpha@demo", "dev-beta@demo", "dev-gamma@demo"] }, apply: false })).resolves.toBeDefined();
    expect(resolveSessionNodeId(db, "dev-alpha@demo")).toBeNull();
  });

  it("routing dependencies name the renamed stopped target without an old-name alias", async () => {
    const alpha = add("alpha"), peer = add("peer"); sessions.updateStatus(peer.sessionId, "running");
    rigs.addEdge(rigId, alpha.nodeId, peer.nodeId, "delegates_to");
    await move(alpha.nodeId, "beta");
    const report = routingDependencies(db, { configuredReceiver: () => null });
    expect(report.unavailable).toEqual([]);
    expect(report.findings).toContainEqual(expect.objectContaining({ code: "escalation-target", seat: "dev-beta@demo" }));
    expect(report.findings.some(f => f.seat === "dev-alpha@demo")).toBe(false);
  });

  it("startup advisories and activity use the freed name and its next holder correctly", async () => {
    db.close();
    vi.stubEnv("OPENRIG_NO_KERNEL", "1"); vi.stubEnv("OPENRIG_HOME", home);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 404 }));
    daemon = await createDaemon({ dbPath: ":memory:", tmuxExec: async () => "", cmuxExec: async () => "" } as Parameters<typeof createDaemon>[0]);
    wire(daemon.db, daemon.deps.queueRepo);
    const alpha = add("alpha"); await move(alpha.nodeId, "beta");
    const live = sessions.registerSession(alpha.nodeId, "dev-beta@demo");
    sessions.updateStatus(live.id, "running"); sessions.updateBinding(alpha.nodeId, { tmuxSession: "dev-beta@demo" });
    expect(queue.destinationAdvisory("dev-alpha@demo")).toMatchObject({ status: "missing" });
    const activity = vi.spyOn(daemon.deps.seatActivityService!, "getSeatState");
    queue.ownerActivity("dev-alpha@demo"); expect(activity).not.toHaveBeenCalled();
    const later = add("alpha"); sessions.updateStatus(later.sessionId, "running");
    sessions.updateBinding(later.nodeId, { tmuxSession: "dev-alpha@demo" });
    expect(queue.destinationAdvisory("dev-alpha@demo")).toBeNull();
    queue.ownerActivity("dev-alpha@demo"); expect(activity).toHaveBeenCalledWith(later.nodeId);
  });
});
