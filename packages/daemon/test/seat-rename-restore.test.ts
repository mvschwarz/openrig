import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { launchCommand } from "../../cli/src/commands/launch.js";
import { nodesRoutes } from "../src/routes/sessions.js";
import type Database from "better-sqlite3";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import { TranscriptStore } from "../src/domain/transcript-store.js";
import { clearAllTranscriptRotationsForTest } from "../src/domain/transcript-rotation.js";
import { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import { RigLifecycleService } from "../src/domain/rig-lifecycle-service.js";
import { DiscoveryRepository } from "../src/domain/discovery-repository.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { CheckpointStore } from "../src/domain/checkpoint-store.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { SeatAddressIdentity } from "../src/domain/seat-address-identity.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { SeatRenameLifecycle } from "../src/domain/seat-rename-lifecycle.js";
import { snapshotWithCurrentSeatNames } from "../src/domain/seat-rename-snapshot.js";
import { chooseRestoreSnapshot, restoreExistingRigUnattended } from "../src/domain/existing-rig-restore.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { listSharedHistories } from "../src/domain/shared-history-selection.js";
import { buildRestorePlanPreview, collectPreviewSessionRows, type RestorePermissionSeat } from "../src/domain/restore-plan-preview.js";

// Real repositories, selection, launch and compensation; process/native resume observations are controlled.
// This proves the selected conversation and name at the provider boundary, not an authenticated provider run.
describe("restoring a recorded same-node rename from an older snapshot", () => {
  let db: Database.Database;
  let home: string;
  beforeEach(() => { db = cloneAllMigrationsTestDb(); home = mkdtempSync(join(tmpdir(), "rename-restore-")); });
  afterEach(() => { clearAllTranscriptRotationsForTest(); db.close(); rmSync(home, { recursive: true, force: true }); });

  async function setup(runtime: "claude-code" | "codex", recorded = true, interruptedFolder = false, nativeFiles = false,
    options: { companions?: boolean; unchanged?: boolean; retainedEarlierSession?: boolean } = {}) {
    const rigRepo = new RigRepository(db), sessionRegistry = new SessionRegistry(db), eventBus = new EventBus(db);
    const snapshotRepo = new SnapshotRepository(db), checkpointStore = new CheckpointStore(db);
    const rig = rigRepo.createRig("rename-test");
    const pod = new PodRepository(db).createPod(rig.id, "dev", "Development");
    const recipe = { version: "1" as const, name: rig.name, pods: [{ id: "dev", label: "Development", members: [
      { id: "worker", agentRef: "worker", profile: "default", runtime, cwd: "/synthetic/project" }], edges: [] }], edges: [] };
    const node = rigRepo.addNode(rig.id, "dev.worker", { runtime, podId: pod.id, cwd: "/synthetic/project",
      launchRecipe: { version: 1, rigRoot: "/synthetic/specs", rigSpec: recipe } });
    const session = sessionRegistry.registerSession(node.id, "dev-worker@rename-test");
    const resumeType = runtime === "codex" ? "codex_id" : "claude_id";
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateResumeToken(session.id, resumeType, "snapshot-conversation");
    const companions = options.companions ? ["peer", "stable"].map(member => {
      const ownRecipe = { ...recipe, pods: [{ ...recipe.pods[0]!, members: [{ ...recipe.pods[0]!.members[0]!, id: member }] }] };
      const current = rigRepo.addNode(rig.id, `dev.${member}`, { runtime, podId: pod.id, cwd: "/synthetic/project",
        launchRecipe: { version: 1, rigRoot: "/synthetic/specs", rigSpec: ownRecipe } });
      const occupant = sessionRegistry.registerSession(current.id, `dev-${member}@rename-test`);
      sessionRegistry.updateStatus(occupant.id, "running");
      sessionRegistry.updateResumeToken(occupant.id, resumeType, `${member}-conversation`);
      return { node: current, session: occupant };
    }) : [];
    const saved = rigRepo.getRig(rig.id)!;
    const retainedEarlierSession = options.retainedEarlierSession ? sessionRegistry.registerSession(node.id, "dev-worker@rename-test") : undefined;
    if (retainedEarlierSession) {
      sessionRegistry.updateResumeToken(retainedEarlierSession.id, "codex_id", "current-conversation");
      sessionRegistry.markIntentionallyStopped(retainedEarlierSession.id);
    }
    const snapshot = snapshotRepo.createSnapshot(rig.id, "manual", { rig: saved.rig, nodes: saved.nodes, edges: saved.edges,
      sessions: sessionRegistry.getSessionsForRig(rig.id), checkpoints: {}, nodeStartupContext: {
        [node.id]: { runtime, projectionEntries: [], resolvedStartupFiles: [], startupActions: [
          { type: "send_text", value: "old generated identity dev-worker@rename-test", phase: "after_ready", appliesOn: ["fresh_start", "restore"], idempotent: true, builtin: "session_identity" },
          { type: "send_text", value: "authored reference to dev-worker@rename-test", phase: "after_ready", appliesOn: ["fresh_start", "restore"], idempotent: true },
        ] },
      } });
    sessionRegistry.markIntentionallyStopped(session.id);
    for (const companion of companions) sessionRegistry.markIntentionallyStopped(companion.session.id);
    const tmux = new TmuxAdapter(async () => { throw new Error("No real tmux execution in this test"); });
    const guard = new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name));
    tmux.deliveryGuard = guard;
    vi.spyOn(tmux, "probeSession").mockResolvedValue({ state: "absent" });
    vi.spyOn(tmux, "hasSession").mockResolvedValue(false);
    vi.spyOn(tmux, "killSession").mockResolvedValue({ ok: true });
    vi.spyOn(tmux, "createSession").mockResolvedValue({ ok: true });
    vi.spyOn(tmux, "listSessions").mockResolvedValue([]);
    vi.spyOn(tmux, "getPanePid").mockResolvedValue(1234);
    vi.spyOn(tmux, "listPanes").mockResolvedValue([{ id: "%1", index: 0, cwd: "/synthetic/project", width: 80, height: 24, active: true }]);
    vi.spyOn(tmux, "getPaneCommand").mockResolvedValue(runtime === "codex" ? "codex" : "claude");
    vi.spyOn(tmux, "capturePaneContent").mockResolvedValue("");
    vi.spyOn(tmux, "startPipePane").mockResolvedValue(true);
    vi.spyOn(tmux, "sendKeys").mockResolvedValue({ ok: true });
    vi.spyOn(tmux, "sendText").mockResolvedValue({ ok: true });
    const queue = new QueueRepository(db, eventBus, { validateRig: () => true });
    const tree = (seat: string) => join(home, "topology", "rigs", rig.name, "seats", seat);
    if (interruptedFolder) {
      mkdirSync(tree("dev-worker"), { recursive: true });
      writeFileSync(join(tree("dev-worker"), "RECAP.md"), "earned position decisions\n");
    }
    const transcriptRoot = join(home, "transcripts"), oldName = "dev-worker@rename-test", newName = "build-worker@rename-test";
    const preparation = (name: string) => join(home, "compaction", "preparation", name);
    const beforeMove = (from: string) => { writeFileSync(join(preparation(from), "final.json"), `native final record for ${from}`); };
    const transcriptStore = nativeFiles ? new TranscriptStore({ enabled: true, transcriptsRoot: transcriptRoot }) : undefined;
    if (nativeFiles) {
      mkdirSync(join(transcriptRoot, rig.name), { recursive: true });
      writeFileSync(join(transcriptRoot, rig.name, `${oldName}.log`), "retained transcript\n");
      mkdirSync(preparation(oldName), { recursive: true });
      writeFileSync(join(preparation(oldName), "final.json"), "before native cleanup");
    }
    const rename = new SeatRenameLifecycle(db, new SeatAddressIdentity(db, queue, new WatchdogJobsRepository(db)),
      guard, tmux, { topologyRoot: () => join(home, "topology"),
        ...(nativeFiles ? { native: { home, transcriptsRoot: transcriptRoot, beforeMove, invalidate: () => {} } } : {}),
        ...(interruptedFolder ? { move: () => { throw new Error("interrupted after database commit"); } } : {}) });
    if (recorded) {
      const apply = rename.apply({ renameId: "recorded", plan: await rename.preview(node.id, "build.worker"), actor: "operator", reason: "role" });
      if (interruptedFolder) await expect(apply).rejects.toThrow(/interrupted after database commit/);
      else await apply;
    }
    else if (!options.unchanged) db.prepare("UPDATE nodes SET logical_id='build.worker' WHERE id=?").run(node.id);
    const claudeResume = new ClaudeResumeAdapter(tmux), codexResume = new CodexResumeAdapter(tmux);
    const resume = vi.fn<RuntimeAdapter["launchHarness"]>(async () => ({ ok: false, recovery: "attention_required",
      error: "Simulated native boundary: inspect the requested conversation" }));
    const adapter: RuntimeAdapter = { runtime, launchHarness: resume, listInstalled: async () => [],
      project: async () => ({ projected: [], skipped: [], failed: [] }),
      deliverStartup: async () => ({ delivered: 0, failed: [] }), checkReady: async () => ({ ready: true }) };
    const snapshotCapture = new SnapshotCapture({ db, rigRepo, sessionRegistry, eventBus, snapshotRepo, checkpointStore });
    const nodeLauncher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux, transcriptStore,
      ...(nativeFiles ? { onSeatRenameBeforeMove: beforeMove } : {}), listProcesses: async () => [] });
    rigRepo.recoverSeatRename = nodeId => nodeLauncher.finishPendingSeatRename(nodeId);
    const lifecycle = new RigLifecycleService({ db, rigRepo, sessionRegistry, eventBus, queueRepo: queue,
      discoveryRepo: new DiscoveryRepository(db), tmuxAdapter: tmux });
    const teardown = new RigTeardownOrchestrator({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux, snapshotCapture });
    const restore = new RestoreOrchestrator({ db, rigRepo, sessionRegistry, eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher, tmuxAdapter: tmux, claudeResume, codexResume, transcriptStore, listProcesses: async () => [] });
    return { rig, node, session, retainedEarlierSession, resumeType, snapshot, snapshotRepo, sessionRegistry, rigRepo, restore, resume, tmux, adapter, tree, snapshotCapture,
      nodeLauncher, preparation, oldName, newName, transcriptRoot, guard, lifecycle, teardown, queue, companions, rename };
  }

  const restoreCases = [
    { present: true, renamed: false, holder: "self" },
    ...[true, false].flatMap(present => [true, false].flatMap(renamed => present && !renamed ? []
      : ["free", "unrenamed", "renamed"].map(holder => ({ present, renamed, holder })))),
  ].flatMap(scenario => ["in", "out", "legacy"].map(roster => ({ ...scenario, roster })));

  it.each(restoreCases)("restore roster: saved present=$present renamed=$renamed old-name=$holder roster=$roster", async scenario => {
    const f = await setup("codex", scenario.renamed, false, false, { companions: true, unchanged: !scenario.renamed });
    const peer = f.companions[0]!, stable = f.companions[1]!;
    if (!scenario.present) f.rigRepo.deleteNode(f.node.id);
    if (scenario.holder === "unrenamed") {
      const pod = new PodRepository(db).getPodByNamespace(f.rig.id, "dev")!;
      f.rigRepo.addNode(f.rig.id, "dev.worker", { podId: pod.id, runtime: "codex", cwd: "/synthetic/project" });
    } else if (scenario.holder === "renamed") {
      await f.rename.apply({ renameId: "peer-takes-old-name", plan: await f.rename.preview(peer.node.id, "dev.worker"), actor: "operator", reason: "fixture role" });
    }
    const saved = structuredClone(f.snapshot.data);
    if (scenario.roster !== "legacy") saved.topologyRoster = { version: 1, source: "operator_explicit",
      intendedNodeIds: saved.nodes.filter(node => scenario.roster === "in" || node.id !== f.node.id).map(node => node.id) };
    db.prepare("UPDATE snapshots SET data=? WHERE id=?").run(JSON.stringify(saved), f.snapshot.id);
    const before = db.prepare("SELECT data FROM snapshots WHERE id=?").get(f.snapshot.id);
    let pane = 0;
    vi.mocked(f.tmux.listPanes).mockImplementation(async () => [{ id: `%${++pane}`, index: 0, cwd: "/synthetic/project", width: 80, height: 24, active: true }]);
    const result = await f.restore.restore(f.snapshot.id, { adapters: { codex: f.adapter } });
    const ordinaryMissing = !scenario.present && !scenario.renamed && scenario.holder === "free" && scenario.roster !== "out";
    if (ordinaryMissing) {
      // Without a same-name replacement this existing main-path refusal is outside rename normalization.
      expect(result).toMatchObject({ ok: false, code: "restore_error" });
      expect(f.resume.mock.calls.map(call => call[1].resumeToken)).toEqual(expect.arrayContaining(["peer-conversation", "stable-conversation"]));
      expect(db.prepare("SELECT data FROM snapshots WHERE id=?").get(f.snapshot.id)).toEqual(before);
      return;
    }
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) throw new Error(result.message);
    const calls = f.resume.mock.calls.map(call => ({ name: call[0].tmuxSession, token: call[1].resumeToken }));
    const omitted = !scenario.present && (scenario.renamed || scenario.holder === "renamed");
    const transfersSaved = scenario.roster !== "out" && !omitted && (scenario.present || scenario.holder === "unrenamed");
    expect(calls.filter(call => call.token === "snapshot-conversation")).toEqual(transfersSaved
      ? [{ name: scenario.present && scenario.renamed ? "build-worker@rename-test" : "dev-worker@rename-test", token: "snapshot-conversation" }] : []);
    expect(calls).toContainEqual({ name: scenario.holder === "renamed" ? "dev-worker@rename-test" : "dev-peer@rename-test", token: "peer-conversation" });
    expect(calls).toContainEqual({ name: "dev-stable@rename-test", token: "stable-conversation" });
    expect(result.result.nodes.some(node => node.nodeId === stable.node.id)).toBe(true);
    if (omitted || scenario.roster === "out") expect(result.result.excludedNodes).toContainEqual({ nodeId: f.node.id,
      logicalId: scenario.present && scenario.renamed ? "build.worker" : "dev.worker", reason: "historical_not_in_intended_roster" });
    expect(db.prepare("SELECT data FROM snapshots WHERE id=?").get(f.snapshot.id)).toEqual(before);
  });

  it("unattended restart can select an older snapshot with a deleted renamed seat and still attempts the surviving team", async () => {
    const f = await setup("codex", true, false, false, { companions: true });
    f.rigRepo.deleteNode(f.node.id);
    db.prepare("UPDATE sessions SET status='running',intentionally_stopped=0 WHERE node_id IN (?,?)").run(...f.companions.map(c => c.node.id));
    const deps = { rigRepo: f.rigRepo, snapshotRepo: f.snapshotRepo, snapshotCapture: f.snapshotCapture,
      restoreOrchestrator: f.restore, runtimeAdapters: { codex: f.adapter }, tmuxAdapter: f.tmux };
    const choice = chooseRestoreSnapshot(deps, f.rig.id);
    expect(choice).toMatchObject({ ok: true, snapshot: { id: f.snapshot.id } });
    await restoreExistingRigUnattended(deps, f.rig.id, () => true);
    expect(f.resume.mock.calls.map(call => call[1].resumeToken)).toEqual(expect.arrayContaining(["peer-conversation", "stable-conversation"]));
  });

  it("pod recovery checks every member before killing, deleting or rerouting the first member", async () => {
    const f = await setup("codex", true, true);
    mkdirSync(f.tree("build-worker"));
    writeFileSync(join(f.tree("build-worker"), "RECAP.md"), "conflict\n");
    const pod = new PodRepository(db).getPodByNamespace(f.rig.id, "build")!;
    const first = f.rigRepo.addNode(f.rig.id, "build.alpha", { podId: pod.id, runtime: "codex" });
    const firstSession = f.sessionRegistry.registerSession(first.id, "build-alpha@rename-test");
    f.sessionRegistry.updateStatus(firstSession.id, "running");
    const rescue = f.rigRepo.addNode(f.rig.id, "dev.rescue", { runtime: "codex" });
    const rescueSession = f.sessionRegistry.registerSession(rescue.id, "dev-rescue@rename-test");
    f.sessionRegistry.updateStatus(rescueSession.id, "running");
    vi.mocked(f.tmux.hasSession).mockResolvedValue(true);
    const work = await f.queue.create({ sourceSession: rescueSession.sessionName, destinationSession: firstSession.sessionName, body: "preserve the original owner", nudge: false });
    const result = await f.lifecycle.shrinkPod(f.rig.id, "build", { fallbackDestination: rescueSession.sessionName });
    expect(result).toMatchObject({ ok: false, code: "seat_path_move_pending", error: expect.stringContaining("--rename-id") });
    expect(f.tmux.killSession).not.toHaveBeenCalled();
    expect(f.rigRepo.getRig(f.rig.id)?.nodes.map(node => node.id)).toEqual(expect.arrayContaining([first.id, f.node.id]));
    expect(f.queue.getById(work.qitemId)?.destinationSession).toBe(firstSession.sessionName);
  });

  it.each([true, false])("whole-rig restore never gives a deleted renamed seat's conversation to its replacement (renamed=%s)", async renamed => {
    const f = await setup("codex");
    if (!renamed) db.prepare("DELETE FROM seat_renames WHERE node_id=?").run(f.node.id);
    f.rigRepo.deleteNode(f.node.id);
    const pod = new PodRepository(db).getPodByNamespace(f.rig.id, "dev")!;
    f.rigRepo.addNode(f.rig.id, "dev.worker", { podId: pod.id, runtime: "codex", cwd: "/synthetic/project" });
    const result = await f.restore.restore(f.snapshot.id, { adapters: { codex: f.adapter } });
    if (renamed) {
      expect.soft(f.resume.mock.calls.map(call => ({ name: call[0].tmuxSession, token: call[1].resumeToken }))).toEqual([]);
      expect(result).toMatchObject({ result: { excludedNodes: expect.arrayContaining([{ nodeId: f.node.id,
        logicalId: "dev.worker", reason: "historical_not_in_intended_roster" }]) } });
      expect(f.resume).not.toHaveBeenCalled();
      expect(f.tmux.createSession).not.toHaveBeenCalled();
    } else {
      expect(f.resume).toHaveBeenCalledTimes(1);
      expect(f.resume.mock.calls[0]?.[1].resumeToken).toBe("snapshot-conversation");
    }
  });

  it.each(["node", "pod", "down", "delete", "release"] as const)("%s preserves recovery and the stop-or-remove contract when files conflict", async operation => {
    const f = await setup("codex", true, true);
    mkdirSync(f.tree("build-worker"));
    writeFileSync(join(f.tree("build-worker"), "RECAP.md"), "conflicting tree\n");
    if (operation === "release") db.prepare("UPDATE sessions SET origin='claimed' WHERE node_id=?").run(f.node.id);
    const result = operation === "node" ? await f.lifecycle.removeNode(f.rig.id, "build.worker")
      : operation === "pod" ? await f.lifecycle.shrinkPod(f.rig.id, "build")
      : operation === "release" ? await f.lifecycle.releaseRig(f.rig.id, { delete: true })
      : await f.teardown.teardown(f.rig.id, { delete: operation === "delete", snapshot: false, force: true });
    if (operation === "down") expect(result).toMatchObject({ errors: [], deleted: false });
    else expect(JSON.stringify(result)).toContain("Seat path move is unfinished");
    expect(f.rigRepo.getRig(f.rig.id)?.nodes.map(node => node.id)).toContain(f.node.id);
    expect(db.prepare("SELECT path_moves_pending AS pending FROM seat_renames").get()).toEqual({ pending: 1 });
    expect(readFileSync(join(f.tree("dev-worker"), "RECAP.md"), "utf8")).toBe("earned position decisions\n");
  });

  it.each(["node", "pod", "down", "delete", "release"] as const)("%s keeps pending moves for a stop and finishes them before removal", async operation => {
    const f = await setup("codex", true, true);
    if (operation === "release") db.prepare("UPDATE sessions SET origin='claimed' WHERE node_id=?").run(f.node.id);
    const result = operation === "node" ? await f.lifecycle.removeNode(f.rig.id, "build.worker")
      : operation === "pod" ? await f.lifecycle.shrinkPod(f.rig.id, "build")
      : operation === "release" ? await f.lifecycle.releaseRig(f.rig.id, { delete: true })
      : await f.teardown.teardown(f.rig.id, { delete: operation === "delete", snapshot: false, force: true });
    expect(JSON.stringify(result)).not.toContain("Seat path move is unfinished");
    if (operation === "down") {
      expect(result).toMatchObject({ errors: [], deleted: false });
      expect(db.prepare("SELECT path_moves_pending AS pending FROM seat_renames").get()).toEqual({ pending: 1 });
      expect(readFileSync(join(f.tree("dev-worker"), "RECAP.md"), "utf8")).toBe("earned position decisions\n");
      expect(existsSync(f.tree("build-worker"))).toBe(false);
      expect(f.rigRepo.getRig(f.rig.id)?.nodes.map(node => node.id)).toContain(f.node.id);
      return;
    }
    expect(db.prepare("SELECT path_moves_pending AS pending FROM seat_renames").get()).toEqual({ pending: 0 });
    expect(existsSync(f.tree("dev-worker"))).toBe(false);
    expect(readFileSync(join(f.tree("build-worker"), "RECAP.md"), "utf8")).toBe("earned position decisions\n");
    expect(f.rigRepo.getRig(f.rig.id)?.nodes.map(node => node.id) ?? []).not.toContain(f.node.id);
    if (operation === "delete" || operation === "release") {
      const replacementRig = f.rigRepo.createRig(f.rig.name);
      expect(() => f.rigRepo.addNode(replacementRig.id, "dev.worker", { runtime: "codex" })).not.toThrow();
    }
  });

  it("repository deletion refuses pending recovery without its native lifecycle owner", async () => {
    const f = await setup("codex", true, true);
    // Even a direct repository caller cannot orphan the reservation or move files outside the lease.
    expect(() => f.rigRepo.deleteNode(f.node.id)).toThrow(/lifecycle lease/);
    f.rigRepo.recoverSeatRename = undefined;
    expect(() => f.rigRepo.deleteRig(f.rig.id)).toThrow(/Native rename recovery is unavailable/);
    expect(f.rigRepo.getRig(f.rig.id)?.nodes.map(node => node.id)).toContain(f.node.id);
  });

  it.each([false, true])("protected release-delete keeps custody unless rename moves are pending (pending=%s)", async pending => {
    const f = await setup("codex", true, pending);
    db.prepare("UPDATE sessions SET origin='claimed' WHERE node_id=?").run(f.node.id);
    await f.guard.set(f.node.id, true, "operator", "protected fixture");
    const recover = vi.spyOn(f.nodeLauncher, "finishPendingSeatRename");
    const release = f.lifecycle.releaseRig(f.rig.id, { delete: true });
    if (pending) {
      await expect(release).rejects.toMatchObject({ code: "typing_guard_enabled" });
      expect(f.rigRepo.getRig(f.rig.id)?.nodes.map(node => node.id)).toContain(f.node.id);
      expect(readFileSync(join(f.tree("dev-worker"), "RECAP.md"), "utf8")).toBe("earned position decisions\n");
    } else {
      await expect(release).resolves.toMatchObject({ ok: true, deleted: true });
      expect(f.rigRepo.getRig(f.rig.id)).toBeNull();
    }
    expect(recover).not.toHaveBeenCalled();
    expect(db.prepare("SELECT path_moves_pending AS pending FROM seat_renames").get()).toEqual({ pending: pending ? 1 : 0 });
  });

  it("release-delete recovers one seat while an unrelated protected seat keeps custody", async () => {
    const f = await setup("codex", true, true, false, { companions: true });
    db.prepare("UPDATE sessions SET origin='claimed' WHERE node_id IN (?,?,?)").run(f.node.id, ...f.companions.map(c => c.node.id));
    await f.guard.set(f.companions[0]!.node.id, true, "operator", "protect unrelated seat");
    await expect(f.lifecycle.releaseRig(f.rig.id, { delete: true })).resolves.toMatchObject({ ok: true, deleted: true });
    expect(f.rigRepo.getRig(f.rig.id)).toBeNull();
    expect(db.prepare("SELECT path_moves_pending AS pending FROM seat_renames").get()).toEqual({ pending: 0 });
    expect(existsSync(f.tree("dev-worker"))).toBe(false);
    expect(readFileSync(join(f.tree("build-worker"), "RECAP.md"), "utf8")).toBe("earned position decisions\n");
  });

  for (const runtime of ["claude-code", "codex"] as const) {
    it(`${runtime}: documented rig launch command selects the same conversation after rename`, async () => {
      const f = await setup(runtime);
      const app = new Hono();
      app.use("*", async (c, next) => {
        c.set("rigRepo" as never, f.rigRepo);
        c.set("sessionRegistry" as never, f.sessionRegistry);
        c.set("nodeLauncher" as never, f.nodeLauncher);
        c.set("restoreOrchestrator" as never, f.restore);
        c.set("runtimeAdapters" as never, { [runtime]: f.adapter });
        await next();
      });
      app.route("/api/rigs/:rigId/nodes", nodesRoutes);
      const post = vi.fn(async (path: string, body: unknown) => {
        const response = await app.request(path, { method: "POST",
          headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        return { status: response.status, data: await response.json() };
      });
      const output = vi.spyOn(console, "log").mockImplementation(() => {});
      const oldExitCode = process.exitCode;
      const oldHost = process.env.OPENRIG_HOST_SELECTED;
      process.env.OPENRIG_HOST_SELECTED = "local";
      process.exitCode = undefined;
      try {
        await launchCommand({
          lifecycleDeps: {
            spawn: vi.fn(), fetch: vi.fn(async () => ({ ok: true })), kill: vi.fn(() => true),
            readFile: vi.fn(() => JSON.stringify({ pid: 1, port: 3000, db: "test.sqlite" })),
            writeFile: vi.fn(), removeFile: vi.fn(), exists: vi.fn(() => true), mkdirp: vi.fn(),
            openForAppend: vi.fn(() => 1), isProcessAlive: vi.fn(() => true),
          },
          clientFactory: () => ({ post, get: async () => ({ status: 200, data: [f.rig] }) }),
        } as never).parseAsync(["node", "rig", "rename-test", "build.worker", "--json"]);
        expect(post).toHaveBeenCalledWith(`/api/rigs/${f.rig.id}/nodes/build.worker/launch`, {}, { timeoutMs: 120_000 });
        expect(f.resume).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ tmuxSession: "build-worker@rename-test", nodeId: f.node.id }),
          expect.objectContaining({ name: "build-worker@rename-test", resumeType: f.resumeType, resumeToken: "snapshot-conversation" }),
        );
        // The fixture deliberately stops at the native boundary; the CLI must report that refusal, not a live agent.
        expect(process.exitCode).toBe(1);
        expect(JSON.parse(output.mock.calls.at(-1)![0])).toMatchObject({ ok: false, code: "attention_required" });
      } finally {
        output.mockRestore();
        process.exitCode = oldExitCode;
        if (oldHost === undefined) delete process.env.OPENRIG_HOST_SELECTED;
        else process.env.OPENRIG_HOST_SELECTED = oldHost;
      }
    });

    it.each(["automatic", "explicit"] as const)(`${runtime}: %s old snapshot resumes the selected conversation under the new name`, async mode => {
      const f = await setup(runtime);
      const newer = f.sessionRegistry.registerSession(f.node.id, "build-worker@rename-test");
      f.sessionRegistry.updateResumeToken(newer.id, f.resumeType, "current-conversation");
      f.sessionRegistry.markIntentionallyStopped(newer.id);
      const outcome = await f.restore.launchSingleNode(f.rig.id, "build.worker", { expectedNodeId: f.node.id,
        adapters: { [runtime]: f.adapter },
        ...(mode === "explicit" ? { snapshotId: f.snapshot.id } : {}) });
      expect(outcome).toMatchObject({ ok: true, launched: [{ nodeId: f.node.id, logicalId: "build.worker", status: "attention_required" }] });
      expect(f.resume, JSON.stringify(outcome)).toHaveBeenCalledTimes(1);
      expect(f.resume.mock.calls[0]).toMatchObject([{ tmuxSession: "build-worker@rename-test", nodeId: f.node.id },
        { name: "build-worker@rename-test", resumeType: f.resumeType,
          resumeToken: mode === "automatic" ? "current-conversation" : "snapshot-conversation" }]);
      expect(f.tmux.createSession).toHaveBeenCalledTimes(1);
      expect(vi.mocked(f.tmux.createSession).mock.calls[0]).toMatchObject(["build-worker@rename-test", "/synthetic/project",
        { OPENRIG_AGENT_LOGICAL_ID: "build.worker", OPENRIG_NODE_ID: f.node.id, OPENRIG_SESSION_NAME: "build-worker@rename-test" },
        { processLimitsMode: "recovery" }]);
      expect(f.snapshotRepo.getSnapshot(f.snapshot.id)!.data).toEqual(f.snapshot.data);
    });
  }

  it("does not treat an unrecorded logical-name edit as a rename", async () => {
    const f = await setup("codex", false);
    expect(await f.restore.launchSingleNode(f.rig.id, "build.worker", { snapshotId: f.snapshot.id }))
      .toMatchObject({ ok: false, code: "no_matching_nodes" });
    expect(f.tmux.createSession).not.toHaveBeenCalled();
    expect(f.resume).not.toHaveBeenCalled();
    expect(f.snapshotRepo.selectComebackSnapshot(f.rig.id, f.node.id, "build.worker").chosen).toBeNull();
    expect(listSharedHistories({ rigRepo: f.rigRepo, snapshotRepo: f.snapshotRepo, restoreOrchestrator: f.restore }, f.rig.id, f.node.id,
      { snapshotId: f.snapshot.id, historySessionId: f.session.id, retained: true })).toMatchObject({ ok: false, code: "source_unavailable" });
  });

  it("keeps the renamed node's old running capture available to a pool comeback", async () => {
    const f = await setup("codex");
    const selected = f.snapshotRepo.selectComebackSnapshot(f.rig.id, f.node.id, "build.worker");
    expect(selected.chosen).toMatchObject({ id: f.snapshot.id, data: { nodes: [{ id: f.node.id, logicalId: "build.worker" }] } });
    expect(selected.chosen?.data.sessions[0]).toMatchObject({ id: f.session.id, nodeId: f.node.id, resumeToken: "snapshot-conversation" });
    expect(f.snapshotRepo.getSnapshot(f.snapshot.id)!.data).toEqual(f.snapshot.data);
  });

  it("pruning keeps the old-name comeback source when the new-name capture has no running occupant", async () => {
    const f = await setup("codex");
    f.snapshotCapture.captureSnapshot(f.rig.id, "manual");
    expect(f.snapshotRepo.pruneSnapshotsByKindKeepingUsable(f.rig.id, "manual", 1)).toBe(0);
    expect(f.snapshotRepo.selectComebackSnapshot(f.rig.id, f.node.id, "build.worker").chosen?.id).toBe(f.snapshot.id);
  });

  it("pruning can drop the old-name capture after the renamed node has a newer running source", async () => {
    const f = await setup("codex");
    f.sessionRegistry.updateStatus(f.session.id, "running");
    const newer = f.snapshotCapture.captureSnapshot(f.rig.id, "manual");
    expect(f.snapshotRepo.pruneSnapshotsByKindKeepingUsable(f.rig.id, "manual", 1)).toBe(1);
    expect(f.snapshotRepo.getSnapshot(f.snapshot.id)).toBeNull();
    expect(f.snapshotRepo.selectComebackSnapshot(f.rig.id, f.node.id, "build.worker").chosen?.id).toBe(newer.id);
  });

  it.each([false, true])("lists the same renamed seat's saved history (retained selection: %s)", async retained => {
    const f = await setup("codex");
    const listed = listSharedHistories({ rigRepo: f.rigRepo, snapshotRepo: f.snapshotRepo, restoreOrchestrator: f.restore }, f.rig.id, f.node.id,
      retained ? { snapshotId: f.snapshot.id, historySessionId: f.session.id, retained: true } : undefined);
    expect(listed).toMatchObject({ ok: true, nodeId: f.node.id, logicalId: "build.worker", snapshotId: f.snapshot.id,
      histories: [{ historySessionId: f.session.id, resumeType: "codex_id" }] });
    expect(f.snapshotRepo.getSnapshot(f.snapshot.id)!.data).toEqual(f.snapshot.data);
  });

  it("previews and restores the renamed seat in a whole-rig old snapshot without changing that snapshot", async () => {
    const f = await setup("codex");
    expect(f.restore.planNodeSubset(f.rig.id, ["build.worker"], { snapshotId: f.snapshot.id }))
      .toMatchObject({ ok: true, planOnly: true, targetNodes: [{ nodeId: f.node.id, logicalId: "build.worker" }] });
    expect(f.resume).not.toHaveBeenCalled();
    const outcome = await f.restore.restore(f.snapshot.id, { adapters: { codex: f.adapter } });
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true, result: { nodes: [{ nodeId: f.node.id, logicalId: "build.worker", status: "attention_required" }] } });
    expect(f.resume).toHaveBeenCalledTimes(1);
    expect(f.resume.mock.calls[0]).toMatchObject([{ tmuxSession: "build-worker@rename-test" }, { resumeToken: "snapshot-conversation" }]);
    expect(f.snapshotRepo.getSnapshot(f.snapshot.id)!.data).toEqual(f.snapshot.data);
  });

  it("rebuilds a fresh start's generated identity from the current seat and preserves authored snapshot actions", async () => {
    const f = await setup("codex");
    await f.restore.restore(f.snapshot.id, { adapters: { codex: f.adapter }, freshLogicalIds: ["build.worker"] });
    expect(f.resume).toHaveBeenCalledTimes(1);
    expect(f.resume.mock.calls[0]?.[1].resumeToken).toBeUndefined();
    const context = db.prepare("SELECT startup_actions_json FROM node_startup_context WHERE node_id=?").get(f.node.id) as { startup_actions_json: string };
    const actions = JSON.parse(context.startup_actions_json);
    expect(actions[0].value).toContain("- logical_id: build.worker");
    expect(actions[0].value).toContain("- session: build-worker@rename-test");
    expect(actions[0].value).not.toContain("dev-worker@rename-test");
    expect(actions[1].value).toBe("authored reference to dev-worker@rename-test");
    expect(f.snapshotRepo.getSnapshot(f.snapshot.id)!.data).toEqual(f.snapshot.data);
  });

  it("does not give the old snapshot to a new holder of its freed name", async () => {
    const f = await setup("codex");
    const pod = new PodRepository(db).getPodByNamespace(f.rig.id, "dev")!;
    const later = f.rigRepo.addNode(f.rig.id, "dev.worker", { podId: pod.id, runtime: "codex" });
    expect(await f.restore.launchSingleNode(f.rig.id, "dev.worker", { expectedNodeId: later.id, snapshotId: f.snapshot.id }))
      .toMatchObject({ ok: false, code: "no_matching_nodes" });
    expect(f.resume).not.toHaveBeenCalled();
    const view = snapshotWithCurrentSeatNames(db, f.snapshot.data);
    expect(view.nodes).toMatchObject([{ id: f.node.id, logicalId: "build.worker" }]);
    expect(view.sessions[0]).toMatchObject({ nodeId: f.node.id, resumeToken: "snapshot-conversation" });
  });

  it.each(["latest", "automatic", "explicit"] as const)("%s restore forecast keeps history and permission facts with the renamed seat", async source => {
    const f = await setup("codex");
    const pod = new PodRepository(db).getPodByNamespace(f.rig.id, "dev")!;
    const later = f.rigRepo.addNode(f.rig.id, "dev.worker", { podId: pod.id, runtime: "codex" });
    const rig = f.rigRepo.getRig(f.rig.id)!;
    const selection = source === "latest" ? null : f.snapshotRepo.selectRestoreUsable(f.rig.id, source === "explicit" ? f.snapshot.id : undefined);
    const snapshot = source === "latest" ? f.snapshotRepo.findLatestRestoreUsable(f.rig.id) : selection?.ok ? selection.snapshot : null;
    expect(snapshot?.id).toBe(f.snapshot.id);
    const facts: RestorePermissionSeat[] = [];
    const forecast = buildRestorePlanPreview(rig, snapshot, collectPreviewSessionRows(db, rig, snapshot), undefined, Date.now(), {}, undefined,
      seat => { facts.push(seat); return { basis: "unknown", runtime: null, summary: "synthetic permission preview" }; });
    expect.soft(forecast.nodes.find(node => node.logicalId === "dev.worker")).toMatchObject({
      occupantSessionId: null, hasHistory: false, intendedAction: "fresh-primed" });
    expect.soft(forecast.nodes.find(node => node.logicalId === "build.worker")).toMatchObject({
      occupantSessionId: f.session.id, hasHistory: true });
    const laterFacts = facts.find(seat => seat.nodeId === later.id)!;
    expect.soft(laterFacts).not.toHaveProperty("podAware");
    expect.soft(laterFacts).not.toHaveProperty("startupContext");
    expect.soft(facts.find(seat => seat.nodeId === f.node.id)).toMatchObject({
      logicalId: "build.worker", podAware: true, startupContext: true });
    expect(forecast.mutated).toBe(false);
    expect(f.snapshotRepo.getSnapshot(f.snapshot.id)!.data).toEqual(f.snapshot.data);
    expect(f.tmux.createSession).not.toHaveBeenCalled();
    expect(f.resume).not.toHaveBeenCalled();
  });

  it("finishes the recorded folder move before the next old-snapshot start reaches its native boundary", async () => {
    const f = await setup("codex", true, true);
    expect(existsSync(f.tree("dev-worker"))).toBe(true);
    f.resume.mockImplementation(async () => {
      expect(existsSync(f.tree("dev-worker"))).toBe(false);
      expect(readFileSync(join(f.tree("build-worker"), "RECAP.md"), "utf8")).toBe("earned position decisions\n");
      return { ok: false, recovery: "attention_required", error: "synthetic runtime boundary" };
    });
    const outcome = await f.restore.launchSingleNode(f.rig.id, "build.worker", { snapshotId: f.snapshot.id, adapters: { codex: f.adapter } });
    expect(outcome).toMatchObject({ ok: true, launched: [{ status: "attention_required", error: expect.stringContaining("synthetic runtime boundary") }] });
    expect(f.resume).toHaveBeenCalledTimes(1);
    expect(db.prepare("SELECT path_moves_pending AS pending FROM seat_renames").get()).toEqual({ pending: 0 });
  });

  it("refuses start without creating a shell when the pending folder move cannot finish", async () => {
    const f = await setup("codex", true, true);
    mkdirSync(f.tree("build-worker"));
    writeFileSync(join(f.tree("build-worker"), "RECAP.md"), "conflicting tree\n");
    const outcome = await f.restore.launchSingleNode(f.rig.id, "build.worker", { snapshotId: f.snapshot.id, adapters: { codex: f.adapter } });
    expect(JSON.stringify(outcome)).toContain("Seat path move is unfinished");
    expect(f.resume).not.toHaveBeenCalled();
    expect(f.tmux.createSession).not.toHaveBeenCalled();
    expect(db.prepare("SELECT path_moves_pending AS pending FROM seat_renames").get()).toEqual({ pending: 1 });
    expect(readFileSync(join(f.tree("build-worker"), "RECAP.md"), "utf8")).toBe("conflicting tree\n");
    expect(readFileSync(join(f.tree("dev-worker"), "RECAP.md"), "utf8")).toBe("earned position decisions\n");
  });

  it("finishes the old transcript move before restore writes its new-name boundary", async () => {
    const f = await setup("codex", true, true, true);
    const beforeLaunch: string[] = [];
    vi.mocked(f.tmux.createSession).mockImplementation(async () => {
      beforeLaunch.push(readFileSync(join(f.transcriptRoot, f.rig.name, `${f.newName}.log`), "utf8"));
      return { ok: true };
    });
    const outcome = await f.restore.launchSingleNode(f.rig.id, "build.worker", { snapshotId: f.snapshot.id, adapters: { codex: f.adapter } });
    expect(outcome).toMatchObject({ ok: true, launched: [{ status: "attention_required",
      error: expect.stringContaining("Simulated native boundary") }] });
    expect(beforeLaunch).toEqual([expect.stringMatching(/^retained transcript\n--- SESSION BOUNDARY: restore attempt/)]);
    // Ordinary capture-pane rotation then replaces scrollback, retaining the boundary as it does on an unrenamed start.
    expect(readFileSync(join(f.transcriptRoot, f.rig.name, `${f.newName}.log`), "utf8")).toContain("--- SESSION BOUNDARY: restore attempt");
    expect(existsSync(join(f.transcriptRoot, f.rig.name, `${f.oldName}.log`))).toBe(false);
    expect(db.prepare("SELECT path_moves_pending AS pending FROM seat_renames").get()).toEqual({ pending: 0 });
  });

  it.each([false, true])("failed recovery leaves earlier detached sessions and kernel-clear events untouched, kernel=%s", async kernel => {
    const f = await setup("codex", true, true, false, { retainedEarlierSession: true });
    f.sessionRegistry.updateStatus(f.session.id, "detached");
    const latest = f.retainedEarlierSession!;
    mkdirSync(f.tree("build-worker"));
    const sessionsBefore = db.prepare("SELECT * FROM sessions ORDER BY id").all();
    const eventsBefore = db.prepare("SELECT * FROM events ORDER BY seq").all();
    const node = f.rigRepo.getRig(f.rig.id)!.nodes.find(n => n.id === f.node.id)!;
    const outcome = await f.guard.lifecycle([f.node.id], () => f.restore.restoreNodeCore({ node }, f.rig.id, f.snapshot.id, f.snapshot.data,
      { adapters: { codex: f.adapter }, ...(kernel ? { kernelSeat: { attemptId: 123, seat: { nodeId: f.node.id,
        sessionId: latest.id, sessionName: f.newName, pane: "%1", generation: "synthetic", cleared: false } } } : {}) }));
    expect(outcome).toMatchObject({ status: "failed", notStarted: true, error: expect.stringContaining("Seat path move is unfinished") });
    expect(db.prepare("SELECT * FROM sessions ORDER BY id").all()).toEqual(sessionsBefore);
    expect(db.prepare("SELECT * FROM events ORDER BY seq").all()).toEqual(eventsBefore);
    expect(f.tmux.createSession).not.toHaveBeenCalled();
  });

  it("a reserved address refuses restore and restores the binding cleared for its launch", async () => {
    const f = await setup("codex", false, false, true, { unchanged: true });
    const other = f.rigRepo.addNode(f.rig.id, "ops.pending", { runtime: "codex" });
    f.sessionRegistry.updateBinding(f.node.id, { tmuxSession: f.oldName, tmuxPane: "%saved" });
    const before = f.sessionRegistry.getBindingForNode(f.node.id)!;
    db.prepare(`INSERT INTO seat_renames(rename_id,node_id,from_logical_id,to_logical_id,from_session,to_session,request_json,result_json,path_moves_pending)
      VALUES ('another-seat-pending',?,'ops.old','ops.pending',?,'ops-pending@rename-test','{}','{}',1)`).run(other.id, f.oldName);
    const node = f.rigRepo.getRig(f.rig.id)!.nodes.find(n => n.id === f.node.id)!;
    const result = await f.guard.lifecycle([f.node.id], () => f.restore.restoreNodeCore({ node }, f.rig.id, f.snapshot.id, f.snapshot.data,
      { adapters: { codex: f.adapter } }));
    expect(result).toMatchObject({ status: "failed", error: expect.stringContaining("unfinished rename") });
    const { id: _id, updatedAt: _updatedAt, ...address } = before;
    expect(f.sessionRegistry.getBindingForNode(f.node.id)).toMatchObject(address);
    expect(f.tmux.createSession).not.toHaveBeenCalled();
  });

  it("native start flushes the retiring writer into the old preparation folder before moving it", async () => {
    const f = await setup("codex", true, true, true);
    writeFileSync(join(f.preparation(f.oldName), "final.json"), "retiring writer still owes its final record");
    const outcome = await f.nodeLauncher.launchNode(f.rig.id, "build.worker");
    expect(outcome).toMatchObject({ ok: true });
    expect(readFileSync(join(f.preparation(f.newName), "final.json"), "utf8")).toBe(`native final record for ${f.oldName}`);
    expect(existsSync(f.preparation(f.oldName))).toBe(false);
  });
});
