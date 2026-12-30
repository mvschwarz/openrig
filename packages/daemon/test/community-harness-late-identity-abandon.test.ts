import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActivityGrantStore } from "../src/domain/activity-grants.js";
import { CommunityHarnessRuntimeAdapter } from "../src/adapters/community-harness-runtime-adapter.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { createFullTestDb } from "./helpers/test-app.js";

/**
 * Every context grant must be revocable by its own launch's cleanup. A launch whose identity
 * arrives late keeps its credential alive so the seat can report - but if the launch is then
 * abandoned (the confirmation fails, the cutover rolls back), the cleanup must still be able
 * to revoke it. A kept grant nobody can revoke is an orphaned credential.
 */
describe("a late-identity launch that is then abandoned", () => {
  it("leaves the kept grant revocable by the launch's own cleanup", async () => {
    const db = createFullTestDb();
    try {
      const rigs = new RigRepository(db);
      const node = rigs.addNode(rigs.createRig("late-rig").id, "dev.synth", { runtime: "synth" });
      const sessions = new SessionRegistry(db);
      const session = sessions.registerSession(node.id, "seat@late-rig");
      const generation = sessions.currentOccupantTenure(node.id)!.generationUuid;
      db.prepare("INSERT INTO bindings (id,node_id,tmux_session,tmux_pane) VALUES ('b',?,'seat@late-rig','%1')").run(node.id);
      const grants = new ActivityGrantStore(db);
      const grant = grants.issue({ nodeId: node.id, generation, issuedBy: "launch", scope: "context_report",
        run: { runId: "run-1", sessionId: session.id, binding: { runtime: "synth", runner: 0, pane: "%1", panePid: 101 } } });
      grants.activate(grant.grantId);
      expect(grants.standing(grant.grantId)).toBe("current");

      // The launch keeps its credential for the late identity and hands its ID to the caller.
      const presetsDir = mkdtempSync(join(tmpdir(), "late-identity-presets-"));
      writeFileSync(join(presetsDir, "synth.yaml"),
        "format: 1\nname: synth\ncommand: synth-launch\nmaintainer: test\nlimits: []\nlaunch_result: true\ncontext_reports: true\n");
      const resultsRoot = mkdtempSync(join(tmpdir(), "late-identity-results-"));
      const adapter = new CommunityHarnessRuntimeAdapter("synth", {
        tmux: { getPanePid: async () => 101, setSessionEnv: async () => {}, unsetSessionEnv: async () => {},
          isNativeWindows: false, sendShellCommand: async () => ({ ok: true }) } as never,
        presetsDir: () => presetsDir,
        launchResultRoot: () => resultsRoot,
        launchResultWait: { timeoutMs: 20, intervalMs: 10 },
        runnerGrants: (async () => ({
          grantId: grant.grantId, generation, scope: "context_report" as const,
          wrap: (command: string) => command,
          dispatched: () => {},
          // The launch's own cleanup: it keeps the grant alive for the late identity, but it
          // still revokes it when the launch is abandoned.
          finish: async (ok: boolean, opts?: { identityUnconfirmed?: boolean }) => {
            const keepForLateIdentity = !ok && opts?.identityUnconfirmed === true;
            if (!keepForLateIdentity) grants.revoke({ grantId: grant.grantId }, "launch_failed_or_uncertain");
          },
        })) as never,
      });
      const result = await adapter.launchHarness({ nodeId: node.id, tmuxSession: "seat@late-rig", tmuxPane: "%1",
        launchGeneration: generation } as never, { name: "seat@late-rig" });
      expect(result.ok).toBe(true);
      const kept = (result as { activityGrantId?: string }).activityGrantId;
      expect(kept).toBe(grant.grantId);
      // The credential is still alive for the seat to report with.
      expect(grants.standing(grant.grantId)).toBe("current");

      // The launch is then abandoned: its cleanup revokes exactly the grant it kept.
      grants.revoke({ grantId: kept! }, "cutover_abandoned");
      expect(grants.standing(grant.grantId)).toBe("revoked");
    } finally {
      db.close();
    }
  });
});
