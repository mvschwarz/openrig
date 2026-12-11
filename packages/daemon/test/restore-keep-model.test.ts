import { describe, it, expect, vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import { CheckpointStore } from "../src/domain/checkpoint-store.js";
import { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import type { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import type { CodexResumeAdapter } from "../src/adapters/codex-resume.js";

// A launch from an exact snapshot can be given the model the seat's original process ran (`keepModel`). It launches
// that model for this launch only: the seat's saved model, and its next launch, are unchanged.
describe("A launch from an exact snapshot keeps a given model for that launch only", () => {
  // Claude's resume takes the model sixth, Codex's seventh.
  const runtimes = {
    codex: { resumeType: "codex_id", saved: "gpt-6-astra", kept: "gpt-6.1-sol", modelArg: 6 },
    "claude-code": { resumeType: "claude_name", saved: "claude-sonnet-5-5", kept: "claude-opus-5-5", modelArg: 5 },
  } as const;
  type Runtime = keyof typeof runtimes;

  function seat(runtime: Runtime, snapshotModel: string | null) {
    const c = runtimes[runtime];
    const db = createFullTestDb();
    const rigRepo = new RigRepository(db);
    const sessionRegistry = new SessionRegistry(db);
    const eventBus = new EventBus(db);
    const snapshotRepo = new SnapshotRepository(db);
    const checkpointStore = new CheckpointStore(db);
    const snapshotCapture = new SnapshotCapture({ db, rigRepo, sessionRegistry, eventBus, snapshotRepo, checkpointStore });
    const rig = rigRepo.createRig(`keep-${runtime}`);
    const node = rigRepo.addNode(rig.id, "analyst", { runtime, model: snapshotModel, cwd: "/workspace" });
    const session = sessionRegistry.registerSession(node.id, `analyst@keep-${runtime}`);
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateStartupStatus(session.id, "ready", new Date().toISOString());
    db.prepare("UPDATE sessions SET resume_type = ?, resume_token = 'tok-keep' WHERE id = ?").run(c.resumeType, session.id);
    const snapshot = snapshotCapture.captureSnapshot(rig.id, "manual");

    const resume = vi.fn(async () => ({ ok: true, code: "resumed" }));
    const tmux = {
      createSession: vi.fn(async () => ({ ok: true })), killSession: vi.fn(async () => ({ ok: true })),
      listSessions: vi.fn(async () => []), hasSession: vi.fn(async () => false),
      sendText: vi.fn(async () => ({ ok: true })), sendKeys: vi.fn(async () => ({ ok: true })),
      listWindows: vi.fn(async () => []), listPanes: vi.fn(async () => []),
      getPaneCommand: vi.fn(async () => (runtime === "codex" ? "codex" : "claude")),
    } as any;
    const nodeLauncher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux });
    const orchestrator = new RestoreOrchestrator({
      db, rigRepo, sessionRegistry, eventBus, snapshotRepo, snapshotCapture, checkpointStore, nodeLauncher, tmuxAdapter: tmux,
      claudeResume: { canResume: vi.fn(() => runtime === "claude-code"), resume: runtime === "claude-code" ? resume : vi.fn() } as unknown as ClaudeResumeAdapter,
      codexResume: { canResume: vi.fn(() => runtime === "codex"), resume: runtime === "codex" ? resume : vi.fn() } as unknown as CodexResumeAdapter,
    });
    const launch = async (keepModel?: string) => {
      const before = resume.mock.calls.length;
      const result = await orchestrator.launchSingleNode(rig.id, "analyst", { snapshotId: snapshot.id, ...(keepModel ? { keepModel } : {}) });
      return { result, launchedModel: (resume.mock.calls[before] as unknown[] | undefined)?.[c.modelArg], text: JSON.stringify(result) };
    };
    const savedModel = () => (db.prepare("SELECT model FROM nodes WHERE id = ?").get(node.id) as { model: string | null }).model;
    const modelEvents = () => db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'node.model_changed'").get() as { n: number };
    return { c, db, rigRepo, node, launch, savedModel, modelEvents };
  }

  for (const runtime of Object.keys(runtimes) as Runtime[]) {
    it(`${runtime}: a seat saved on another model launches the kept one, says so, and keeps its saved model`, async () => {
      const s = seat(runtime, runtimes[runtime].saved);
      const { result, launchedModel, text } = await s.launch(s.c.kept);
      expect(result.ok).toBe(true);
      expect(launchedModel).toBe(s.c.kept);
      expect(result.ok && result.launched[0]).toMatchObject({ keptModel: { model: s.c.kept, insteadOf: s.c.saved } });
      expect(text).toContain(`runs ${s.c.kept} for this launch only`);
      expect(text).toContain(s.c.saved);
      expect(text).not.toContain("launched the seat's saved model");
      expect(s.savedModel()).toBe(s.c.saved);
      expect(s.modelEvents().n).toBe(0);
      s.db.close();
    });
  }

  it("codex: a seat with no saved model launches the kept one and says it has no saved model", async () => {
    const s = seat("codex", null);
    const { result, launchedModel, text } = await s.launch(s.c.kept);
    expect(result.ok).toBe(true);
    expect(launchedModel).toBe(s.c.kept);
    expect(result.ok && result.launched[0]).toMatchObject({ keptModel: { model: s.c.kept, insteadOf: null } });
    expect(text).toContain(`runs ${s.c.kept} for this launch only`);
    expect(text).toContain("no saved model");
    expect(s.savedModel()).toBeNull();
    s.db.close();
  });

  it("codex: without a kept model the launch is unchanged and reports nothing kept", async () => {
    const s = seat("codex", runtimes.codex.saved);
    const { result, launchedModel, text } = await s.launch();
    expect(result.ok).toBe(true);
    expect(launchedModel).toBe(s.c.saved);
    expect(text).not.toContain("keptModel");
    expect(text).not.toContain("for this launch only");
    s.db.close();
  });

  it("codex: the next launch without a kept model goes back to the saved model", async () => {
    const s = seat("codex", runtimes.codex.saved);
    expect((await s.launch(s.c.kept)).launchedModel).toBe(s.c.kept);
    const again = await s.launch();
    expect(again.result.ok).toBe(true);
    expect(again.launchedModel).toBe(s.c.saved);
    expect(again.text).not.toContain("keptModel");
    s.db.close();
  });

  it("codex: a kept model also wins over a model saved with set-model after the snapshot, and names that saved model", async () => {
    const s = seat("codex", runtimes.codex.saved);
    s.rigRepo.setNodeModel(s.node.id, "gpt-6.1-terra");
    const { result, launchedModel } = await s.launch(s.c.kept);
    expect(launchedModel).toBe(s.c.kept);
    expect(result.ok && result.launched[0]).toMatchObject({ keptModel: { model: s.c.kept, insteadOf: "gpt-6.1-terra" } });
    expect(s.savedModel()).toBe("gpt-6.1-terra");
    s.db.close();
  });
});
