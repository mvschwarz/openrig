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

// The read-then-write transactions #4665 left: a launched seat's registration (node-launcher), a terminal member's node at rig up,
// and rig down's stop request before the kills. As in heartbeat-transaction-race, the observer pauses the daemon at the
// transaction's first read until the lifecycle heartbeat's next write either commits (the daemon's later write then fails on a
// stale snapshot: "database is locked") or meets the writer the daemon reserved (SQLITE_BUSY), and the command succeeds.
const WORKER = `{id: worker, agent_ref: "local:worker-agent", profile: default, runtime: stub, cwd: .}`;
const TERMINAL = `{id: shell, agent_ref: "builtin:terminal", profile: none, runtime: terminal, cwd: .}`;
it.each([
  ["launch", WORKER, "up"],
  ["terminal", TERMINAL, "up"],
  ["stop", WORKER, "down"],
] as const)("keeps rig %s whole while the lifecycle heartbeat writes", async (mode, member, armedAt) => {
  const scaffold = prepareHermeticEnv({ baseEnv: { PATH: process.env.PATH, TERM: "xterm-256color" } });
  const control = join(scaffold.root, "heartbeat-control");
  mkdirSync(control);
  scaffold.env.NODE_OPTIONS = `--experimental-strip-types --require=${JSON.stringify(observer)}`;
  scaffold.env.HEARTBEAT_INTERLEAVING_DIR = control;
  cpSync(join(root, "packages/test-system/scenarios/agents/worker"), join(scaffold.root, "worker-agent"), { recursive: true });
  const spec = join(scaffold.root, "race.yaml");
  writeFileSync(spec, `version: "0.2"\nname: writer-reserve\npods:\n  - id: work\n    label: Work\n    members:\n      - ${member}\n    edges: []\n`);
  const daemon = await spawnScenarioDaemon(scaffold, { rigBin });
  let rigId: string | undefined;
  const cli = (args: string[]) => runRig(args, daemon.readEnv, rigBin, 120_000);
  try {
    await heartbeatWorkerWriting(control);
    if (armedAt === "up") writeFileSync(join(control, "armed"), mode);
    const up = await cli(["up", spec, "--yes", "--json"]);
    expect(up.code, JSON.stringify(up)).toBe(0);
    rigId = JSON.parse(up.stdout).rigId;
    if (armedAt === "down") {
      writeFileSync(join(control, "armed"), mode);
      const down = await cli(["down", rigId!, "--json"]);
      expect(down.code, JSON.stringify(down)).toBe(0);
      rigId = undefined;
    }
    expect(readFileSync(join(control, "heartbeat-result"), "utf8")).toBe("SQLITE_BUSY");
  } finally {
    if (existsSync(join(control, "armed"))) rmSync(join(control, "armed"));
    if (rigId) await cli(["down", rigId, "--force", "--json"]);
    await daemon.stop();
  }
}, 120_000);
