import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const spawned = vi.hoisted(() => ({ calls: [] as unknown[][] }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn: (...args: unknown[]) => { spawned.calls.push(args); throw new Error("spawn stopped by the test"); },
}));

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); spawned.calls.length = 0; for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

it.runIf(process.platform === "win32")("starts Pi with an explicit canonical absolute .exe command", async () => {
  const { main } = await import("../src/adapters/pi-runner.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-absolute-")); roots.push(root);
  const command = fs.realpathSync.native(process.execPath);
  const exitCode = process.exitCode;
  try {
    await expect(main(["--session-name", "seat", "--state-root", root, "--cwd", root, "--launch-id", "attempt",
      "--runtime", "pi", "--no-approve", "--command", command])).rejects.toThrow("spawn stopped by the test");
    expect(spawned.calls[0]?.[0]).toBe(command);
  } finally {
    process.exitCode = exitCode;
  }
});

// npm installs a harness's bin as `<name>.cmd`, which spawn cannot start without a shell: the runner of a pi-rpc
// harness resolves it to the Node and declared entry the launcher runs, as it does for Pi.
it.runIf(process.platform === "win32")("starts a pi-rpc harness installed as an npm launcher through its Node and declared entry", async () => {
  const { main } = await import("../src/adapters/pi-runner.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-community-resolve-")); roots.push(root);
  const npm = path.join(root, "npm global");
  const pkg = path.join(npm, "node_modules", "omo-harness");
  fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "omo-harness", bin: { omo: "dist/cli.js" } }));
  fs.writeFileSync(path.join(pkg, "dist", "cli.js"), "");
  // npm's own launcher text, as `npm install -g` writes it.
  fs.writeFileSync(path.join(npm, "omo.cmd"), `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\n`
    + `IF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\n`
    + `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\omo-harness\\dist\\cli.js" %*\r\n`);
  const env = { PATH: process.env.PATH, PATHEXT: process.env.PATHEXT };
  process.env.PATH = `${npm};${path.dirname(process.execPath)}`;
  process.env.PATHEXT = ".COM;.EXE;.BAT;.CMD";
  const exitCode = process.exitCode;
  try {
    await expect(main(["--session-name", "seat", "--state-root", root, "--cwd", root, "--launch-id", "attempt", "--runtime", "omo", "--no-approve",
      "--command", "omo"])).rejects.toThrow("spawn stopped by the test");
    const [file, args] = spawned.calls[0] as [string, string[]];
    expect(file).toBe(fs.realpathSync.native(process.execPath));
    expect(args[0]).toBe(fs.realpathSync.native(path.join(pkg, "dist", "cli.js")));
    expect(args.slice(1, 3)).toEqual(["--mode", "rpc"]);
  } finally {
    process.exitCode = exitCode;
    for (const [name, value] of Object.entries(env)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
});
