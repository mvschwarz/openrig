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

// The steps that bring back a seat whose agent exited, with no snapshot yet, through the real capture, occupant and restore
// logic. A snapshot records a seat's occupant only while its session is recorded running, so it's taken before the stop: one
// taken after records the seat absent, and its launch asks for a decision instead of resuming the conversation.
describe("bringing back an exited agent with no snapshot yet", () => {
  function seat() {
    const db = createFullTestDb();
    const rigRepo = new RigRepository(db);
    const sessionRegistry = new SessionRegistry(db);
    const eventBus = new EventBus(db);
    const snapshotRepo = new SnapshotRepository(db);
    const checkpointStore = new CheckpointStore(db);
    const snapshotCapture = new SnapshotCapture({ db, rigRepo, sessionRegistry, eventBus, snapshotRepo, checkpointStore });
    const rig = rigRepo.createRig("lab");
    const node = rigRepo.addNode(rig.id, "analyst", { runtime: "claude-code", cwd: "/workspace" });
    const session = sessionRegistry.registerSession(node.id, "analyst@lab");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateStartupStatus(session.id, "ready", new Date().toISOString());
    db.prepare("UPDATE sessions SET resume_type = 'claude_name', resume_token = 'tok-analyst' WHERE id = ?").run(session.id);
    const resume = vi.fn(async () => ({ ok: true, code: "resumed" }));
    const tmux = {
      createSession: vi.fn(async () => ({ ok: true })), killSession: vi.fn(async () => ({ ok: true })),
      listSessions: vi.fn(async () => []), hasSession: vi.fn(async () => false),
      sendText: vi.fn(async () => ({ ok: true })), sendKeys: vi.fn(async () => ({ ok: true })),
      listWindows: vi.fn(async () => []), getPaneCommand: vi.fn(async () => "claude"),
      listPanes: vi.fn(async () => [{ id: "%1", index: 0, cwd: "/workspace", width: 80, height: 24, active: true }]),
      listSessionPanes: vi.fn(async () => [{ id: "%1", index: 0, cwd: "/workspace", width: 80, height: 24, active: true }]),
    } as any;
    const nodeLauncher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux });
    const orchestrator = new RestoreOrchestrator({
      db, rigRepo, sessionRegistry, eventBus, snapshotRepo, snapshotCapture, checkpointStore, nodeLauncher, tmuxAdapter: tmux,
      claudeResume: { canResume: vi.fn(() => true), resume } as unknown as ClaudeResumeAdapter,
      codexResume: { canResume: vi.fn(() => false), resume: vi.fn() } as unknown as CodexResumeAdapter,
    });
    return {
      snapshot: () => snapshotCapture.captureSnapshot(rig.id, "manual").id,
      // What rig seat stop records for the session (stopManagedTmuxSeat): exited, on purpose.
      stop: () => sessionRegistry.markIntentionallyStopped(session.id),
      launch: (snapshotId: string) => orchestrator.launchSingleNode(rig.id, "analyst", { snapshotId }),
      resume,
    };
  }

  it("a snapshot taken before the stop resumes the seat's conversation", async () => {
    const s = seat();
    const id = s.snapshot();
    s.stop();
    const result = await s.launch(id);
    // The conversation's own resume runs. This fixture has no real pane, so the launch's later pane check reads
    // attention_required; the point here is that it resumed rather than asking for a decision.
    expect(result.ok && result.launched[0]?.status).not.toBe("awaiting-decision");
    expect(result.ok && result.launched[0]?.error).toContain("Exact native session resumed");
    expect(s.resume).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(s.resume.mock.calls[0])).toContain("tok-analyst");
  });

  it("one taken after the stop records the seat absent, so its launch asks instead of resuming", async () => {
    const s = seat();
    s.stop();
    const id = s.snapshot();
    const result = await s.launch(id);
    expect(result.ok && result.launched[0]?.status).toBe("awaiting-decision");
    expect(s.resume).not.toHaveBeenCalled();
  });
});
