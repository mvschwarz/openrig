import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PiRuntimeAdapter } from "../src/adapters/pi-runtime-adapter.js";
import { PiResumeAdapter } from "../src/adapters/pi-resume.js";
import { buildPiChildEnv, piSeatPaths } from "../src/adapters/pi-runner-protocol.js";
import { startPiRecoveryServer } from "../src/adapters/pi-recovery-rpc.js";
import { verifyPiRecovery } from "../src/adapters/pi-runtime-recovery.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { resolveWindowsPiCommand, RunnerCore } from "../src/adapters/pi-runner.js";
import { SeatLaunchEnvironment } from "../src/domain/seat-launch-environment.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { windowsPowerShell } from "../assets/plugins/openrig/hooks/scripts/windows-runtime.cjs";

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

// The pane is psmux's PowerShell: the launch is staged as a script it runs, so the fixture runs it the same way.
it.runIf(process.platform === "win32")("starts and resumes the Pi runner from a native PowerShell pane through the seat launch environment", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-native-dispatch-")); roots.push(root);
  const cwd = path.join(root, "working 用户 & space"), stateRoot = path.join(root, "O’Neil (x86)+, state"), session = "pi@native rig";
  fs.mkdirSync(cwd);
  fs.mkdirSync(stateRoot);
  const seat = piSeatPaths(stateRoot, session);
  const sessionFile = path.join(stateRoot, "owned session.jsonl");
  fs.writeFileSync(sessionFile, "owned synthetic history");
  // Stands in for the runner entry: records what it was started with, then reports ready as the runner does.
  const entry = path.join(root, "runner entry.cjs"), observed = path.join(root, "observed.json");
  fs.writeFileSync(entry, `const fs=require('fs'),a=process.argv.slice(2),e=process.env;`
    + `fs.writeFileSync(${JSON.stringify(observed)},JSON.stringify({node:process.execPath,args:a,launchPath:e.OPENRIG_LAUNCH_PATH,nodeId:e.OPENRIG_NODE_ID,runtime:e.OPENRIG_RUNTIME,generation:e.OPENRIG_OCCUPANT_GENERATION}));`
    + `fs.writeFileSync(${JSON.stringify(seat.runnerStatePath)},JSON.stringify({ready:true,updatedAt:new Date().toISOString(),launchId:a[a.indexOf('--launch-id')+1],sessionFile:${JSON.stringify(sessionFile)}}));`);
  const commands: string[] = [];
  let paneCommand = "pwsh.exe";
  const identity: Record<string, string> = { OPENRIG_NODE_ID: "pi-node", OPENRIG_SESSION_NAME: session, OPENRIG_RUNTIME: "pi" };
  const tmux = {
    isNativeWindows: true,
    hasSession: async () => true,
    getSessionEnv: async (_session: string, key: string) => identity[key],
    getPaneCommand: async () => paneCommand,
    capturePaneContent: async () => "",
    sendShellCommand: async (_target: string, command: string) => {
      commands.push(command);
      execFileSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")],
        { encoding: "utf8", windowsHide: true, timeout: 30_000 });
      return { ok: true };
    },
  } as unknown as TmuxAdapter;
  const cli = path.join(root, "rig.js"); fs.writeFileSync(cli, "");
  const seatLaunchEnvironment = new SeatLaunchEnvironment(tmux, { PATH: process.env.PATH ?? "", OPENRIG_HOME: path.join(root, "home") },
    root, cli, undefined, "win32");
  const io = { exists: fs.existsSync, readFile: (file: string) => fs.readFileSync(file, "utf8"), writeFile: (file: string, text: string) => fs.writeFileSync(file, text),
    mkdirp: (dir: string) => { fs.mkdirSync(dir, { recursive: true }); } };
  const model = "anthropic/fixture ' & 用户", launchPath = path.join(root, "daemon path");
  const sleep = async () => {};
  const read = () => JSON.parse(fs.readFileSync(observed, "utf8")) as { node: string; args: string[]; launchPath: string; nodeId: string; runtime: string; generation?: string };
  const value = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

  const adapter = new PiRuntimeAdapter({ tmux, seatLaunchEnvironment, fsOps: io as never, stateRoot, runnerEntryPath: entry, launchPath, newLaunchId: () => "owned-fresh", sleep });
  const fresh = await adapter.launchHarness({ nodeId: "pi-node", launchGeneration: "7", tmuxSession: session, cwd, model, launchPosture: "floor" } as NodeBinding, { name: session });
  expect(fresh, JSON.stringify(fresh)).toMatchObject({ ok: true, resumeToken: sessionFile });
  let run = read();
  expect(run.node).toBe(process.execPath);
  expect(run.launchPath).toBe(launchPath);
  // The seat launch environment still gives the runner its OpenRig identity.
  expect(run).toMatchObject({ nodeId: "pi-node", runtime: "pi", generation: "7" });
  expect(run.args.slice(0, 9)).toEqual(["--session-name", session, "--state-root", stateRoot, "--cwd", cwd, "--launch-id", "owned-fresh", "--no-approve"]);
  expect(run.args).not.toContain("--runtime");
  expect(value(run.args, "--model")).toBe(model);

  const resume = new PiResumeAdapter(tmux, io, { stateRoot, runnerEntryPath: entry },
    { seatLaunchEnvironment, newLaunchId: () => "owned-resume", launchPath, sleep });
  const resumePath = sessionFile.replaceAll("\\", "/");
  expect(resumePath).not.toBe(sessionFile);
  const resumed = await resume.resume(session, "pi_session_file", resumePath, cwd, model, "floor");
  expect(resumed, JSON.stringify(resumed)).toMatchObject({ ok: true });
  run = read();
  expect(run.node).toBe(process.execPath);
  expect(run.nodeId).toBe("pi-node");
  expect(value(run.args, "--session")).toBe(resumePath);
  expect(value(run.args, "--launch-id")).toBe("owned-resume");
  // Neither launch typed the POSIX `env … node` form into the PowerShell pane.
  expect(commands).toHaveLength(2);
  for (const command of commands) {
    expect(command.startsWith("& {\n")).toBe(true);
    expect(command).not.toContain("$openrigStart.FileName = 'env'");
  }
  const resumeLaunch = await adapter.launchHarness({ nodeId: "pi-node", launchGeneration: "7", tmuxSession: session, cwd, model, launchPosture: "floor" } as NodeBinding,
    { name: session, resumeToken: resumePath });
  expect(resumeLaunch, JSON.stringify(resumeLaunch)).toMatchObject({ ok: true, resumeToken: sessionFile });
  expect(value(read().args, "--session")).toBe(resumePath);
  const forkLaunch = await adapter.launchHarness({ nodeId: "pi-node", launchGeneration: "7", tmuxSession: session, cwd, model, launchPosture: "floor" } as NodeBinding,
    { name: session, forkSource: { kind: "native_id", value: resumePath } });
  expect(forkLaunch).toMatchObject({ ok: false, error: expect.stringContaining("reported the parent session file") });
  expect(value(read().args, "--fork")).toBe(resumePath);
  const binding = { tmuxSession: session, cwd } as NodeBinding;
  paneCommand = "node";
  expect(await adapter.checkReady(binding)).toEqual({ ready: true });
  paneCommand = "PowerShell.EXE";
  expect(await adapter.checkReady(binding)).toMatchObject({ ready: false, code: "runner_exited" });
});

