// #3484: when a Codex resume launch succeeds, the launch records the process it started (pid and start time) for the
// conversation it resumed. A hook never records it, so a rotation after `/clear` can be tied to that process.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { StartupOrchestrator, type StartupInput } from "../src/domain/startup-orchestrator.js";
import type { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { createFullTestDb } from "./helpers/test-app.js";

const T1 = "01970000-0000-7000-8000-000000000001";
const STARTED = "Sat Jan  1 12:00:00 2000";

describe("a Codex resume launch records its process (#3484)", () => {
  let db: Database.Database;
  let registry: SessionRegistry;
  let orch: StartupOrchestrator;
  let input: StartupInput;
  let processRows: NativeProcessRow[];

  beforeEach(() => {
    db = createFullTestDb();
    registry = new SessionRegistry(db);
    const events = new EventBus(db);
    const repo = new RigRepository(db);
    const rig = repo.createRig("resume-anchor");
    const node = repo.addNode(rig.id, "builder", { runtime: "codex", cwd: "/fixture/project" });
    const session = registry.registerSession(node.id, "builder@resume-anchor");
    registry.updateStatus(session.id, "running");
    const binding = registry.updateBinding(node.id, { tmuxSession: session.sessionName, tmuxPane: "%317" });
    processRows = [
      { pid: 900, ppid: 1, pgid: 900, tpgid: 901, executableName: "sh", startedAt: STARTED, command: "sh" },
      { pid: 901, ppid: 900, pgid: 901, tpgid: 901, executableName: "codex", startedAt: STARTED,
        command: `codex resume ${T1}`, argv: ["codex", "resume", T1] },
    ];
    const tmux = {
      hasSession: vi.fn(async () => true),
      listPanes: vi.fn(async () => [{ id: "%317" }]),
      getPanePid: vi.fn(async () => 900),
      getPaneCommand: vi.fn(async () => "codex"),
      capturePaneContent: vi.fn(async () => "OpenAI Codex (v0.0.0)\n› "),
      sendShellCommand: vi.fn(async () => ({ ok: true })),
      sendText: vi.fn(async () => ({ ok: true })),
      sendKeys: vi.fn(async () => ({ ok: true })),
    } as unknown as TmuxAdapter;
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: { readFile: () => "", exists: () => false, writeFile: () => {}, mkdirp: () => {}, listFiles: () => [] },
      listProcesses: async () => processRows,
      readThreadIdByPid: () => T1,
      readinessSettings: { resolveOne: () => ({ value: 30 }) } as unknown as Pick<SettingsStore, "resolveOne">,
      sleep: async () => {},
    });
    orch = new StartupOrchestrator({ db, sessionRegistry: registry, eventBus: events, tmuxAdapter: tmux,
      listProcesses: async () => processRows, sleep: async () => {} });
    input = {
      rigId: rig.id, nodeId: node.id, sessionId: session.id,
      binding: { ...binding, cwd: node.cwd! }, adapter,
      plan: { runtime: "codex", cwd: node.cwd!, entries: [], startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [] },
      resolvedStartupFiles: [], startupActions: [], isRestore: true, resumeToken: T1, resumeType: "codex_id",
    };
  });

  afterEach(() => { db.close(); });

  const recorded = () => db.prepare("SELECT resume_token, resume_rotated_from, resume_rotated_process FROM sessions WHERE id = ?").get(input.sessionId) as
    { resume_token: string | null; resume_rotated_from: string | null; resume_rotated_process: string | null };

  it("records the pane's Codex process for the resumed conversation", async () => {
    expect(await orch.startNode(input)).toMatchObject({ ok: true });
    expect(recorded()).toMatchObject({ resume_token: T1, resume_rotated_from: T1,
      resume_rotated_process: JSON.stringify({ pid: 901, startedAt: STARTED }) });
  });

  it("records nothing when the process names no conversation", async () => {
    processRows[1]!.command = "codex";
    processRows[1]!.argv = ["codex"];
    await orch.startNode(input);
    expect(recorded().resume_rotated_process).toBeNull();
  });
});
