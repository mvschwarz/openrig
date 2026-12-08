import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { withClaudeLaunchTelemetry } from "../src/adapters/claude-launch-telemetry.js";
import { operationalLaunchArgs } from "../src/adapters/kernel-authority.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { durableNodeExecutable } from "../src/domain/durable-node-executable.js";
import { EventBus } from "../src/domain/event-bus.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { pairedRigCommand, seatRigReachPaths } from "../src/domain/seat-launch-environment.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { createFullTestDb } from "./helpers/test-app.js";

const originalNode = process.execPath;
let root: string;

beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), "seat node's brew-"))); });
afterEach(() => { process.execPath = originalNode; rmSync(root, { recursive: true, force: true }); });

function keg(formula: string, version: string, output: string): string {
  const node = join(root, "Cellar", formula, version, "bin", "node");
  mkdirSync(dirname(node), { recursive: true });
  writeFileSync(node, `#!/bin/sh\nprintf '%s\\n' '${output}'\n`, { mode: 0o755 });
  return node;
}

it.skipIf(process.platform === "win32")("runs the paired rig and emitted seat hooks after Homebrew cleans up the daemon's keg", async () => {
  const oldNode = keg("node@22", "22.14.0", "old");
  const newNode = keg("node@22", "22.14.0_1", "upgraded");
  const opt = join(root, "opt", "node@22");
  mkdirSync(dirname(opt));
  symlinkSync("../Cellar/node@22/22.14.0", opt);
  process.execPath = oldNode;

  const rigCommand = pairedRigCommand()!;
  const args = operationalLaunchArgs("claude-code", { kernelAuthority: true, hookBridge: true });
  const launch = withClaudeLaunchTelemetry(args, {
    openrigHome: root, cwd: root, configDir: root, session: "seat@upgrade",
    collector: join(root, "collector.cjs"), relay: join(root, "relay.cjs"), events: [{ event: "Stop" }], throttleSeconds: null,
  }, []);
  const { hooks, statusLine } = JSON.parse(launch[launch.indexOf("--settings") + 1]!) as {
    hooks: Record<string, { hooks: { command: string }[] }[]>;
    statusLine: { command: string };
  };
  const commands = Object.values(hooks).flatMap(groups => groups.flatMap(group => group.hooks.map(hook => hook.command)));
  expect(commands).toHaveLength(6);
  commands.push(statusLine.command);

  let seatEnv: Record<string, string> = {};
  const pluginsDir = join(root, "plugins"), plugin = join(pluginsDir, "openrig-core");
  mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
  writeFileSync(join(plugin, ".claude-plugin", "plugin.json"), "{}");
  const db = createFullTestDb();
  try {
    const rigRepo = new RigRepository(db), rig = rigRepo.createRig("upgrade");
    rigRepo.addNode(rig.id, "seat", { runtime: "codex", cwd: root });
    const tmuxAdapter = {
      createSession: async (_name: string, _cwd?: string, env?: Record<string, string>) => { seatEnv = env ?? {}; return { ok: true }; },
      listPanes: async () => [],
    } as unknown as TmuxAdapter;
    const launcher = new NodeLauncher({ db, rigRepo, sessionRegistry: new SessionRegistry(db), eventBus: new EventBus(db), tmuxAdapter, pluginsDir });
    expect((await launcher.launchNode(rig.id, "seat", { pluginPaths: [plugin] })).ok).toBe(true);
  } finally { db.close(); }
  const codexHooks = JSON.parse(readFileSync(new URL("../assets/plugins/openrig-core/hooks/codex.json", import.meta.url), "utf8"));
  commands.push(codexHooks.hooks.SessionStart[0].hooks[0].command);

  unlinkSync(opt);
  symlinkSync("../Cellar/node@22/22.14.0_1", opt);
  rmSync(join(root, "Cellar", "node@22", "22.14.0"), { recursive: true });
  const stableNode = join(opt, "bin", "node");
  expect(realpathSync(stableNode)).toBe(newNode);
  const env = { ...seatEnv, OPENRIG_HOME: root, PATH: "", PLUGIN_ROOT: plugin };
  expect(seatEnv.OPENRIG_NODE).toBe(stableNode);
  for (const command of commands) {
    const result = spawnSync("/bin/sh", ["-c", command], { env, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("upgraded");
  }
  expect(rigCommand[0]).toBe(stableNode);
  const result = spawnSync(rigCommand[0]!, rigCommand.slice(1), { env, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe("upgraded");
  expect(seatRigReachPaths().node).toBe(stableNode);
  process.execPath = stableNode;
  expect(seatRigReachPaths().node).toBe(stableNode);
});

it.skipIf(process.platform === "win32")("identifies unversioned Node through a brew bin symlink, without substituting for other installations", () => {
  const node = keg("node", "24.1.0", "brew");
  mkdirSync(join(root, "opt"));
  symlinkSync("../Cellar/node/24.1.0", join(root, "opt", "node"));
  mkdirSync(join(root, "bin"));
  const brewBin = join(root, "bin", "node");
  symlinkSync(node, brewBin);
  process.execPath = brewBin;
  expect(durableNodeExecutable()).toBe(join(root, "opt", "node", "bin", "node"));

  process.execPath = join(root, "standalone", "bin", "node");
  mkdirSync(dirname(process.execPath), { recursive: true });
  writeFileSync(process.execPath, "#!/bin/sh\n", { mode: 0o755 });
  expect(durableNodeExecutable()).toBe(process.execPath);
});

it.skipIf(process.platform === "win32")("keeps the original path when opt is missing, non-executable or points to a different formula", () => {
  process.execPath = keg("node@22", "22.14.0", "original");
  const opt = join(root, "opt", "node@22");
  mkdirSync(dirname(opt));
  expect(durableNodeExecutable()).toBe(process.execPath);
  const newNode = keg("node@22", "22.14.0_1", "upgrade");
  chmodSync(newNode, 0o644);
  symlinkSync("../Cellar/node@22/22.14.0_1", opt);
  expect(durableNodeExecutable()).toBe(process.execPath);
  unlinkSync(opt);
  keg("node", "24.1.0", "different formula");
  symlinkSync("../Cellar/node/24.1.0", opt);
  expect(durableNodeExecutable()).toBe(process.execPath);
});
