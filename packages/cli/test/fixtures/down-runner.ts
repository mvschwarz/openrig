// Runs `rig down` in its own process for down-routing-differential.test.ts, so the test can capture the process's real
// stdout and stderr bytes until it exits: nothing written late, by any route, can escape the capture. The daemon is the
// test's stub server (its port is in the state file the lifecycle stub reads). argv[2] is JSON:
// { port, args, disabled?: boolean, decline?: boolean }.
import { Command } from "commander";
import { downCommand } from "../../src/commands/down.js";
import { DaemonClient } from "../../src/client.js";
import { STATE_FILE, type LifecycleDeps } from "../../src/daemon-lifecycle.js";

const config = JSON.parse(process.argv[2] ?? "{}") as { port: number; args: string[]; disabled?: boolean; decline?: boolean };

const lifecycleDeps = {
  spawn: () => ({ pid: 1, unref: () => {} }),
  fetch: async () => ({ ok: true }),
  kill: () => true,
  readFile: (path: string) => path === STATE_FILE
    ? JSON.stringify({ pid: 123, port: config.port, db: "t.sqlite", startedAt: "2026-12-18T00:00:00Z" }) : null,
  writeFile: () => {},
  removeFile: () => {},
  exists: (path: string) => path === STATE_FILE,
  mkdirp: () => {},
  openForAppend: () => 3,
  isProcessAlive: () => true,
} as unknown as LifecycleDeps;

const program = new Command();
program.exitOverride();
program.addCommand(downCommand({
  lifecycleDeps,
  clientFactory: (url: string) => new DaemonClient(url),
  ...(config.disabled ? { routingReport: false as const } : {}),
  ...(config.decline ? { promptYesNo: async () => false } : {}),
}));
try {
  await program.parseAsync(["down", ...config.args], { from: "user" });
} catch (error) {
  // A thrown command is part of the observed behaviour: the same text and code must appear with the report off.
  console.error(`runner: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = process.exitCode ?? 99;
}
