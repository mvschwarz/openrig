// A Codex seat a materialize-only import made, never occupied, can start its first conversation through restore
// (`rig up <rig> --existing`), not only through `rig launch`. That first conversation is a new one OpenRig starts itself,
// so its Codex home is chosen at that launch, as at creation: the seat's own env gets OpenRig's home before the terminal
// starts, or the restore names why it keeps the person's home. A seat that ever had a session (adopted, or with a saved
// conversation) keeps the home it had. The choice is a recording fake; tmux and Codex's resume are stand-ins.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import { CheckpointStore } from "../src/domain/checkpoint-store.js";
import { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import type { CodexResumeAdapter } from "../src/adapters/codex-resume.js";

const MANAGED = "/fixture/openrig/codex-home";
const PERSONAL = "/fixture/home/.codex";

let db: Database.Database;
let rigRepo: RigRepository;
let sessionRegistry: SessionRegistry;
let eventBus: EventBus;
let snapshotRepo: SnapshotRepository;
let checkpointStore: CheckpointStore;
let snapshotCapture: SnapshotCapture;

beforeEach(() => {
  db = createFullTestDb();
  rigRepo = new RigRepository(db);
  sessionRegistry = new SessionRegistry(db);
  eventBus = new EventBus(db);
  snapshotRepo = new SnapshotRepository(db);
  checkpointStore = new CheckpointStore(db);
  snapshotCapture = new SnapshotCapture({ db, rigRepo, sessionRegistry, eventBus, snapshotRepo, checkpointStore });
});
afterEach(() => { db.close(); });

function tmux(): TmuxAdapter {
  return {
    createSession: vi.fn(async () => ({ ok: true as const })), killSession: vi.fn(async () => ({ ok: true as const })),
    sendText: vi.fn(async () => ({ ok: true as const })), sendKeys: vi.fn(async () => ({ ok: true as const })),
    getPaneCommand: vi.fn(async () => "codex"), getPanePid: vi.fn(async () => 1234), capturePaneContent: vi.fn(async () => ""),
    listSessions: async () => [], listWindows: async () => [], hasSession: async () => false,
    listPanes: async () => [{ id: "%1", index: 0, cwd: "/", width: 80, height: 24, active: true }],
  } as unknown as TmuxAdapter;
}

/** The fake choice: a Codex seat whose env names no home gets the managed one, unless it selects a profile, which keeps
 *  the person's home and says why. */
function recordingChooser() {
  return vi.fn((input: { runtime?: string | null; env?: Record<string, string>; codexConfigProfile?: string | null }) => {
    if (input.runtime !== "codex" || input.env?.CODEX_HOME) return input.env ? { env: input.env } : {};
    if (input.codexConfigProfile) return { ...(input.env ? { env: input.env } : {}), shared: { home: PERSONAL, why: "it selects a Codex profile" } };
    return { env: { ...(input.env ?? {}), CODEX_HOME: MANAGED } };
  });
}

function orchestrator(t: TmuxAdapter, codexSeatHome: ReturnType<typeof recordingChooser>, codexResume?: CodexResumeAdapter) {
  const nodeLauncher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: t });
  return new RestoreOrchestrator({
    db, rigRepo, sessionRegistry, eventBus, snapshotRepo, snapshotCapture, checkpointStore, nodeLauncher, tmuxAdapter: t,
    claudeResume: { canResume: vi.fn(() => false), resume: vi.fn(async () => ({ ok: true as const })) } as unknown as ClaudeResumeAdapter,
    codexResume: codexResume ?? { canResume: vi.fn((type: string | null) => type === "codex_id"), resume: vi.fn(async () => ({ ok: true as const })) } as unknown as CodexResumeAdapter,
    codexSeatHome,
  } as never);
}

/** A rig with one Codex seat, as a materialize-only import leaves it: a node and nothing else. */
function importedSeat(extra: { env?: Record<string, string>; codexConfigProfile?: string } = {}) {
  const rig = rigRepo.createRig("imported");
  const node = rigRepo.addNode(rig.id, "dev.impl", { role: "worker", runtime: "codex", cwd: "/", ...(extra.env ? { env: extra.env } : {}),
    ...(extra.codexConfigProfile ? { codexConfigProfile: extra.codexConfigProfile } : {}) });
  return { rigId: rig.id, nodeId: node.id };
}

