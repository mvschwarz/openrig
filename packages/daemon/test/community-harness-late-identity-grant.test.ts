import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommunityHarnessRuntimeAdapter } from "../src/adapters/community-harness-runtime-adapter.js";
import { ActivityGrantStore } from "../src/domain/activity-grants.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { createFullTestDb } from "./helpers/test-app.js";

/**
 * A launch whose identity arrives late keeps its context credential alive so the seat can
 * report. That kept credential must still be revocable by the launch's own cleanup: our
 * rollback note and the opt-out revocation both rely on "every context grant is revocable
 * by its launch's cleanup". An orphaned row breaks that guarantee.
 */
describe("a community launch whose identity arrives late", () => {
  it("reports the kept grant's ID so cleanup can revoke it", async () => {
    const db = createFullTestDb();
    const home = mkdtempSync(join(tmpdir(), "ctx-late-grant-"));
    const previousHome = process.env.OPENRIG_HOME;
    process.env.OPENRIG_HOME = home;
    try {
      const rigs = new RigRepository(db);
      const rig = rigs.createRig("ctx-rig");
      const node = rigs.addNode(rig.id, "dev.ctx", { runtime: "synth" });
      const sessions = new SessionRegistry(db);
      const session = sessions.registerSession(node.id, "dev-ctx@ctx-rig");
      const generation = sessions.currentOccupantTenure(node.id)!.generationUuid;
      db.prepare("INSERT INTO bindings (id,node_id,tmux_session,tmux_pane) VALUES ('b',?,'dev-ctx@ctx-rig','%1')").run(node.id);

      const dir = mkdtempSync(join(tmpdir(), "ctx-late-preset-"));
      writeFileSync(join(dir, "ctx.yaml"), "format: 1\nname: ctx\ncommand: ctx-launch\nmaintainer: Example\nlimits: []\nlaunch_result: true\ncontext_reports: true\n");

      const grants = new ActivityGrantStore(db);
      const issued = grants.issue({ nodeId: node.id, generation, issuedBy: "test", scope: "context_report",
        run: { runId: "run-1", sessionId: session.id, binding: { runtime: "synth", runner: 0, pane: "%1", panePid: 101 } } });
      grants.activate(issued.grantId);

      const adapter = new CommunityHarnessRuntimeAdapter("ctx", {
        tmux: { getPanePid: async () => 101, setSessionEnv: async () => {}, unsetSessionEnv: async () => {},
          isNativeWindows: false, sendShellCommand: async () => ({ ok: true }) } as never,
        presetsDir: () => dir,
        launchResultRoot: () => join(home, "state", "launch-results"),
        launchResultWait: { timeoutMs: 40, intervalMs: 10 },
        runnerGrants: (async () => ({
          grantId: "grant-late-1", generation, scope: "context_report" as const,
          wrap: (command: string) => command,
          dispatched: () => {},
          finish: async () => {},
        })) as never,
      });

      const result = await adapter.launchHarness({ nodeId: node.id, tmuxSession: "dev-ctx@ctx-rig", tmuxPane: "%1",
        launchGeneration: generation } as never, { name: "dev-ctx@ctx-rig" });
      // The launcher never reports in time: the launch stays successful and keeps its attempt file.
      expect(result.ok).toBe(true);
      expect((result as { launchResultFile?: string }).launchResultFile).toBeTruthy();
      // The kept grant's ID must reach the caller, or its cleanup has nothing to revoke.
      expect((result as { activityGrantId?: string }).activityGrantId).toBe("grant-late-1");
    } finally {
      db.close();
      rmSync(home, { recursive: true, force: true });
      if (previousHome === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = previousHome;
    }
  });
});
