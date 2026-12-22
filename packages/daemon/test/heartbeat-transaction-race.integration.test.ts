import { expect, it } from "vitest";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { heartbeatWorkerWriting } from "./helpers/heartbeat-interleaving.js";
import { prepareHermeticEnv } from "./helpers/hermetic-env.js";
import { runRig, spawnScenarioDaemon } from "./helpers/scenario-daemon.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const rigBin = join(root, "packages/cli/dist/bin-wrapper.js");
const observer = join(root, "packages/daemon/test/fixtures/heartbeat-interleaving.cts");

// The heartbeat worker uses its real SQLite connection. The observer pauses the daemon just after
// the transaction's first read until that worker's next write either commits or hits the writer lock.
it.each(["create", "cleanup"] as const)("keeps rig %s atomic while the lifecycle heartbeat writes", async (mode) => {
  const scaffold = prepareHermeticEnv({ baseEnv: { PATH: process.env.PATH, TERM: "xterm-256color" } });
  const control = join(scaffold.root, "heartbeat-control");
  mkdirSync(control);
  scaffold.env.NODE_OPTIONS = `--experimental-strip-types --require=${JSON.stringify(observer)}`;
  scaffold.env.HEARTBEAT_INTERLEAVING_DIR = control;
  cpSync(join(root, "packages/test-system/scenarios/agents/worker"), join(scaffold.root, "worker-agent"), { recursive: true });
  const spec = join(scaffold.root, "race.yaml");
  writeFileSync(spec, `version: "0.2"\nname: heartbeat-race\npods:\n  - id: work\n    label: Work\n    members:\n      - {id: worker, agent_ref: "local:worker-agent", profile: default, runtime: stub, cwd: .}\n    edges: []\n`);
  const daemon = await spawnScenarioDaemon(scaffold, { rigBin });
  let rigId: string | undefined;
  const cli = (args: string[]) => runRig(args, daemon.readEnv, rigBin, 120_000);
  try {
    await heartbeatWorkerWriting(control);
    if (mode === "create") writeFileSync(join(control, "armed"), mode);
    const up = await cli(["up", spec, "--yes", "--json"]);
    expect(up.code, JSON.stringify(up)).toBe(0);
    rigId = JSON.parse(up.stdout).rigId;
    if (mode === "create") {
      expect(readFileSync(join(control, "heartbeat-result"), "utf8")).toBe("SQLITE_BUSY");
      rmSync(join(control, "armed"));
    } else {
      writeFileSync(join(control, "armed"), mode);
      const down = await cli(["down", rigId!, "--force", "--json"]);
      expect(down.code, JSON.stringify(down)).toBe(0);
      expect(readFileSync(join(control, "heartbeat-result"), "utf8")).toBe("SQLITE_BUSY");
      rigId = undefined;
    }
  } finally {
    if (existsSync(join(control, "armed"))) rmSync(join(control, "armed"));
    if (rigId) await cli(["down", rigId, "--force", "--json"]);
    await daemon.stop();
  }
}, 120_000);