const launchedEnv = (t: TmuxAdapter) => (vi.mocked(t.createSession).mock.calls[0]?.[2] ?? {}) as Record<string, string>;

describe("a never-occupied imported Codex seat's first start through restore", () => {
  it("records OpenRig's own Codex home in the seat's env before its terminal starts", async () => {
    const seat = importedSeat();
    const snapshot = snapshotCapture.captureSnapshot(seat.rigId, "manual");
    const t = tmux(), choose = recordingChooser();
    await orchestrator(t, choose).restore(snapshot.id, { preserveStoppedInitial: true } as never);
    expect(choose).toHaveBeenCalledTimes(1);
    expect(choose).toHaveBeenCalledWith(expect.objectContaining({ runtime: "codex", env: {} }));
    expect(rigRepo.readNodeEnv(seat.nodeId)).toEqual({ CODEX_HOME: MANAGED });
    expect(vi.mocked(t.createSession)).toHaveBeenCalled();
    expect(launchedEnv(t).CODEX_HOME).toBe(MANAGED);
  });

  it("names the seat and why when it keeps the person's home", async () => {
    const seat = importedSeat({ codexConfigProfile: "fast" });
    const snapshot = snapshotCapture.captureSnapshot(seat.rigId, "manual");
    const t = tmux();
    const result = await orchestrator(t, recordingChooser()).restore(snapshot.id, { preserveStoppedInitial: true } as never);
    expect(rigRepo.readNodeEnv(seat.nodeId)).toEqual({});
    expect(launchedEnv(t).CODEX_HOME).toBeUndefined();
    const warnings = result.ok ? result.result.warnings : [];
    expect(warnings).toEqual(expect.arrayContaining([expect.stringContaining(`Codex seat dev.impl uses the Codex home ${PERSONAL}`)]));
  });

  it("keeps a home the seat's env already names", async () => {
    const seat = importedSeat({ env: { CODEX_HOME: "/fixture/chosen" } });
    const snapshot = snapshotCapture.captureSnapshot(seat.rigId, "manual");
    const t = tmux(), choose = recordingChooser();
    await orchestrator(t, choose).restore(snapshot.id, { preserveStoppedInitial: true } as never);
    expect(choose).not.toHaveBeenCalled();
    expect(rigRepo.readNodeEnv(seat.nodeId)).toEqual({ CODEX_HOME: "/fixture/chosen" });
  });
});

describe("a seat that had a session keeps its home through restore", () => {
  it("one with a saved Codex conversation resumes it in the home it had, and nothing is chosen", async () => {
    const seat = importedSeat();
    const session = sessionRegistry.registerSession(seat.nodeId, "dev-impl@imported");
    db.prepare("UPDATE sessions SET resume_type = 'codex_id', resume_token = 'conv-1', restore_policy = 'resume_if_possible' WHERE id = ?").run(session.id);
    sessionRegistry.updateStatus(session.id, "running");
    const snapshot = snapshotCapture.captureSnapshot(seat.rigId, "manual");
    const t = tmux(), choose = recordingChooser();
    const codexResume = { canResume: vi.fn((type: string | null) => type === "codex_id"), resume: vi.fn(async () => ({ ok: true as const })) } as unknown as CodexResumeAdapter;
    await orchestrator(t, choose, codexResume).restore(snapshot.id);
    expect(vi.mocked(codexResume.resume)).toHaveBeenCalled();
    expect(choose).not.toHaveBeenCalled();
    expect(rigRepo.readNodeEnv(seat.nodeId)).toEqual({});
  });

  it("one adopted from a session already running (a claimed row, no conversation id) isn't given a new home", async () => {
    const seat = importedSeat();
    const claimed = sessionRegistry.registerClaimedSession(seat.nodeId, "dev-impl@imported");
    sessionRegistry.updateStatus(claimed.id, "exited");
    const snapshot = snapshotCapture.captureSnapshot(seat.rigId, "manual");
    const t = tmux(), choose = recordingChooser();
    await orchestrator(t, choose).restore(snapshot.id, { preserveStoppedInitial: true } as never);
    expect(choose).not.toHaveBeenCalled();
    expect(rigRepo.readNodeEnv(seat.nodeId)).toEqual({});
  });
});