it.runIf(process.platform === "win32").each([true, false])("Pi runner posts the requested native history identity only for the same file (%s)", sameFile => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-resume-identity-")); roots.push(root);
  const original = path.join(root, "original.jsonl");
  const different = path.join(root, "different.jsonl");
  fs.writeFileSync(original, "original fixture history");
  fs.writeFileSync(different, "different fixture history");

  const reported = sameFile ? original.replaceAll("\\", "/") : different;
  const postActivity = vi.fn();
  const runner = new RunnerCore({
    sendRpc() {}, mirrorLine() {}, mirrorAppend() {}, writeSidecar() {},
    now: () => new Date().toISOString(), postActivity, sessionFileExists: (file) => fs.existsSync(file),
  }, { sessionName: "pi@native", nodeId: "owned" }, { requestedSessionFile: original });
  runner.handlePiLine(JSON.stringify({
    type: "response", id: "pi-runner-get-state", data: { sessionId: "owned", sessionFile: reported },
  }));

  const identities = postActivity.mock.calls.map(([payload]) => payload).filter(payload => payload.eventFamily === "session_identity");
  expect(identities).toEqual(sameFile ? [expect.objectContaining({ sessionFile: reported })] : []);
});

it.runIf(process.platform === "win32")("proves a native Pi recovery through pane lineage, the daemon's Node and a loopback RPC", async () => {
  const db = createFullTestDb();
  const sessionRegistry = new SessionRegistry(db);
  const rigs = new RigRepository(db);
  const node = rigs.addNode(rigs.createRig("native-recovery").id, "worker", { runtime: "pi" });
  const sessionName = "worker@native-recovery";
  sessionRegistry.registerSession(node.id, sessionName);
  const stateRoot = path.resolve("native-state");
  const entryPath = path.join(stateRoot, "pi-runner.js");
  const sessionFile = path.join(stateRoot, "history.jsonl");
  const launchId = "native-recovery-fixture";
  const startedAt = new Date().toISOString();
  const server = await startPiRecoveryServer(launchId, async requested => ({ ok: true, sessionFile: requested, sessionId: "fixture-session" }));
  const tmux = { isNativeWindows: true, listPanes: async () => [{ id: "%1" }], getPanePid: async () => 10 } as unknown as TmuxAdapter;
  try {
    let runner = process.execPath;
    // Windows has no POSIX foreground group: the runner row carries none, as the native process table gives it.
    const input = { db, sessionRegistry, tmux, nodeId: node.id, sessionName, expectedResumeToken: sessionFile,
      resumeType: "pi_session_file", rotation: null, assertCurrent: () => true,
      listProcesses: () => [
        { pid: 10, ppid: 1, command: "powershell.exe", startedAt, platform: "win32" as const },
        { pid: 20, ppid: 10, command: "node.exe", startedAt, platform: "win32" as const,
          argv: [runner, entryPath, "--session-name", sessionName, "--state-root", stateRoot, "--launch-id", launchId, "--no-approve"] },
        { pid: 30, ppid: 20, command: "node.exe", startedAt, platform: "win32" as const },
      ] };
    const adapter = { runtime: "pi" as const, stateRoot, entryPath,
      readState: () => ({ ready: true, updatedAt: startedAt, sessionFile, launchId, recovery: { port: server.port, pid: 20, childPid: 30 } }) };
    expect(await verifyPiRecovery(input, adapter)).toMatchObject({ ok: true, evidence: { fgProcess: "pi", runner: { rpcConfirmed: true, identityConfirmed: true } } });
    // Another Node is not this daemon's runner.
    runner = path.join(stateRoot, "node.exe");
    expect(await verifyPiRecovery(input, adapter)).toMatchObject({ ok: false, code: "runner_identity_mismatch" });
  } finally {
    await server.close();
    db.close();
  }
});

