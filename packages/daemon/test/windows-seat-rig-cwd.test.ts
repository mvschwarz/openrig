import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { SeatLaunchEnvironment } from "../src/domain/seat-launch-environment.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it.runIf(process.platform === "win32")("keeps the caller's directory through the seat's batch and PowerShell shims", async () => {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "seat-rig-")));
  roots.push(root);
  const cwd = path.join(root, "project [1]");
  mkdirSync(cwd);
  mkdirSync(path.join(root, "dist"));
  const cli = path.join(root, "dist", "rig.js");
  writeFileSync(cli, "console.log(process.cwd())");
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@openrig/cli", bin: { rig: "dist/rig.js" } }));
  const identity: Record<string, string> = { OPENRIG_NODE_ID: "node", OPENRIG_SESSION_NAME: "seat@rig", OPENRIG_RUNTIME: "claude-code" };
  const tmux = { getSessionEnv: async (_session: string, key: string) => identity[key] };
  const launch = new SeatLaunchEnvironment(tmux as never, { PATH: process.env.PATH, OPENRIG_HOME: root }, root, cli, undefined, "win32");
  await launch.command("seat@rig", "claude", { runtime: "claude-code", nodeId: "node", launchShell: "powershell" });
  const bins = path.join(root, "run", "seat-bin");
  const bin = path.join(bins, readdirSync(bins)[0]!);
  const system = path.join(process.env.SystemRoot!, "System32");
  const env = { ...process.env, PATH: [bin, system, path.join(system, "WindowsPowerShell", "v1.0")].join(";"), PROJECT_DIR: cwd };
  const options = { env, encoding: "utf8" as const, timeout: 10000 };
  const hook = fileURLToPath(new URL("../assets/plugins/openrig-core/hooks/scripts/rig-command.cjs", import.meta.url));
  expect(execFileSync(process.execPath, [hook], { ...options, cwd }).trim()).toBe(cwd);
  expect(execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command",
    "Set-Location -LiteralPath $env:PROJECT_DIR; rig.ps1"], { ...options, cwd: root }).trim()).toBe(cwd);
  expect(execFileSync("cmd.exe", ["/d", "/c", "rig.cmd"], { ...options, cwd }).trim()).toBe(cwd);
}, 30000);
