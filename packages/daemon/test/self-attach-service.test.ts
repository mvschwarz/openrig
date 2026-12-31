import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { SelfAttachService } from "../src/domain/self-attach-service.js";
import { TranscriptStore } from "../src/domain/transcript-store.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";


describe("SelfAttachService", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let podRepo: PodRepository;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let selfAttachService: SelfAttachService;
  let tmuxAdapter: TmuxAdapter;
  let startPipePaneSpy: ReturnType<typeof vi.fn>;
  let ensureContextCollectorSpy: ReturnType<typeof vi.fn>;
  let transcriptStore: TranscriptStore;

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    rigRepo = new RigRepository(db);
    podRepo = new PodRepository(db);
    sessionRegistry = new SessionRegistry(db);
    eventBus = new EventBus(db);
    startPipePaneSpy = vi.fn(async () => ({ ok: true as const }));
    ensureContextCollectorSpy = vi.fn();
    tmuxAdapter = {
      startPipePane: startPipePaneSpy,
    } as unknown as TmuxAdapter;
    transcriptStore = new TranscriptStore({ transcriptsRoot: "/tmp/openrig-self-attach-transcripts", enabled: true });
    selfAttachService = new SelfAttachService({
      db,
      rigRepo,
      podRepo,
      sessionRegistry,
      eventBus,
      tmuxAdapter,
      transcriptStore,
      claudeContextProvisioner: {
        ensureContextCollector: ensureContextCollectorSpy,
      },
    });
  });

  afterEach(() => {
    db.close();
  });

  it.each(["tmux", "external_cli"] as const)("refuses a pending rename before %s binding or capture", async attachmentType => {
    const rig = rigRepo.createRig("pending-attach"), node = rigRepo.addNode(rig.id, "dev.new", { runtime: "codex" });
    db.prepare(`INSERT INTO seat_renames(rename_id,node_id,from_logical_id,to_logical_id,from_session,to_session,request_json,result_json,path_moves_pending)
      VALUES ('rename-attach',?,'dev.old','dev.new','dev-old@pending-attach','dev-new@pending-attach',?,'{"moves":[]}',1)`)
      .run(node.id, JSON.stringify({ reason: "new role", actor: "owner@pending-attach" }));
    const result = await selfAttachService.attachToNode({ rigId: rig.id, logicalId: node.logicalId,
      context: attachmentType === "tmux" ? { attachmentType, tmuxSession: "dev-new@pending-attach", tmuxPane: "%9" } : { attachmentType, sessionName: "dev-new@pending-attach" } });
    expect(result).toMatchObject({ ok: false, code: "rename_committed_moves_pending", error: expect.stringMatching(/rename-attach.*rig seat rename/s) });
    expect(sessionRegistry.getBindingForNode(node.id)).toBeNull();
    expect(sessionRegistry.getSessionsForRig(rig.id)).toHaveLength(0);
    expect(startPipePaneSpy).not.toHaveBeenCalled();
  });

  it.each([undefined, "/another/server"])("rejects a foreign or unreported socket before creating any binding: %s", async socketPath => {
    const service = new SelfAttachService({ db, rigRepo, podRepo, sessionRegistry, eventBus,
      tmuxServer: { socketPath: "/selected/server", mode: "isolated" } });
    const rig = rigRepo.createRig("socket-fixture");
    const pod = podRepo.createPod(rig.id, "dev", "Dev");
    const node = rigRepo.addNode(rig.id, "dev.existing", { runtime: "stub", podId: pod.id });
    const context = { attachmentType: "tmux" as const, tmuxSession: "same-name", tmuxPane: "%0", tmuxSocketPath: socketPath };
    expect(await service.attachToNode({ rigId: rig.id, logicalId: node.logicalId, context }))
      .toMatchObject({ ok: false, code: "tmux_server_mismatch" });
    expect(await service.attachToPod({ rigId: rig.id, podNamespace: "dev", memberName: "new", runtime: "stub", context }))
      .toMatchObject({ ok: false, code: "tmux_server_mismatch" });
    expect(sessionRegistry.getBindingForNode(node.id)).toBeNull();
    expect(rigRepo.getRig(rig.id)!.nodes).toHaveLength(1);
    expect(sessionRegistry.getSessionsForRig(rig.id)).toHaveLength(0);
  });

  // A person's own session joined with rig attach --self never gets the seat's OPENRIG_NODE_ID marker, so rig down releases
  // that seat and never ends the session.
  it("never marks a self-attached tmux session as the seat's", async () => {
    const setSessionEnv = vi.fn(async () => undefined), setSessionOption = vi.fn(async () => ({ ok: true as const }));
    const service = new SelfAttachService({ db, rigRepo, podRepo, sessionRegistry, eventBus,
      tmuxAdapter: { startPipePane: startPipePaneSpy, setSessionEnv, setSessionOption } as unknown as TmuxAdapter });
    const rig = rigRepo.createRig("self-marker");
    rigRepo.addNode(rig.id, "dev.self", { runtime: "stub" });
    expect(await service.attachToNode({ rigId: rig.id, logicalId: "dev.self", context: { attachmentType: "tmux", tmuxSession: "person-shell" } }))
      .toMatchObject({ ok: true, attachmentType: "tmux" });
    expect(setSessionEnv).not.toHaveBeenCalled();
  });

  it("accepts the selected socket and keeps external CLI attachment available", async () => {
    const service = new SelfAttachService({ db, rigRepo, podRepo, sessionRegistry, eventBus,
      tmuxServer: { socketPath: "/selected/server", mode: "isolated" } });
    const rig = rigRepo.createRig("socket-fixture");
    rigRepo.addNode(rig.id, "dev.tmux", { runtime: "stub" });
    rigRepo.addNode(rig.id, "dev.external", { runtime: "stub" });
    expect(await service.attachToNode({ rigId: rig.id, logicalId: "dev.tmux", context: {
      attachmentType: "tmux", tmuxSession: "selected-seat", tmuxSocketPath: "/selected/server",
    } })).toMatchObject({ ok: true, attachmentType: "tmux" });
    expect(await service.attachToNode({ rigId: rig.id, logicalId: "dev.external" }))
      .toMatchObject({ ok: true, attachmentType: "external_cli" });
  });

  it.each([undefined, "/another/server"])("keeps inherited self-attach compatible with a missing or different socket: %s", async socketPath => {
    const service = new SelfAttachService({ db, rigRepo, podRepo, sessionRegistry, eventBus,
      tmuxServer: { socketPath: "/selected/server", mode: "inherit" } });
    const rig = rigRepo.createRig("socket-fixture");
    const pod = podRepo.createPod(rig.id, "dev", "Dev");
    const node = rigRepo.addNode(rig.id, "dev.existing", { runtime: "stub", podId: pod.id });
    const context = { attachmentType: "tmux" as const, tmuxSession: "raw-existing", tmuxSocketPath: socketPath };
    expect(await service.attachToNode({ rigId: rig.id, logicalId: node.logicalId, context }))
      .toMatchObject({ ok: true, attachmentType: "tmux" });
    expect(await service.attachToPod({ rigId: rig.id, podNamespace: "dev", memberName: "new", runtime: "stub",
      context: { ...context, tmuxSession: "raw-new" } })).toMatchObject({ ok: true, attachmentType: "tmux" });
    expect(sessionRegistry.getBindingForNode(node.id)?.tmuxSession).toBe("raw-existing");
    expect(rigRepo.getRig(rig.id)!.nodes).toHaveLength(2);
    expect(sessionRegistry.getSessionsForRig(rig.id)).toHaveLength(2);
  });

  it("retains the registry's address-conflict protection when inherited socket checks are skipped", async () => {
    const service = new SelfAttachService({ db, rigRepo, podRepo, sessionRegistry, eventBus,
      tmuxServer: { socketPath: "/selected/server", mode: "inherit" } });
    const rig = rigRepo.createRig("socket-fixture");
    const pod = podRepo.createPod(rig.id, "dev", "Dev");
    rigRepo.addNode(rig.id, "dev.first", { runtime: "stub", podId: pod.id });
    const second = rigRepo.addNode(rig.id, "dev.second", { runtime: "stub", podId: pod.id });
    const context = { attachmentType: "tmux" as const, tmuxSession: "shared-session", tmuxSocketPath: "/another/server" };
    expect(await service.attachToNode({ rigId: rig.id, logicalId: "dev.first", context })).toMatchObject({ ok: true });
    expect(await service.attachToNode({ rigId: rig.id, logicalId: "dev.second", context }))
      .toMatchObject({ ok: false, code: "address_conflict" });
    expect(await service.attachToPod({ rigId: rig.id, podNamespace: "dev", memberName: "new", runtime: "stub", context }))
      .toMatchObject({ ok: false, code: "address_conflict" });
    expect(sessionRegistry.getBindingForNode(second.id)).toBeNull();
    expect(rigRepo.getRig(rig.id)!.nodes).toHaveLength(2);
    expect(sessionRegistry.getSessionsForRig(rig.id)).toHaveLength(1);
  });

  it("attachToNode binds the current raw agent as external_cli", async () => {
    const rig = rigRepo.createRig("rigged-buildout");
    const node = rigRepo.addNode(rig.id, "orch1.lead", {
      runtime: "claude-code",
      cwd: "/Users/example/code/openrig",
    });

    const result = await selfAttachService.attachToNode({
      rigId: rig.id,
      logicalId: "orch1.lead",
      displayName: "orch1-lead@rigged-buildout",
      cwd: "/Users/example/code/openrig",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.nodeId).toBe(node.id);
    expect(result.logicalId).toBe("orch1.lead");
    expect(result.sessionName).toBe("orch1-lead@rigged-buildout");
    expect(result.attachmentType).toBe("external_cli");
    expect(result.env.OPENRIG_NODE_ID).toBe(node.id);
    expect(result.env.OPENRIG_SESSION_NAME).toBe("orch1-lead@rigged-buildout");

    const binding = sessionRegistry.getBindingForNode(node.id);
    expect(binding?.attachmentType).toBe("external_cli");
    expect(binding?.externalSessionName).toBe("orch1-lead@rigged-buildout");
    expect(binding?.tmuxSession).toBeNull();

    const sessions = sessionRegistry.getSessionsForRig(rig.id).filter((session) => session.nodeId === node.id);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.origin).toBe("claimed");
    expect(sessions[0]?.sessionName).toBe("orch1-lead@rigged-buildout");
  });

  it("attachToNode rejects runtime mismatch for an existing node", async () => {
    const rig = rigRepo.createRig("rigged-buildout");
    rigRepo.addNode(rig.id, "orch1.lead", { runtime: "claude-code" });

    const result = await selfAttachService.attachToNode({
      rigId: rig.id,
      logicalId: "orch1.lead",
      runtime: "codex",
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("runtime_mismatch");
  });

  it("attachToPod creates a new pod member with an external_cli binding", async () => {
    const rig = rigRepo.createRig("rigged-buildout");
    const pod = podRepo.createPod(rig.id, "orch1", "Orchestrator");

    const result = await selfAttachService.attachToPod({
      rigId: rig.id,
      podNamespace: pod.namespace,
      memberName: "lead",
      runtime: "claude-code",
      displayName: "orch1-lead@rigged-buildout",
      cwd: "/Users/example/code/openrig",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const rigAfter = rigRepo.getRig(rig.id);
    const node = rigAfter?.nodes.find((candidate) => candidate.logicalId === "orch1.lead");
    expect(node).toBeDefined();
    expect(node?.podId).toBe(pod.id);
    expect(node?.runtime).toBe("claude-code");

    const binding = sessionRegistry.getBindingForNode(result.nodeId);
    expect(binding?.attachmentType).toBe("external_cli");
    expect(binding?.externalSessionName).toBe("orch1-lead@rigged-buildout");
  });

  it("attachToNode can self-attach from tmux without discovery", async () => {
    const rig = rigRepo.createRig("rigged-buildout");
    const node = rigRepo.addNode(rig.id, "dev1.impl2", {
      runtime: "claude-code",
    });

    const result = await selfAttachService.attachToNode({
      rigId: rig.id,
      logicalId: "dev1.impl2",
      context: {
        attachmentType: "tmux",
        tmuxSession: "dev1-impl2@rigged-buildout",
        tmuxWindow: "@12",
        tmuxPane: "%34",
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.attachmentType).toBe("tmux");
    expect(result.sessionName).toBe("dev1-impl2@rigged-buildout");

    const binding = sessionRegistry.getBindingForNode(node.id);
    expect(binding?.attachmentType).toBe("tmux");
    expect(binding?.tmuxSession).toBe("dev1-impl2@rigged-buildout");
    expect(binding?.tmuxWindow).toBe("@12");
    expect(binding?.tmuxPane).toBe("%34");
    expect(binding?.externalSessionName).toBeNull();
  });

  it("attachToNode starts transcript capture when self-attaching from tmux", async () => {
    const rig = rigRepo.createRig("rigged-buildout");
    rigRepo.addNode(rig.id, "dev1.impl2", {
      runtime: "claude-code",
    });
    vi.spyOn(transcriptStore, "ensureTranscriptDir").mockReturnValue(true);

    const result = await selfAttachService.attachToNode({
      rigId: rig.id,
      logicalId: "dev1.impl2",
      context: {
        attachmentType: "tmux",
        tmuxSession: "dev1-impl2@rigged-buildout",
        tmuxWindow: "@12",
        tmuxPane: "%34",
      },
    });

    expect(result.ok).toBe(true);
    // V1 pre-release Item 1: transcript capture path now starts a
    // rotation timer (capture-pane overwrite) instead of pipe-pane.
    // The rotation module's first tick calls capturePaneContent on the
    // adapter; with capturePaneContent unstubbed in the smoke harness,
    // the call is best-effort silent. Test the integration boundary
    // via getActiveRotationCount.
    const { getActiveRotationCount, clearAllTranscriptRotationsForTest } =
      await import("../src/domain/transcript-rotation.js");
    expect(getActiveRotationCount()).toBeGreaterThan(0);
    clearAllTranscriptRotationsForTest();
  });

  it("attachToNode provisions Claude context collection when self-attaching from tmux", async () => {
    const rig = rigRepo.createRig("rigged-buildout");
    const node = rigRepo.addNode(rig.id, "dev1.impl2", {
      runtime: "claude-code",
      cwd: "/Users/example/code/openrig",
    });

    const result = await selfAttachService.attachToNode({
      rigId: rig.id,
      logicalId: "dev1.impl2",
      context: {
        attachmentType: "tmux",
        tmuxSession: "dev1-impl2@rigged-buildout",
      },
    });

    expect(result.ok).toBe(true);
    expect(ensureContextCollectorSpy).toHaveBeenCalledWith({
      nodeId: node.id,
      cwd: "/Users/example/code/openrig",
      tmuxSession: "dev1-impl2@rigged-buildout",
    });
  });
});
