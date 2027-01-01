import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { getNodeInventory } from "../src/domain/node-inventory.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { DiscoveryRepository } from "../src/domain/discovery-repository.js";
import { ClaimService } from "../src/domain/claim-service.js";
import { vi } from "vitest";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { TranscriptStore } from "../src/domain/transcript-store.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { pinnedTileAttachArgv, tileAttachArgv } from "../src/domain/terminal/tile-attach.js";


describe("ClaimService", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let discoveryRepo: DiscoveryRepository;
  let claimService: ClaimService;
  let mockTmux: TmuxAdapter;
  let setSessionOptionSpy: ReturnType<typeof vi.fn>;
  let setSessionEnvSpy: ReturnType<typeof vi.fn>;
  let sendTextSpy: ReturnType<typeof vi.fn>;
  let sendKeysSpy: ReturnType<typeof vi.fn>;
  let startPipePaneSpy: ReturnType<typeof vi.fn>;
  let ensureContextCollectorSpy: ReturnType<typeof vi.fn>;
  let transcriptStore: TranscriptStore;

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    rigRepo = new RigRepository(db);
    sessionRegistry = new SessionRegistry(db);
    eventBus = new EventBus(db);
    discoveryRepo = new DiscoveryRepository(db);
    setSessionOptionSpy = vi.fn(async () => ({ ok: true as const }));
    setSessionEnvSpy = vi.fn(async () => undefined);
    sendTextSpy = vi.fn(async () => ({ ok: true as const }));
    sendKeysSpy = vi.fn(async () => ({ ok: true as const }));
    startPipePaneSpy = vi.fn(async () => ({ ok: true as const }));
    ensureContextCollectorSpy = vi.fn();
    mockTmux = {
      setSessionOption: setSessionOptionSpy,
      setSessionEnv: setSessionEnvSpy,
      getSessionOption: vi.fn(async () => null),
      sendText: sendTextSpy,
      sendKeys: sendKeysSpy,
      startPipePane: startPipePaneSpy,
      // The identity hint goes through the session transport, which probes the session and reads the pane first.
      probeSession: vi.fn(async () => ({ state: "present" })),
      hasSession: vi.fn(async () => true),
      capturePaneContent: vi.fn(async () => ""),
    } as unknown as TmuxAdapter;
    transcriptStore = new TranscriptStore({ transcriptsRoot: "/tmp/openrig-claim-service-transcripts", enabled: true });
    claimService = new ClaimService({
      db,
      rigRepo,
      sessionRegistry,
      discoveryRepo,
      eventBus,
      tmuxAdapter: mockTmux,
      transcriptStore,
      claudeContextProvisioner: {
        ensureContextCollector: ensureContextCollectorSpy,
      },
    });
  });

  afterEach(() => { db.close(); });

  function seedDiscovery(opts?: { runtimeHint?: string; tmuxSession?: string; tmuxPane?: string }) {
    return discoveryRepo.upsertDiscoveredSession({
      tmuxSession: opts?.tmuxSession ?? "organic-session",
      tmuxPane: opts?.tmuxPane ?? "%0",
      runtimeHint: (opts?.runtimeHint ?? "claude-code") as any,
      confidence: "high",
      cwd: "/projects/myapp",
    });
  }

  function seedRig() {
    return rigRepo.createRig("test-rig");
  }

  it.each(["bind", "reconcile", "new member"])("reports the pending rename at the claim's %s path", async path => {
    const rig = rigRepo.createRig("pending-claim"), node = rigRepo.addNode(rig.id, "dev.new", { runtime: "codex" });
    const session = sessionRegistry.registerSession(node.id, "dev-new@pending-claim");
    sessionRegistry.markIntentionallyStopped(session.id);
    const discovered = seedDiscovery({ runtimeHint: "codex", tmuxSession: "dev-new@pending-claim" });
    db.prepare(`INSERT INTO seat_renames(rename_id,node_id,from_logical_id,to_logical_id,from_session,to_session,request_json,result_json,path_moves_pending)
      VALUES ('rename-claim',?,'dev.old','dev.new','dev-old@pending-claim','dev-new@pending-claim',?,'{"moves":[]}',1)`)
      .run(node.id, JSON.stringify({ reason: "new role", actor: "owner@pending-claim" }));
    const before = sessionRegistry.getSessionsForRig(rig.id);
    let result;
    if (path === "bind") result = await claimService.bind({ discoveredId: discovered.id, rigId: rig.id, logicalId: node.logicalId });
    else if (path === "reconcile") result = await claimService.reconcileSession({ sessionName: "dev-new@pending-claim", rigId: rig.id, logicalId: node.logicalId });
    else {
      const { PodRepository } = await import("../src/domain/pod-repository.js");
      const pod = new PodRepository(db).createPod(rig.id, "ops", "Ops");
      result = await claimService.createAndBindToPod({ discoveredId: discovered.id, rigId: rig.id, podId: pod.id, podNamespace: "ops", memberName: "imported" });
    }
    expect(result).toMatchObject({ ok: false, code: "rename_committed_moves_pending" });
    expect("error" in result ? result.error : result.message).toMatch(/rename-claim.*rig seat rename/s);
    expect(sessionRegistry.getSessionsForRig(rig.id)).toEqual(before);
    expect(sessionRegistry.getBindingForNode(node.id)).toBeNull();
    expect(startPipePaneSpy).not.toHaveBeenCalled();
    expect(rigRepo.getRig(rig.id)!.nodes).toHaveLength(1);
  });

  // claim() method removed in bind consolidation — claim-specific tests deleted

  it("an unresolved pane on claim applies to the newly registered occupant", async () => {
    const rig = seedRig();
    rigRepo.addNode(rig.id, "orch.lead", { runtime: "claude-code" });
    const discovered = discoveryRepo.upsertDiscoveredSession({ tmuxSession: "orch-lead@host", tmuxPane: "", runtimeHint: "claude-code", confidence: "high" });
    Object.assign(mockTmux, { listPanes: async () => [] });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // SQLite keeps its real clock; freeze registration safely after that floor.
      vi.setSystemTime(Date.now() + 60_000);
      const result = await claimService.bind({ discoveredId: discovered.id, rigId: rig.id, logicalId: "orch.lead" });
      expect(result.ok).toBe(true);
      expect(getNodeInventory(db, rig.id)[0]).toMatchObject({
        storedStartupStatus: "ready", startupStatus: "attention_required",
        identityVerdict: { verdict: "pane_missing", reason: "pane_pid_gone" },
      });
    } finally { vi.useRealTimers(); }
  });

  it("bind attaches a discovered session to an existing node", async () => {
    const rig = seedRig();
    const node = rigRepo.addNode(rig.id, "orch.lead", { runtime: "claude-code", cwd: "/projects/myapp" });
    const discovered = seedDiscovery({ tmuxSession: "orch-lead@host" });

    const result = await claimService.bind({ discoveredId: discovered.id, rigId: rig.id, logicalId: "orch.lead" });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.nodeId).toBe(node.id);
    const binding = sessionRegistry.getBindingForNode(node.id);
    expect(binding?.tmuxSession).toBe("orch-lead@host");

    const sessions = sessionRegistry.getSessionsForRig(rig.id).filter((s) => s.nodeId === node.id);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.origin).toBe("claimed");

    const updated = discoveryRepo.getDiscoveredSession(discovered.id);
    expect(updated?.status).toBe("claimed");
    expect(updated?.claimedNodeId).toBe(node.id);
  });

  it("bind replaces an existing NULL pane with the discovered live pane", async () => {
    const rig = seedRig();
    const node = rigRepo.addNode(rig.id, "orch.lead", { runtime: "claude-code", cwd: "/projects/myapp" });
    sessionRegistry.updateBinding(node.id, {});
    expect(sessionRegistry.getBindingForNode(node.id)?.tmuxPane).toBeNull();
    const discovered = seedDiscovery({ tmuxSession: "orch-lead@host", tmuxPane: "%discovered" });

    const result = await claimService.bind({ discoveredId: discovered.id, rigId: rig.id, logicalId: "orch.lead" });

    expect(result.ok).toBe(true);
    expect(sessionRegistry.getBindingForNode(node.id)?.tmuxPane).toBe("%discovered");
  });

  it("bind rejects runtime mismatch against the target node", async () => {
    const rig = seedRig();
    rigRepo.addNode(rig.id, "orch.lead", { runtime: "codex", cwd: "/projects/myapp" });
    const discovered = seedDiscovery({ runtimeHint: "claude-code" });

    const result = await claimService.bind({ discoveredId: discovered.id, rigId: rig.id, logicalId: "orch.lead" });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("runtime_mismatch");
  });

  // T15: bind sets tmux metadata on adopted session
  it("bind sets @rigged_* tmux metadata on the adopted session", async () => {
    const rig = seedRig();
    const node = rigRepo.addNode(rig.id, "orch.lead", { runtime: "claude-code", cwd: "/projects/myapp" });
    const discovered = seedDiscovery({ tmuxSession: "orch-lead@host" });

    const result = await claimService.bind({ discoveredId: discovered.id, rigId: rig.id, logicalId: "orch.lead" });
    expect(result.ok).toBe(true);

    expect(setSessionOptionSpy).toHaveBeenCalledTimes(5);
    const calls = setSessionOptionSpy.mock.calls as [string, string, string][];
    const metaMap = new Map(calls.map((c) => [c[1], c[2]]));
    expect(metaMap.get("@rigged_node_id")).toBe(node.id);
    expect(metaMap.get("@rigged_session_name")).toBe("orch-lead@host");
    expect(metaMap.get("@rigged_rig_id")).toBe(rig.id);
    expect(metaMap.get("@rigged_rig_name")).toBe("test-rig");
    expect(metaMap.get("@rigged_logical_id")).toBe("orch.lead");
    // An adopted session never gets the seat's OPENRIG_NODE_ID marker: OpenRig didn't launch it, so rig down releases it.
    expect(setSessionEnvSpy).not.toHaveBeenCalled();
  });

  it.each(["pinned", "observer", "writable"].flatMap(kind => [false, true].map(foreign => ({ kind, foreign }))))(
    "tiles consume bind's actual adoption metadata without granting lifecycle ownership ($kind, foreign $foreign)", async ({ kind, foreign }) => {
      const rig = seedRig();
      const node = rigRepo.addNode(rig.id, "orch.lead", { runtime: "claude-code", cwd: "/projects/myapp" });
      const discovered = seedDiscovery({ tmuxSession: "adopted-seat" });
      expect((await claimService.bind({ discoveredId: discovered.id, rigId: rig.id, logicalId: "orch.lead" })).ok).toBe(true);
      const marker = setSessionOptionSpy.mock.calls.find(call => call[1] === "@rigged_node_id")?.[2];
      expect(marker).toBe(node.id);
      expect(setSessionEnvSpy).not.toHaveBeenCalled();
      const dir = mkdtempSync(path.join(tmpdir(), "adopted-tile-"));
      let child: ReturnType<typeof execFile> | undefined;
      try {
        const provider = path.join(dir, "tmux"), visible = path.join(dir, "visible");
        writeFileSync(provider, `#!/bin/sh
case "$*" in *'#{pid} #{session_id}:#{session_name}'*) echo '123 $1:adopted-seat'; exit 0;; esac
case "$*" in *'#{pid} #{session_id}'*) echo '123 $1'; exit 0;; esac
case "$*" in *'#{pid} #{window_activity}'*) echo '123 1'; exit 0;; esac
[ "$1" != show-environment ] || { ${foreign ? 'echo OPENRIG_NODE_ID=foreign-node; exit 0' : 'echo \"unknown variable: OPENRIG_NODE_ID\" >&2; exit 1'}; }
case "$*" in *'@rigged_node_id'*) printf '%s\\n' '${marker}'; exit 0;; esac
case "$*" in *capture-pane*|*attach*) echo visible > '${visible}'; printf 'adopted output\\n'; exit 0;; esac
exit 1
`, { mode: 0o755 });
        const argv = kind === "pinned" ? pinnedTileAttachArgv(provider, [], discovered.tmuxSession, 1, node.id)
          : tileAttachArgv(provider, [], discovered.tmuxSession, kind === "observer", 1, 30, node.id);
        const execution = promisify(execFile)(argv[0]!, argv.slice(1), { timeout: 6000 }); child = execution.child;
        let stdout = ""; child.stdout?.on("data", chunk => { stdout += String(chunk); });
        const completed = execution.then(result => ({ code: 0, stdout: result.stdout }), error => ({ code: error.code, stdout: String(error.stdout) }));
        if (foreign) {
          expect(await completed).toMatchObject({ code: 1 });
          expect(() => readFileSync(visible)).toThrow();
        } else {
          await expect.poll(() => { try { return readFileSync(visible, "utf8").trim(); } catch { return ""; } }, { timeout: 2000 }).toBe("visible");
          await expect.poll(() => stdout, { timeout: 2000 }).toContain("adopted output");
          child.kill("SIGTERM");
          expect(await completed).toMatchObject({ code: 0, stdout: expect.stringContaining("adopted output") });
        }
      } finally { child?.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); }
    },
  );

  // T16: createAndBindToPod sets tmux metadata
  it("createAndBindToPod sets @rigged_* tmux metadata on the adopted session", async () => {
    const rig = seedRig();
    db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)").run("pod-dev", rig.id, "dev", "Dev");
    const discovered = seedDiscovery({ tmuxSession: "dev-coder@host" });

    const result = await claimService.createAndBindToPod({
      discoveredId: discovered.id, rigId: rig.id,
      podId: "pod-dev", podNamespace: "dev", memberName: "coder",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(setSessionOptionSpy).toHaveBeenCalledTimes(5);
    const calls = setSessionOptionSpy.mock.calls as [string, string, string][];
    const metaMap = new Map(calls.map((c) => [c[1], c[2]]));
    expect(metaMap.get("@rigged_node_id")).toBe(result.nodeId);
    expect(setSessionEnvSpy).not.toHaveBeenCalled();
    expect(metaMap.get("@rigged_session_name")).toBe("dev-coder@host");
    expect(metaMap.get("@rigged_rig_id")).toBe(rig.id);
    expect(metaMap.get("@rigged_rig_name")).toBe("test-rig");
    expect(metaMap.get("@rigged_logical_id")).toBe("dev.coder");
  });

  // T17: bind delivers post-claim identity hint via sendText + sendKeys Enter
  it("bind delivers post-claim identity hint via sendText + sendKeys", async () => {
    const rig = seedRig();
    const node = rigRepo.addNode(rig.id, "adopted-sess", { runtime: "claude-code", cwd: "/tmp" });
    const discovered = seedDiscovery({ tmuxSession: "adopted-sess" });

    await claimService.bind({ discoveredId: discovered.id, rigId: rig.id, logicalId: "adopted-sess" });

    expect(sendTextSpy).toHaveBeenCalled();
    const textCall = sendTextSpy.mock.calls[0] as [string, string];
    expect(textCall[0]).toBe("adopted-sess");
    expect(textCall[1]).toContain("test-rig");
    expect(textCall[1]).toContain("adopted-sess"); // logicalId defaults to tmux session
    expect(textCall[1]).toContain("rig whoami --json");

    // Must also submit with Enter
    expect(sendKeysSpy).toHaveBeenCalled();
    const keysCall = sendKeysSpy.mock.calls[0] as [string, string[]];
    expect(keysCall[0]).toBe("adopted-sess");
    expect(keysCall[1]).toContain("Enter");
  });

  // T18: bind delivers post-claim identity hint
  it("bind delivers post-claim identity hint via sendText + sendKeys", async () => {
    const rig = seedRig();
    rigRepo.addNode(rig.id, "orch.lead", { runtime: "claude-code", cwd: "/projects/myapp" });
    const discovered = seedDiscovery({ tmuxSession: "orch-lead@host" });

    await claimService.bind({ discoveredId: discovered.id, rigId: rig.id, logicalId: "orch.lead" });

    expect(sendTextSpy).toHaveBeenCalled();
    const textCall = sendTextSpy.mock.calls[0] as [string, string];
    expect(textCall[0]).toBe("orch-lead@host");
    expect(textCall[1]).toContain("test-rig");
    expect(textCall[1]).toContain("orch.lead");

    expect(sendKeysSpy).toHaveBeenCalled();
    const keysCall = sendKeysSpy.mock.calls[0] as [string, string[]];
    expect(keysCall[1]).toContain("Enter");
  });

  // T19: createAndBindToPod delivers post-claim identity hint
  it("createAndBindToPod delivers post-claim identity hint via sendText + sendKeys", async () => {
    const rig = seedRig();
    db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)").run("pod-dev2", rig.id, "dev", "Dev");
    const discovered = seedDiscovery({ tmuxSession: "dev-coder2@host" });

    await claimService.createAndBindToPod({
      discoveredId: discovered.id, rigId: rig.id,
      podId: "pod-dev2", podNamespace: "dev", memberName: "coder",
    });

    expect(sendTextSpy).toHaveBeenCalled();
    const textCall = sendTextSpy.mock.calls[0] as [string, string];
    expect(textCall[0]).toBe("dev-coder2@host");
    expect(textCall[1]).toContain("dev.coder");

    expect(sendKeysSpy).toHaveBeenCalled();
    const keysCall = sendKeysSpy.mock.calls[0] as [string, string[]];
    expect(keysCall[1]).toContain("Enter");
  });

  // T20: hint text contains required identity fields
  it("hint text contains rig name, logicalId, and whoami reference", async () => {
    const rig = seedRig();
    rigRepo.addNode(rig.id, "custom.id", { runtime: "claude-code", cwd: "/tmp" });
    const discovered = seedDiscovery({ tmuxSession: "my-session" });

    await claimService.bind({ discoveredId: discovered.id, rigId: rig.id, logicalId: "custom.id" });

    const textCall = sendTextSpy.mock.calls[0] as [string, string];
    const hint = textCall[1];
    expect(hint).toContain("test-rig");
    expect(hint).toContain("custom.id");
    expect(hint).toContain("rig whoami --json");
  });

  // T21: hint delivery failure does not fail bind
  it("bind succeeds even if hint delivery fails", async () => {
    const rig = seedRig();
    rigRepo.addNode(rig.id, "organic-session", { runtime: "claude-code", cwd: "/tmp" });
    const discovered = seedDiscovery();

    sendTextSpy.mockImplementation(async () => { throw new Error("tmux not available"); });

    const result = await claimService.bind({ discoveredId: discovered.id, rigId: rig.id, logicalId: "organic-session" });
    expect(result.ok).toBe(true);
  });

  it("bind starts transcript capture for an adopted tmux session", async () => {
    const rig = seedRig();
    rigRepo.addNode(rig.id, "orch.lead", { runtime: "claude-code", cwd: "/projects/myapp" });
    const discovered = seedDiscovery({ tmuxSession: "orch-lead@host" });
    vi.spyOn(transcriptStore, "ensureTranscriptDir").mockReturnValue(true);

    const result = await claimService.bind({ discoveredId: discovered.id, rigId: rig.id, logicalId: "orch.lead" });

    expect(result.ok).toBe(true);
    // V1 pre-release Item 1: transcript capture path now starts a
    // rotation timer instead of pipe-pane. Confirm via the rotation
    // module's active-count rather than the legacy pipe-pane spy.
    const { getActiveRotationCount, clearAllTranscriptRotationsForTest } =
      await import("../src/domain/transcript-rotation.js");
    expect(getActiveRotationCount()).toBeGreaterThan(0);
    clearAllTranscriptRotationsForTest();
  });

  it("bind provisions Claude context collection for adopted tmux sessions", async () => {
    const rig = seedRig();
    const node = rigRepo.addNode(rig.id, "orch.lead", { runtime: "claude-code", cwd: "/projects/myapp" });
    const discovered = seedDiscovery({ tmuxSession: "orch-lead@host" });

    const result = await claimService.bind({ discoveredId: discovered.id, rigId: rig.id, logicalId: "orch.lead" });

    expect(result.ok).toBe(true);
    expect(ensureContextCollectorSpy).toHaveBeenCalledWith({
      nodeId: node.id,
      cwd: "/projects/myapp",
      tmuxSession: "orch-lead@host",
    });
  });
});
