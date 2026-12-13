import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { powershellQuote } from "../src/adapters/windows-launch.js";
import { OmpSeatLauncher, paneDescendants, paneShellState } from "../src/adapters/omp-seat-launch.js";
import { OmpTuiResumeAdapter } from "../src/adapters/omp-tui-resume.js";
import { ompSeatPaths } from "../src/adapters/omp-seat-protocol.js";
import { SeatLaunchEnvironment } from "../src/domain/seat-launch-environment.js";
import { listNativeProcessesOrThrow } from "../src/domain/native-process-lineage.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { windowsPowerShell } from "../assets/plugins/openrig/hooks/scripts/windows-runtime.cjs";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

interface Observed { node: string; args: string[]; cwd: string; env: Record<string, string> }

// psmux's pane is PowerShell: the launch is staged as a script it runs, so the fixture runs it the same way, with the
// pane's own environment. `omp` is a global npm entry, which the launch must start through its Node entry.
describe.runIf(process.platform === "win32")("native Windows omp-tui launch", () => {
  // Each launch runs a real PowerShell process. Allow its full timeout plus
  // fixture setup and cleanup on hosted Windows runners.
  const shellTimeoutMs = 60_000;
  const fixtureOverheadMs = 15_000;
  function fixture(exitBeforeReady = false) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-tui-native-")); roots.push(root);
    const npm = path.join(root, "npm prefix"), pkg = path.join(npm, "node_modules", "omp-fixture");
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(npm, "omp.cmd"), `@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\omp-fixture\\cli.js" %*\r\n`);
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "omp-fixture", bin: { omp: "cli.js" } }));
    const observed = path.join(root, "observed.json");
    // Stands in for OMP with the seat extension loaded: records how it was started, then writes the sidecar as the extension does.
    fs.writeFileSync(path.join(pkg, "cli.js"), `const fs=require('fs'),a=process.argv.slice(2);`
      + `fs.writeFileSync(${JSON.stringify(observed)},JSON.stringify({node:process.execPath,args:a,cwd:process.cwd(),env:process.env}));`
      + (exitBeforeReady ? "process.exit(3);" : `const s=a.includes('--session')?a[a.indexOf('--session')+1]:require('path').join(process.env.PI_CODING_AGENT_SESSION_DIR,'fresh.jsonl');`
        + `fs.writeFileSync(process.env.OPENRIG_OMP_SEAT_STATE,JSON.stringify({ready:true,updatedAt:new Date().toISOString(),launchId:process.env.OPENRIG_OMP_LAUNCH_ID,sessionFile:s,pid:process.pid}));`));
    const cwd = path.join(root, "work '用户 & space"), stateRoot = path.join(root, "O’Neil (x86)+, state"), session = "omp@native rig";
    fs.mkdirSync(cwd);
    const cli = path.join(root, "rig.js"); fs.writeFileSync(cli, "");
    const system = process.env.SystemRoot ?? "C:\\Windows";
    const searchPath = [npm, path.dirname(process.execPath), path.join(system, "System32")].join(";");
    const identity: Record<string, string> = { OPENRIG_NODE_ID: "node-1", OPENRIG_SESSION_NAME: session, OPENRIG_RUNTIME: "omp-tui", OPENRIG_OCCUPANT_GENERATION: "gen-1" };
    // The pane's environment holds things no OMP seat may see.
    const paneEnv: Record<string, string> = {
      SystemRoot: system, PATHEXT: ".COM;.EXE;.BAT;.CMD", PATH: searchPath, TEMP: os.tmpdir(), TMP: os.tmpdir(),
      HOME: "C:\\unrelated", USERPROFILE: "C:\\unrelated", ANTHROPIC_API_KEY: "fixture-key", OPENAI_API_KEY: "other-key",
      OPENRIG_ACTIVITY_HOOK_TOKEN: "private-hook", UNRELATED_SECRET: "private", OPENRIG_NODE_ID: "stale-node",
    };
    let paneCommand = "pwsh.exe";
    const commands: string[] = [];
    const tmux = {
      isNativeWindows: true,
      getSessionEnv: async (_session: string, key: string) => identity[key],
      getPaneCommand: async () => paneCommand,
      getPanePid: async () => 4242,
      capturePaneContent: async () => "",
      sendShellCommand: async (_target: string, command: string) => {
        commands.push(command);
        // Like psmux, pass the pane a short invocation of a staged UTF-8 script.
        const script = path.join(root, `launch-${commands.length}.ps1`);
        fs.writeFileSync(script, command);
        const shell = spawnSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command",
          `& ([scriptblock]::Create([IO.File]::ReadAllText(${powershellQuote(script)})))`],
          { encoding: "utf8", windowsHide: true, timeout: shellTimeoutMs, env: paneEnv });
        // A nonzero exit can be intentional. A missing or timed-out shell cannot.
        if (shell.error) throw shell.error;
        if (shell.status !== 0 && !exitBeforeReady) throw new Error(`PowerShell exited ${shell.status}: ${shell.stderr}`);
        paneCommand = "pwsh.exe";
        return { ok: true };
      },
    } as unknown as TmuxAdapter;
    const launchEnvironment = new SeatLaunchEnvironment(tmux, { PATH: searchPath, PATHEXT: ".COM;.EXE;.BAT;.CMD", OPENRIG_HOME: path.join(root, "home") }, root, cli, undefined, "win32");
    const launcher = new OmpSeatLauncher({
      tmux, stateRoot, seatExtensionPath: path.join(root, "openrig seat.js"), seatLaunchEnvironment: launchEnvironment,
      fsOps: { exists: fs.existsSync, readFile: (file) => fs.readFileSync(file, "utf8"), writeFile: (file, text) => fs.writeFileSync(file, text),
        mkdirp: (dir) => { fs.mkdirSync(dir, { recursive: true }); } },
      // Time passes only while the launcher sleeps.
      ...(() => { let now = 0; return { monotonicMs: () => now, sleep: async (ms: number) => { now += ms; } }; })(),
      // The staged script ran to its end, so nothing is alive under the pane's PowerShell.
      listProcesses: async () => [],
    });
    const read = () => JSON.parse(fs.readFileSync(observed, "utf8")) as Observed;
    return { root, cwd, session, stateRoot, launcher, read, commands };
  }

  it("starts and resumes OMP with literal argv, the seat home and only the permitted environment", async () => {
    const { cwd, session, stateRoot, launcher, read, commands } = fixture();
    const paths = ompSeatPaths(stateRoot, session);
    const model = "anthropic/fixture";

    const fresh = await launcher.launch({ sessionName: session, cwd, model, effort: "high", launchPosture: "floor", nodeId: "node-1", generation: "gen-1" });
    expect(fresh, JSON.stringify(fresh)).toMatchObject({ ok: true, state: { sessionFile: path.join(paths.sessionsDir, "fresh.jsonl") } });
    expect(commands[0]).not.toContain("/bin/sh");
    let run = read();
    expect(run.node.toLowerCase()).toBe(fs.realpathSync.native(process.execPath).toLowerCase());
    expect(run.cwd).toBe(cwd);
    expect(run.args).toEqual(["--cwd", cwd, "--session-dir", paths.sessionsDir, "--approval-mode", "always-ask", "--config", paths.launchConfigPath,
      "-e", path.join(path.dirname(cwd), "openrig seat.js"), "--model", model, "--thinking", "high"]);
    expect(run.env).toMatchObject({
      HOME: paths.seatRoot, USERPROFILE: paths.seatRoot, PI_CODING_AGENT_DIR: paths.agentDir, PI_CODING_AGENT_SESSION_DIR: paths.sessionsDir,
      OMP_SKIP_SETUP: "1", OPENRIG_RUNTIME: "omp-tui", OPENRIG_NODE_ID: "node-1", OPENRIG_SESSION_NAME: session, OPENRIG_OCCUPANT_GENERATION: "gen-1",
      OPENRIG_OMP_SESSION_SOURCE: "startup", ANTHROPIC_API_KEY: "fixture-key", SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
    });
    for (const key of ["OPENAI_API_KEY", "OPENRIG_ACTIVITY_HOOK_TOKEN", "UNRELATED_SECRET"]) expect(run.env).not.toHaveProperty(key);
    // The paired rig comes first; OMP's tools keep the pane's own PATH after it.
    const childPath = Object.entries(run.env).find(([key]) => key.toUpperCase() === "PATH")![1].split(";");
    expect(fs.existsSync(path.join(childPath[0]!, "rig.ps1"))).toBe(true);
    expect(childPath.slice(1)[0]).toContain("npm prefix");

    const resume = new OmpTuiResumeAdapter(launcher, fs.existsSync);
    const sessionFile = path.join(paths.sessionsDir, "fresh.jsonl");
    fs.writeFileSync(sessionFile, "{}\n");
    expect(await resume.resume(session, "omp_tui_session_file", sessionFile, cwd, model, "full_bypass")).toMatchObject({ ok: true });
    run = read();
    expect(run.args.slice(-2)).toEqual(["--session", sessionFile]);
    expect(run.args[run.args.indexOf("--approval-mode") + 1]).toBe("yolo");
    expect(run.env.OPENRIG_OMP_SESSION_SOURCE).toBe("resume");
  }, 2 * shellTimeoutMs + fixtureOverheadMs);

  it("reports an OMP that exits before ready once psmux shows the PowerShell pane again", async () => {
    const { cwd, session, launcher, read } = fixture(true);
    const outcome = await launcher.launch({ sessionName: session, cwd, launchPosture: "floor", nodeId: "node-1" });
    expect(outcome).toMatchObject({ ok: false, reason: "exited" });
    expect(read().node.toLowerCase()).toBe(fs.realpathSync.native(process.execPath).toLowerCase());
  }, shellTimeoutMs + fixtureOverheadMs);

  // The real Windows process table. Under psmux the pane's own shell is already a process under the pane's process, so
  // "back at the shell" is what lives there beyond what the pane had before the launch. The pane's process here is a
  // Node process without a console; it starts the wrapper (a PowerShell) when told to.
  it("tells a shell-named wrapper that is still starting OMP from a pane that is back at its shell", async () => {
    const powershell = windowsPowerShell();
    const pane = spawn(process.execPath, ["-e",
      "process.stdin.once('data',()=>{require('child_process').spawn(process.argv[1],['-NoProfile','-NonInteractive','-Command','Start-Sleep 120'],{stdio:'ignore'})});setInterval(()=>{},1000)", powershell],
    { stdio: ["pipe", "ignore", "ignore"], windowsHide: true, detached: true });
    try {
      const tmux = { getPaneCommand: async () => "pwsh.exe", getPanePid: async () => pane.pid! } as unknown as TmuxAdapter;
      const poll = async (until: () => Promise<boolean>) => {
        for (let attempt = 0; attempt < 30; attempt++) {
          if (await until()) return true;
          await new Promise(resolve => setTimeout(resolve, 500));
        }
        return false;
      };
      expect(await poll(async () => (await listNativeProcessesOrThrow()).some(row => row.pid === pane.pid))).toBe(true);
      const idle = await paneDescendants(tmux, "%1", listNativeProcessesOrThrow);
      expect(idle).not.toBeNull();
      expect(await paneShellState(tmux, "%1", listNativeProcessesOrThrow, idle)).toBe("returned");
      pane.stdin!.write("go\n");
      let wrapper = 0;
      expect(await poll(async () => { wrapper = [...(await paneDescendants(tmux, "%1", listNativeProcessesOrThrow))!].find(pid => !idle!.has(pid)) ?? 0; return wrapper > 0; })).toBe(true);
      expect(await paneShellState(tmux, "%1", listNativeProcessesOrThrow, idle)).toBe("running");
      process.kill(wrapper);
      expect(await poll(async () => await paneShellState(tmux, "%1", listNativeProcessesOrThrow, idle) === "returned")).toBe(true);
      // A process table that can't be listed is unknown, not a pane that returned to its shell.
      const failing = async (): Promise<never> => { throw new Error("process listing failed"); };
      expect(await paneShellState(tmux, "%1", failing, idle)).toBe("unknown");
    } finally {
      execFileSync("taskkill", ["/PID", String(pane.pid), "/T", "/F"], { stdio: "ignore" });
    }
  }, 90_000);
});
