// A Codex launch whose process no other record holds (a fresh launch, or a resume the adapter couldn't prove) records the
// process it started once startup has waited for it, so a later no-launch reconcile can prove the seat's live process is
// still that launch's. A proven resume keeps its anchor as the record; a Claude launch has its own record.
import { afterEach, beforeEach, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { StartupOrchestrator } from "../src/domain/startup-orchestrator.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";

const started = "Tue Oct 20 05:00:01 2026";
const rows: NativeProcessRow[] = [
  { pid: 900, ppid: 1, pgid: 900, tpgid: 901, executableName: "zsh", command: "-zsh", startedAt: started },
  { pid: 901, ppid: 900, pgid: 901, tpgid: 901, executableName: "codex", command: "codex -C /work", argv: ["codex", "-C", "/work"], startedAt: started },
];
let db: Database.Database;
let registry: SessionRegistry;
let sessionId: string;
let record: (runtime: string, id: string, target: string | null) => Promise<void>;

beforeEach(() => {
  db = createAllMigrationsTestDb();
  registry = new SessionRegistry(db);
  const rigs = new RigRepository(db);
  const node = rigs.addNode(rigs.createRig("r").id, "worker", { runtime: "codex" });
  sessionId = registry.registerSession(node.id, "worker@r").id;
  const tmux = { getPanePid: async () => 900, getPaneCommand: async () => "codex" } as unknown as TmuxAdapter;
  const orchestrator = new StartupOrchestrator({ db, sessionRegistry: registry, eventBus: new EventBus(db), tmuxAdapter: tmux,
    sleep: async () => {}, listProcesses: async () => rows });
  record = (runtime, id, target) => (orchestrator as unknown as { recordCodexLaunchProcess: typeof record }).recordCodexLaunchProcess(runtime, id, target);
});
afterEach(() => db.close());
const launchProcess = () => (db.prepare("SELECT launch_process FROM sessions WHERE id = ?").get(sessionId) as { launch_process: string | null }).launch_process;

it("a fresh Codex launch records the process it started", async () => {
  await record("codex", sessionId, "%1");
  expect(JSON.parse(launchProcess()!)).toEqual({ pid: 901, startedAt: started });
});

// A proven resume records it too: its anchor doesn't last past the conversation's first /clear, this record does.
it("a proven Codex resume records its process too, and a Claude launch or a missing target records nothing here", async () => {
  const token = "0198b1f0-0000-7000-8000-000000000009";
  registry.updateResumeToken(sessionId, "codex_id", token, "hook");
  registry.recordCodexResumeLaunchAnchor(sessionId, token, { pid: 901, startedAt: started });
  expect(db.prepare("SELECT resume_rotated_from FROM sessions WHERE id = ?").get(sessionId)).toEqual({ resume_rotated_from: token });
  await record("codex", sessionId, "%1");
  expect(JSON.parse(launchProcess()!)).toEqual({ pid: 901, startedAt: started });
  db.prepare("UPDATE sessions SET launch_process = NULL WHERE id = ?").run(sessionId);
  await record("claude-code", sessionId, "%1");
  await record("codex", sessionId, null);
  expect(launchProcess()).toBeNull();
});