it.runIf(process.platform === "win32")("resolves npm's pi.cmd to its Node and declared entry, which spawn can start without a shell", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-native-resolve-")); roots.push(root);
  const npm = path.join(root, "npm global");
  const pkg = path.join(npm, "node_modules", "@earendil-works", "pi-coding-agent");
  fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", bin: { pi: "dist/cli.js" } }));
  fs.writeFileSync(path.join(pkg, "dist", "cli.js"), `
    if (process.argv.includes("--version")) { console.error("0.73.1"); process.exit(0); }
    console.error("Error: Unknown options: --name, --no-approve");
    process.exit(1);
  `);
  // npm's own launcher text, as `npm install -g` writes it.
  fs.writeFileSync(path.join(npm, "pi.cmd"), `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\n`
    + `IF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\n`
    + `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js" %*\r\n`);
  fs.writeFileSync(path.join(npm, "pi"), "#!/bin/sh\n");
  const env = { Path: `${npm};${path.dirname(process.execPath)}`, PathExt: ".COM;.EXE;.BAT;.CMD" };
  expect(resolveWindowsPiCommand("pi", env, root)).toEqual({ ok: true, path: fs.realpathSync.native(process.execPath),
    prefix: [fs.realpathSync.native(path.join(pkg, "dist", "cli.js"))] });
  expect(resolveWindowsPiCommand("pi", { Path: path.join(root, "nowhere"), PathExt: ".EXE;.CMD" }, root)).toMatchObject({ ok: false });
  // An older npm-installed Pi must report its own version, not the Node host's.
  const runner = fileURLToPath(new URL("../src/adapters/pi-runner.ts", import.meta.url));
  const result = spawnSync(process.execPath, ["--import", "tsx", runner, "--session-name", "fixture",
    "--state-root", path.join(root, "state"), "--cwd", root, "--launch-id", "fixture", "--no-approve"], {
    env: { ...env, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root, OPENRIG_HOME: path.join(root, "home") },
    encoding: "utf8", timeout: 10000,
  });
  expect(result.stdout + result.stderr).toContain("0.73.1");
  // A batch file is not a launcher the resolver starts.
  fs.writeFileSync(path.join(npm, "pi.bat"), "@echo off\r\n");
  expect(resolveWindowsPiCommand("pi", { Path: npm, PathExt: ".BAT;.CMD" }, root)).toMatchObject({ ok: false });
});

it("gives a Windows Pi child the system process locations and the operator's USERPROFILE, as HOME on POSIX", () => {
  const source = { PATH: "C:\\bin", SystemRoot: "C:\\Windows", WINDIR: "C:\\Windows", ComSpec: "C:\\Windows\\system32\\cmd.exe",
    PATHEXT: ".EXE", TEMP: "C:\\Temp", TMP: "C:\\Temp", USERPROFILE: "C:\\Users\\operator", APPDATA: "C:\\Users\\operator\\AppData\\Roaming" };
  const seat = { agentDir: "C:\\state\\seat\\agent", sessionsDir: "C:\\state\\seat\\sessions" };
  const pi = buildPiChildEnv(source, { ...seat, runtime: "pi", platform: "win32" });
  expect(pi).toMatchObject({ SystemRoot: "C:\\Windows", WINDIR: "C:\\Windows", ComSpec: "C:\\Windows\\system32\\cmd.exe", PATHEXT: ".EXE",
    TEMP: "C:\\Temp", TMP: "C:\\Temp", USERPROFILE: "C:\\Users\\operator", PI_CODING_AGENT_DIR: seat.agentDir });
  expect(pi).not.toHaveProperty("APPDATA");
  expect(buildPiChildEnv(source, { ...seat, runtime: "pi", platform: "linux" })).not.toHaveProperty("SystemRoot");
  expect(buildPiChildEnv(source, { ...seat, runtime: "pi", platform: "linux" })).not.toHaveProperty("USERPROFILE");
});
