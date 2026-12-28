import { describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { prepareHermeticEnv } from "./helpers/hermetic-env.js";
import { runRig, spawnScenarioDaemon } from "./helpers/scenario-daemon.js";

// One composed journey with the shipped CLI, daemon, SQLite and a private tmux socket.
// Scripted agents prove name/identity/file routing, not provider conversation fidelity or model receipt.
describe("a stopped stub seat's native rename journey", () => {
  it("keeps one node and its work through name reuse, an older snapshot's safe refusal, a fresh start and an exact retry after daemon restart", async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const rigBin = resolve(here, "../../cli/dist/bin-wrapper.js");
    const scaffold = prepareHermeticEnv({ baseEnv: { PATH: process.env.PATH, TERM: "xterm-256color" } });
    const daemon = await spawnScenarioDaemon(scaffold, { rigBin });
    let up = false;
    let primaryFailure: unknown;
    const env = { ...daemon.readEnv, OPENRIG_SESSION_NAME: "fixture-owner@fixture" };
    const cli = async (args: string[]) => {
      const result = await runRig(args, env, rigBin, 120_000);
      expect(result.code, JSON.stringify({ args, ...result })).toBe(0);
      return result;
    };
    const json = async (args: string[]) => JSON.parse((await cli([...args, "--json"])).stdout);
    const from = "work-worker@rig-alpha", to = "build-worker@rig-alpha";
    try {
      const cwd = join(scaffold.root, "project"); mkdirSync(cwd);
      await cli(["up", resolve(here, "../../test-system/scenarios/rig-alpha-stub.yaml"), "--cwd", cwd, "--yes", "--json"]); up = true;
      const before = (await json(["ps", "--nodes", "--rig", "rig-alpha", "--full"]))[0];
      const nodeId = before.nodeId;
      const row = await json(["queue", "create", "--destination", from, "--return-route", from, "--body", "Keep this task", "--no-nudge"]);
      const snapshotText = (await cli(["snapshot", "rig-alpha"])).stdout;
      const snapshotId = /Snapshot created: (\S+)/.exec(snapshotText)?.[1]; expect(snapshotId).toBeTruthy();
      // Read the actual topology root from the native setting rather than assume the scaffold's default layout.
      const config = await json(["config", "get", "topology.root"]);
      const topology = typeof config.value === "string" ? config.value : String(config.resolved?.value ?? "");
      expect(topology.startsWith(scaffold.root)).toBe(true);
      const sourceFolder = join(topology, "rigs", "rig-alpha", "seats", "work-worker");
      const targetFolder = join(topology, "rigs", "rig-alpha", "seats", "build-worker");
      mkdirSync(sourceFolder, { recursive: true }); writeFileSync(join(sourceFolder, "RECAP.md"), "earned knowledge\n");
      const tokens = join(scaffold.openrigHome, "mcp-http-tokens.json");
      writeFileSync(tokens, JSON.stringify({ principals: [{ name: "fixture-reader", tokenSha256: "fixture-only", seat: from,
        rigs: ["rig-alpha"], roots: [cwd], workspace: false, owner: false, readOnly: true, createdAt: "fixture" }] }));
      const running = await json(["seat", "rename", from, "--to", "build.worker", "--dry-run"]);
      expect(running.readiness.canApply).toBe(false);
      await json(["seat", "stop", from, "--reason", "rename fixture"]);
      const preview = await json(["seat", "rename", from, "--to", "build.worker", "--dry-run"]);
      expect(preview).toMatchObject({ nodeId, from, nextSession: to, willMutate: false, readiness: { canApply: true } });
      const input = ["seat", "rename", from, "--to", "build.worker", "--rename-id", "native-journey", "--reason", "new role"];
      expect(await json(input)).toMatchObject({ ok: true, nodeId, from, to, state: "complete" });
      expect(readFileSync(join(targetFolder, "RECAP.md"), "utf8")).toBe("earned knowledge\n");
      expect(existsSync(sourceFolder)).toBe(false);
      expect(JSON.parse(readFileSync(tokens, "utf8")).principals[0].seatNodes).toEqual({ [from]: nodeId });
      const renamed = (await json(["ps", "--nodes", "--rig", "rig-alpha", "--full"]))[0];
      expect(renamed).toMatchObject({ nodeId, logicalId: "build.worker", canonicalSessionName: to });
      const member = join(scaffold.root, "later-member.json");
      writeFileSync(member, JSON.stringify({ id: "worker", agent_ref: "local:agents/worker", profile: "default", runtime: "stub", cwd: join(scaffold.root, "later") }));
      await json(["add", "rig-alpha", "work", member, "--rig-root", resolve(here, "../../test-system/scenarios")]);
      const reused = await json(["ps", "--nodes", "--rig", "rig-alpha", "--full"]);
      const holder = reused.find((node: { canonicalSessionName: string }) => node.canonicalSessionName === from);
      expect(holder.nodeId).not.toBe(nodeId);
      expect(await json(["queue", "show", row.qitemId, "--full"])).toMatchObject({ qitemId: row.qitemId, destinationSession: to, returnRoute: to });
      // The stub has no provider resume token. The real restore reader must select the renamed node and
      // refuse it honestly, without lending that snapshot to the later holder or silently starting fresh.
      const selected = await runRig(["launch", "rig-alpha", "build.worker", "--snapshot-id", snapshotId!, "--json"], env, rigBin, 120_000);
      expect(selected.code).toBe(1);
      expect(JSON.parse(selected.stdout)).toMatchObject({ nodeId, logicalId: "build.worker", code: "awaiting-decision",
        snapshotSelection: { snapshotId }, nonTargetEffects: { mode: "unchanged", affected: [] } });
      const launched = await json(["seat", "launch", to, "--fresh", "--reason", "stub has no provider conversation"]);
      expect(launched.ok).toBe(true);
      const after = await json(["ps", "--nodes", "--rig", "rig-alpha", "--full"]);
      expect(after.find((node: { nodeId: string }) => node.nodeId === nodeId)).toMatchObject({ canonicalSessionName: to, sessionStatus: "running" });
      expect(after.find((node: { nodeId: string }) => node.nodeId === holder.nodeId)).toMatchObject({ canonicalSessionName: from, sessionStatus: "running" });
      await daemon.restart();
      expect(await json(input)).toMatchObject({ ok: true, nodeId, to });
      const stored = new Database(join(scaffold.stateDir, "scenario.db"), { readonly: true });
      try {
        expect(stored.prepare("SELECT COUNT(*) AS n FROM seat_renames WHERE rename_id='native-journey'").get()).toEqual({ n: 1 });
        expect(stored.prepare("SELECT destination_session,return_route FROM queue_items WHERE qitem_id=?").get(row.qitemId)).toEqual({ destination_session: to, return_route: to });
      } finally { stored.close(); }
    } catch (error) {
      primaryFailure = error;
      const log = join(scaffold.openrigHome, "daemon.log");
      if (existsSync(log)) console.error("Scenario daemon log before teardown:\n" + readFileSync(log, "utf8").slice(-16_000));
      throw error;
    }
    finally {
      try {
        if (up) {
          const cleanup = await runRig(["down", "rig-alpha", "--force", "--yes", "--json"], env, rigBin, 120_000);
          if (cleanup.code !== 0 && !primaryFailure) throw new Error(`Fixture teardown failed: ${JSON.stringify(cleanup)}`);
        }
      }
      finally { await daemon.stop(); }
    }
  }, 180_000);
});
