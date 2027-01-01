import { afterEach, describe, expect, it, vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";

const running = ["--settings", JSON.stringify({ deniedMcpServers: [{ serverName: "github" }] })];
vi.mock("../src/domain/native-process-lineage.js", async original => ({ ...await original<object>(),
  verifyClaudePaneRuntime: async () => ({ process: { pid: 4_000_000, command: `${process.execPath} --resume x`, executablePath: process.execPath } }) }));
vi.mock("../src/domain/claude-continuation-launch.js", async original => ({ ...await original<object>(),
  captureClaudeContinuation: async () => ({ args: running, configDir: null, warnings: [] }) }));

const { RestoreOrchestrator } = await import("../src/domain/restore-orchestrator.js");
const { resumedClaudeArguments } = await import("../src/domain/claude-continuation-launch.js");
const { AppliedLaunchObservationStore } = await import("../src/domain/applied-launch-observation-store.js");
const { observeClaudePermission } = await import("../src/domain/permission-drift.js");
const { RigRepository } = await import("../src/domain/rig-repository.js");
const { SessionRegistry } = await import("../src/domain/session-registry.js");

afterEach(() => vi.restoreAllMocks());

describe("a kept pane's relaunch when the occupant generation is unknown", () => {
  it.each([["unknown", true], ["known", false]])("removes a hand-written list equal to the previous record only when the generation is known (%s)", async (_case, unknown) => {
    const db = createFullTestDb();
    const rigRepo = new RigRepository(db), sessions = new SessionRegistry(db);
    const node = rigRepo.addNode(rigRepo.createRig("r").id, "dev.claude", { runtime: "claude-code", cwd: "/work" });
    sessions.registerSession(node.id, "dev-claude@r");
    const previous = sessions.currentOccupantTenure(node.id)!.generationUuid;
    new AppliedLaunchObservationStore(db).recordGeneration(previous,
      { ...observeClaudePermission("--permission-mode auto"), claudeDeniedMcpServers: ["github"] });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    if (unknown) {
      vi.spyOn(sessions, "mintOccupantTenure").mockImplementationOnce(() => { throw new Error("ledger write failed"); });
      sessions.registerSession(node.id, "dev-claude@r");
    }
    expect(sessions.isOccupantGenerationUnknown(node.id)).toBe(unknown);

    const restore = Object.assign(Object.create(RestoreOrchestrator.prototype), { tmuxAdapter: {}, sessionRegistry: sessions,
      appliedLaunchStore: new AppliedLaunchObservationStore(db), readExecutablePaths: async () => new Map(),
      readProcessLaunch: async () => null });
    const continuation = await restore.claudeContinuationExecutable("%1", true, true, undefined, node.id);
    expect(continuation?.launch?.args).toEqual(running);
    const sent = resumedClaudeArguments(continuation.launch, [], "same", undefined, undefined, undefined, undefined, undefined, [], [], undefined, null);
    expect(sent.includes(running[1]!)).toBe(unknown);
    db.close();
  });
});
