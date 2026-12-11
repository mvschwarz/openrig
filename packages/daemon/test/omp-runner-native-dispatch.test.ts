import { afterEach, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { OmpRuntimeAdapter } from "../src/adapters/omp-runtime-adapter.js";
import { OmpResumeAdapter } from "../src/adapters/omp-resume.js";
import { buildPiChildEnv, piSeatPaths } from "../src/adapters/pi-runner-protocol.js";
import { resolveRuntimeExecutable } from "../src/adapters/pi-runner.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { windowsPowerShell } from "../assets/plugins/openrig/hooks/scripts/windows-runtime.cjs";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

// The pane is psmux's PowerShell: the launch is staged as a script it runs, so the fixture runs it the same way.
it.runIf(process.platform === "win32")("starts and resumes the OMP runner from a native PowerShell pane with literal argv and the daemon's Node", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-native-dispatch-")); roots.push(root);
  const cwd = path.join(root, "working '用户 & space"), stateRoot = path.join(root, "O’Neil (x86)+, state"), session = "omp@native rig";
  fs.mkdirSync(cwd);
  const seat = piSeatPaths(stateRoot, session);
  fs.mkdirSync(stateRoot);
  const sessionFile = path.join(stateRoot, "owned session.jsonl");
  fs.writeFileSync(sessionFile, "owned synthetic history");
  // Stands in for the runner entry: records what it was started with, then reports ready as the runner does.
  const entry = path.join(root, "runner entry.cjs"), observed = path.join(root, "observed.json");
  fs.writeFileSync(entry, `const fs=require('fs'),a=process.argv.slice(2);`
    + `fs.writeFileSync(${JSON.stringify(observed)},JSON.stringify({node:process.execPath,args:a,launchPath:process.env.OPENRIG_LAUNCH_PATH}));`
    + `fs.writeFileSync(${JSON.stringify(seat.runnerStatePath)},JSON.stringify({ready:true,updatedAt:new Date().toISOString(),launchId:a[a.indexOf('--launch-id')+1],sessionFile:${JSON.stringify(sessionFile)}}));`);
  const commands: string[] = [];
  const tmux = {
    isNativeWindows: true,
    capturePaneContent: async () => "",
    sendShellCommand: async (_target: string, command: string) => {
      commands.push(command);
      execFileSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")],
        { encoding: "utf8", windowsHide: true, timeout: 30_000 });
      return { ok: true };
    },
  } as unknown as TmuxAdapter;
  const io = { exists: fs.existsSync, readFile: (file: string) => fs.readFileSync(file, "utf8"), writeFile: (file: string, text: string) => fs.writeFileSync(file, text),
    mkdirp: (dir: string) => { fs.mkdirSync(dir, { recursive: true }); } };
  const model = "anthropic/fixture ' & 用户", launchPath = path.join(root, "daemon path");
  const sleep = async () => {};
  const read = () => JSON.parse(fs.readFileSync(observed, "utf8")) as { node: string; args: string[]; launchPath: string };
  const value = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

  const adapter = new OmpRuntimeAdapter({ tmux, fsOps: io, stateRoot, runnerEntryPath: entry, launchPath, newLaunchId: () => "owned-fresh", sleep });
  const fresh = await adapter.launchHarness({ tmuxSession: session, cwd, model, launchPosture: "floor" } as NodeBinding, { name: session });
  expect(fresh, JSON.stringify(fresh)).toMatchObject({ ok: true, resumeToken: sessionFile });
  let run = read();
  expect(run.node).toBe(process.execPath);
  expect(run.launchPath).toBe(launchPath);
  expect(run.args.slice(0, 10)).toEqual(["--session-name", session, "--state-root", stateRoot, "--cwd", cwd, "--launch-id", "owned-fresh", "--runtime", "omp"]);
  expect(value(run.args, "--approval-mode")).toBe("always-ask");
  expect(value(run.args, "--model")).toBe(model);

  const resume = new OmpResumeAdapter(tmux, io, { stateRoot, runnerEntryPath: entry }, { newLaunchId: () => "owned-resume", launchPath, sleep });
  expect(await resume.resume(session, "omp_session_file", sessionFile, cwd, model, "floor")).toMatchObject({ ok: true });
  run = read();
  expect(run.node).toBe(process.execPath);
  expect(value(run.args, "--session")).toBe(sessionFile);
  expect(value(run.args, "--launch-id")).toBe("owned-resume");
  expect(value(run.args, "--runtime")).toBe("omp");
  // Neither launch typed the POSIX `env … node` form into the PowerShell pane.
  for (const command of commands) expect(command.startsWith("& {\n")).toBe(true);
});

it("resolves a Windows runtime name through PATHEXT to an executable spawn can start, never a script shim", () => {
  const files = new Set(["C:\\npm\\omp.cmd", "C:\\npm\\omp.ps1", "D:\\omp tools\\omp.exe"]);
  const ops = { isExecutable: (file: string) => files.has(file), realpath: (file: string) => file, run: () => { throw new Error("not a shim"); } };
  // Windows names are case-insensitive: the pane's PATH and PATHEXT keep their own spelling.
  const env = { Path: "C:\\npm;D:\\omp tools", PathExt: ".CMD;.PS1;.EXE" };
  expect(resolveRuntimeExecutable("omp", env, ops, "win32")).toEqual({ ok: true, path: "D:\\omp tools\\omp.exe" });
  expect(resolveRuntimeExecutable("omp", { Path: "C:\\npm", PathExt: ".CMD;.EXE" }, ops, "win32").ok).toBe(false);
  expect(resolveRuntimeExecutable("omp", { PATH: "/usr/bin" }, { ...ops, isExecutable: (file: string) => file === "/usr/bin/omp" }, "linux"))
    .toEqual({ ok: true, path: "/usr/bin/omp" });
});

it("gives a Windows OMP child the system process locations and the seat's home as USERPROFILE", () => {
  const source = { PATH: "C:\\bin", SystemRoot: "C:\\Windows", WINDIR: "C:\\Windows", ComSpec: "C:\\Windows\\system32\\cmd.exe",
    PATHEXT: ".EXE", TEMP: "C:\\Temp", TMP: "C:\\Temp", USERPROFILE: "C:\\Users\\operator", APPDATA: "C:\\Users\\operator\\AppData\\Roaming" };
  const seat = { agentDir: "C:\\state\\seat\\agent", sessionsDir: "C:\\state\\seat\\sessions" };
  const omp = buildPiChildEnv(source, { ...seat, runtime: "omp", platform: "win32" });
  expect(omp).toMatchObject({ SystemRoot: "C:\\Windows", WINDIR: "C:\\Windows", ComSpec: "C:\\Windows\\system32\\cmd.exe", PATHEXT: ".EXE",
    TEMP: "C:\\Temp", TMP: "C:\\Temp", HOME: path.dirname(seat.agentDir), USERPROFILE: path.dirname(seat.agentDir) });
  expect(omp).not.toHaveProperty("APPDATA");
  // Elsewhere the OMP child and a Pi child keep their existing environment.
  expect(buildPiChildEnv(source, { ...seat, runtime: "omp", platform: "linux" })).not.toHaveProperty("SystemRoot");
  expect(buildPiChildEnv(source, { ...seat, runtime: "pi", platform: "win32" })).not.toHaveProperty("SystemRoot");
});
