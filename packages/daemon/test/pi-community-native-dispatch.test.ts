import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { PiRuntimeAdapter } from "../src/adapters/pi-runtime-adapter.js";
import { PiCommunityRuntimeAdapter } from "../src/adapters/pi-community-runtime-adapter.js";
import { piSeatPaths } from "../src/adapters/pi-runner-protocol.js";
import { SeatLaunchEnvironment } from "../src/domain/seat-launch-environment.js";
import type { CommunityHarnessPreset } from "../src/domain/community-harness-presets.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { windowsPowerShell } from "../assets/plugins/openrig/hooks/scripts/windows-runtime.cjs";

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

// The pane is psmux's PowerShell: the launch is staged as a script it runs, so the fixture runs it the same way.
it.runIf(process.platform === "win32")("starts a pi-rpc community harness from a native PowerShell pane through the seat launch environment", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-community-native-")); roots.push(root);
  const cwd = path.join(root, "working 用户 & space"), stateRoot = path.join(root, "O’Neil (x86)+, state"), session = "omo@native rig";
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
  const identity: Record<string, string> = { OPENRIG_NODE_ID: "omo-node", OPENRIG_SESSION_NAME: session, OPENRIG_RUNTIME: "omo" };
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
  const launchPath = path.join(root, "daemon path");
  const pi = new PiRuntimeAdapter({ tmux, seatLaunchEnvironment, fsOps: io as never, stateRoot, runnerEntryPath: entry, launchPath, newLaunchId: () => "owned-community", sleep: async () => {} });
  const preset = { name: "omo", command: "omo-fixture", maintainer: "fixture", limits: [], protocol: "pi-rpc", launchResult: false, namesConversation: false,
    resume: true, startupAssisted: false, firstInput: false, passesModel: false, launchWrapper: false, runner: false, path: path.join(root, "omo.yaml") } as CommunityHarnessPreset;
  const adapter = PiCommunityRuntimeAdapter.fromPiAdapter(pi, "omo", preset);

  const launched = await adapter.launchHarness({ nodeId: "omo-node", launchGeneration: "7", tmuxSession: session, cwd, launchPosture: "floor" } as NodeBinding, { name: session });
  expect(launched, JSON.stringify(launched)).toMatchObject({ ok: true, resumeToken: sessionFile });
  const run = JSON.parse(fs.readFileSync(observed, "utf8")) as { node: string; args: string[]; launchPath: string; nodeId: string; runtime: string; generation?: string };
  expect(run.node).toBe(process.execPath);
  expect(run.launchPath).toBe(launchPath);
  // The seat launch environment still gives the runner its OpenRig identity.
  expect(run).toMatchObject({ nodeId: "omo-node", runtime: "omo", generation: "7" });
  expect(run.args[run.args.indexOf("--runtime") + 1]).toBe("omo");
  expect(run.args[run.args.indexOf("--command") + 1]).toBe("omo-fixture");
  // It did not type the POSIX `env … node` form into the PowerShell pane.
  expect(commands).toHaveLength(1);
  expect(commands[0]!.startsWith("& {\n")).toBe(true);
  expect(commands[0]).not.toContain("$openrigStart.FileName = 'env'");

  const binding = { tmuxSession: session, cwd } as NodeBinding;
  paneCommand = "node";
  expect(await adapter.checkReady(binding)).toEqual({ ready: true });
  paneCommand = "PowerShell.EXE";
  expect(await adapter.checkReady(binding)).toMatchObject({ ready: false, code: "runner_exited" });
});
