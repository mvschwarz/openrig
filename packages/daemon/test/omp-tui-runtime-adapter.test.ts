import { memoryProjectionFiles } from "./helpers/omp-files.js";
import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import * as realFs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { OmpTuiRuntimeAdapter } from "../src/adapters/omp-tui-runtime-adapter.js";
import { OmpTuiResumeAdapter } from "../src/adapters/omp-tui-resume.js";
import { OmpSeatLauncher } from "../src/adapters/omp-seat-launch.js";
import { buildPendingOmpSeatState } from "../src/adapters/omp-seat-protocol.js";
import { ompSeatPaths, OMP_ENV_BASELINE_VARS } from "../src/adapters/omp-seat-protocol.js";
import { SEAT_ENV_KEYS_VAR, SEAT_PROXY_CA_ENV_VARS } from "../src/domain/seat-env.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { ProjectionEntry, ProjectionPlan } from "../src/domain/projection-planner.js";

// OMP runs natively in the pane. These tests model the pane and the seat extension: a sent launch command stands
// for OMP starting, and `omp` (below) decides what its extension then writes to the seat sidecar.

const stateRoot = "/openrig/state/omp";
const seat = "omp-worker@rig";
const paths = ompSeatPaths(stateRoot, seat);
const parentFile = "/openrig/state/omp/parent/sessions/parent.jsonl";
const currentFile = `${paths.sessionsDir}/current.jsonl`;
const extension = "/daemon/assets/omp/openrig-seat.js";

type Omp = (launchId: string, command: string) => Record<string, unknown> | null;

/** Time that passes only while the launcher sleeps, so a launch that waits out its limit does so at once. */
const virtualTime = () => {
  let now = 0;
  return { monotonicMs: () => now, sleep: async (ms: number) => { now += ms; }, spend: (ms: number) => { now += ms; } };
};

function fakeSeat(files: Record<string, string>, omp: Omp = (launchId) => ({ ready: true, launchId, sessionFile: currentFile, auth: "ok", updatedAt: "t" }), time = virtualTime()) {
  const fs = {
    ...memoryProjectionFiles(files),
    copyFile: (source: string, dest: string) => { files[dest] = files[source]!; },
    readFile: (path: string) => {
      if (!(path in files)) throw Object.assign(new Error(`No such file: ${path}`), { code: "ENOENT" });
      return files[path]!;
    },
    writeFile: (path: string, content: string) => { files[path] = content; },
    exists: (path: string) => path in files || Object.keys(files).some((file) => file.startsWith(`${path}/`)),
    mkdirp: () => {},
    listFiles: (dir: string) => {
      const found = Object.keys(files).filter((file) => file.startsWith(`${dir}/`)).map((file) => file.slice(dir.length + 1));
      if (found.length === 0 && dir in files) throw new Error("ENOTDIR");
      return found;
    },
  };
  let paneCommand = "zsh";
  // The pane's process (101) has OMP (102) under it; a test that kills OMP empties the table.
  let processes: Array<{ pid: number; ppid: number; command: string; startedAt?: string }> = [{ pid: 102, ppid: 101, command: "omp", startedAt: "2026-11-10T00:00:00Z" }];
  const tmux = {
    sendShellCommand: vi.fn(async (_session: string, command: string) => {
      const launchId = /OPENRIG_OMP_LAUNCH_ID=([^' ]+)/.exec(command)?.[1] ?? "";
      const written = omp(launchId, command);
      if (written) { files[paths.statePath] = JSON.stringify({ ...written, pid: 102, updatedAt: "2026-11-11T00:00:00Z" }); paneCommand = "omp"; }
      else processes = []; // OMP did not load the extension: it exited and left the pane at its shell.
      return { ok: true };
    }),
    sendText: vi.fn(async () => ({ ok: true })),
    sendKeys: vi.fn(async () => ({ ok: true })),
    getPanePid: vi.fn(async (_target?: string): Promise<number | null> => 101),
    hasSession: vi.fn(async () => true),
    getPaneCommand: vi.fn(async (_target?: string) => paneCommand),
    capturePaneContent: vi.fn(async () => ""),
  };
  const listProcesses = vi.fn(async () => processes);
  const launcher = new OmpSeatLauncher({
    tmux: tmux as unknown as TmuxAdapter, fsOps: fs, stateRoot, seatExtensionPath: extension, monotonicMs: time.monotonicMs, sleep: time.sleep,
    newLaunchId: () => "attempt-1", now: () => "2026-11-11T00:00:00.000Z", listProcesses,
  });
  const boundPaneForSession = vi.fn((_session: string): string | null => null);
  const adapter = new OmpTuiRuntimeAdapter({ tmux: tmux as unknown as TmuxAdapter, fsOps: fs, launcher, sleep: async () => {},
    listProcesses, boundPaneForSession });
  const sent = () => vi.mocked(tmux.sendShellCommand).mock.calls[0]?.[1] ?? "";
  return { fs, tmux, launcher, adapter, sent, listProcesses, boundPaneForSession, time, setPaneCommand: (command: string) => { paneCommand = command; },
    setProcesses: (rows: typeof processes) => { processes = rows; } };
}

const binding = (extra: Record<string, unknown> = {}) => ({ tmuxSession: seat, cwd: "/work", model: "openrouter/example", launchPosture: "floor", ...extra }) as never;

describe("OMP launches natively", () => {
  it("leaves the existing launch state intact when dispatch loses the seat", async () => {
    const files = { [paths.statePath]: "previous launch" };
    const { adapter, tmux } = fakeSeat(files);
    const result = await adapter.launchHarness(binding(), { name: seat, beforeNativeDispatch: () => false });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("changed before dispatch") });
    expect(tmux.sendShellCommand).not.toHaveBeenCalled();
    expect(files[paths.statePath]).toBe("previous launch");
  });

  describe("the startup limit", () => {
    const wrapper = { pid: 103, ppid: 101, command: "pwsh", startedAt: "2026-11-10T00:00:00Z" };
    // A shell-named wrapper that never brings OMP up: the sidecar stays pending while the wrapper lives.
    const stalled = (...extra: [] | [ReturnType<typeof virtualTime>]) => {
      const seatUnderTest = fakeSeat({}, () => null, ...extra);
      seatUnderTest.setPaneCommand("pwsh.exe");
      seatUnderTest.tmux.sendShellCommand.mockImplementation(async () => { seatUnderTest.setProcesses([wrapper]); return { ok: true }; });
      return seatUnderTest;
    };

    it("counts the time spent reading the pane's processes, and reads a failed read as unknown, not exited", async () => {
      const slow = stalled();
      // The read before the launch is quick; every later one takes 6 seconds and fails.
      slow.listProcesses.mockResolvedValueOnce([]).mockImplementation(async () => { slow.time.spend(6_000); throw new Error("process listing failed"); });
      expect(await slow.adapter.launchHarness(binding(), { name: seat })).toMatchObject({ ok: false, error: expect.stringContaining("timed out") });
      // Counting only its sleeps, the launch would have read the table every second for the whole 20 seconds.
      expect(slow.listProcesses.mock.calls.length).toBeLessThanOrEqual(4);
      expect(slow.time.monotonicMs()).toBeLessThan(20_000 + 6_000);
    });

    it("accepts readiness reported during the final process read", async () => {
      const files: Record<string, string> = {};
      const { launcher, setPaneCommand, listProcesses, time } = fakeSeat(files, () => null);
      setPaneCommand("pwsh.exe");
      listProcesses.mockResolvedValueOnce([]).mockImplementation(async () => {
        time.spend(20_000 - time.monotonicMs());
        files[paths.statePath] = JSON.stringify({
          ready: true, launchId: "attempt-1", pid: 102, sessionFile: currentFile, auth: "ok", updatedAt: "2026-11-11T00:00:00Z",
        });
        return [wrapper];
      });
      expect(await launcher.launch({ sessionName: seat, cwd: "/work", model: "anthropic/claude-example" })).toMatchObject({ ok: true });
      expect(time.monotonicMs()).toBe(20_000);
    });

    it("stops a process read that is still running when the limit is reached", async () => {
      vi.useFakeTimers();
      try {
        const hung = stalled();
        const never = vi.fn().mockResolvedValueOnce([]).mockImplementation(() => new Promise(() => {}));
        const launcher = new OmpSeatLauncher({
          tmux: hung.tmux as unknown as TmuxAdapter, fsOps: hung.fs, stateRoot, seatExtensionPath: extension,
          newLaunchId: () => "attempt-1", now: () => "2026-11-11T00:00:00.000Z", monotonicMs: () => Date.now(), listProcesses: never as never,
        });
        const launching = launcher.launch({ sessionName: seat, cwd: "/work", model: "anthropic/claude-example" });
        await vi.advanceTimersByTimeAsync(20_000);
        expect(await launching).toMatchObject({ ok: false, reason: "timeout" });
        expect(never).toHaveBeenCalledTimes(2);
      } finally { vi.useRealTimers(); }
    });
  });

  describe("when the launch selection changes", () => {
    it("sends nothing when it changes while the pane's processes are being read", async () => {
      const files = { [paths.statePath]: "previous launch" };
      const { adapter, tmux, listProcesses } = fakeSeat(files);
      let selected = true;
      let release!: () => void;
      const read = new Promise<void>(resolve => { release = resolve; });
      listProcesses.mockImplementationOnce(async () => { await read; return []; });
      const launching = adapter.launchHarness(binding(), { name: seat, beforeNativeDispatch: () => selected });
      await vi.waitFor(() => expect(listProcesses).toHaveBeenCalled());
      selected = false;
      release();
      expect(await launching).toMatchObject({ ok: false, error: expect.stringContaining("changed before dispatch") });
      expect(tmux.sendShellCommand).not.toHaveBeenCalled();
      expect(files[paths.statePath]).toBe("previous launch");
    });

    it("stops the command at the terminal input when it changes after the last check", async () => {
      const { adapter, tmux } = fakeSeat({});
      let selected = true;
      // The terminal checks before it types, as TmuxAdapter does; a throw there is a failed send.
      tmux.sendShellCommand.mockImplementationOnce(async (_session: string, _command: string, beforeInput?: () => void) => {
        selected = false;
        try { beforeInput?.(); } catch (error) { return { ok: false, message: (error as Error).message } as never; }
        return { ok: true };
      });
      const result = await adapter.launchHarness(binding(), { name: seat, beforeNativeDispatch: () => selected });
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining("selection changed before input") });
    });
  });

  it("types omp itself, with the seat's own home and the seat extension, and never a runner", async () => {
    const { adapter, sent, tmux } = fakeSeat({});
    await adapter.launchHarness(binding({ effort: "high" }), { name: seat });
    const command = sent();
    expect(command).not.toContain("pi-runner");
    expect(command).not.toContain("'--mode'");
    expect(command).toContain(`'HOME=${paths.seatRoot}'`);
    expect(command).toContain(`'PI_CODING_AGENT_DIR=${paths.agentDir}'`);
    expect(command).toContain("'OMP_SKIP_SETUP=1'");
    expect(command).toContain(`'omp' '--cwd' '/work' '--session-dir' '${paths.sessionsDir}' '--approval-mode' 'always-ask' '--config' '${paths.launchConfigPath}' '-e' '${extension}' '--model' 'openrouter/example' '--thinking' 'high'`);
    // Staged and exec'd by /bin/sh whatever the pane's shell is, so the forwarded-name expansions are always POSIX.
    expect(vi.mocked(tmux.sendShellCommand).mock.calls[0]?.[3]).toEqual({ execInScript: true });
  });

  it.each(["constructor", "__proto__", "toString"])("launches a provider named %s without forwarding another provider's environment", async provider => {
    const { adapter, sent } = fakeSeat({});
    await adapter.launchHarness(binding({ model: provider + "/model" }), { name: seat });
    expect(sent()).toContain(provider + "/model");
    expect(sent()).not.toContain("ANTHROPIC_API_KEY");
  });

  it("forwards only named variables, by reference: the declared provider's key crosses, another provider's doesn't", async () => {
    const { adapter, sent } = fakeSeat({});
    await adapter.launchHarness(binding({ model: "anthropic/claude-example" }), { name: seat });
    const command = sent();
    expect(command).toContain('${ANTHROPIC_API_KEY+"ANTHROPIC_API_KEY=$ANTHROPIC_API_KEY"}');
    expect(command).toContain('${ANTHROPIC_BASE_URL+"ANTHROPIC_BASE_URL=$ANTHROPIC_BASE_URL"}');
    expect(command).toContain('${OPENRIG_SESSION_NAME+"OPENRIG_SESSION_NAME=$OPENRIG_SESSION_NAME"}');
    expect(command).not.toContain("OPENROUTER_API_KEY");
    // The install-wide hook token never enters OMP's environment: OMP hands that environment to its shell tools.
    expect(command).not.toContain("OPENRIG_ACTIVITY_HOOK_TOKEN");
    expect(command).toContain("exec /usr/bin/env -i ");
    for (const name of SEAT_PROXY_CA_ENV_VARS) {
      expect(OMP_ENV_BASELINE_VARS).toContain(name);
      expect(command).toContain(`\${${name}+"${name}=$${name}"}`);
    }
  });

  it("forwards declared rig/member env and session one-off keys by name while blocking reserved or fixed keys", async () => {
    const { tmux, fs } = fakeSeat({ [currentFile]: "session" });
    const getSessionEnv = vi.fn(async (_session: string, key: string) =>
      key === SEAT_ENV_KEYS_VAR ? "ONE_OFF_VAR,OPENRIG_ACTIVITY_HOOK_TOKEN,HOME,bad-key" : undefined);
    Object.assign(tmux, { getSessionEnv });
    const launcher = new OmpSeatLauncher({
      tmux: tmux as unknown as TmuxAdapter, fsOps: fs, stateRoot, seatExtensionPath: extension, ...virtualTime(),
      newLaunchId: () => "attempt-1", now: () => "2026-11-11T00:00:00.000Z",
      seatEnvKeys: () => ["RIG_VAR", "PI_CODING_AGENT_DIR", "OMP_SKIP_SETUP", "OPENRIG_RUN_ID"],
    });
    const outcome = await launcher.launch({ sessionName: seat, nodeId: "node-1", cwd: "/work", model: "anthropic/claude-example" });
    expect(outcome.ok).toBe(true);
    expect(getSessionEnv).toHaveBeenCalledWith(seat, SEAT_ENV_KEYS_VAR);
    const command = vi.mocked(tmux.sendShellCommand).mock.calls[0]?.[1] ?? "";
    expect(command).toContain('${RIG_VAR+"RIG_VAR=$RIG_VAR"}');
    expect(command).toContain('${ONE_OFF_VAR+"ONE_OFF_VAR=$ONE_OFF_VAR"}');
    for (const blocked of ["HOME", "PI_CODING_AGENT_DIR", "OMP_SKIP_SETUP", "OPENRIG_ACTIVITY_HOOK_TOKEN", "OPENRIG_RUN_ID", "bad-key"]) {
      expect(command).not.toContain(`\${${blocked}+`);
    }
  });

  it("still forwards stored seat env keys when tmux session env cannot be read", async () => {
    const { tmux, fs } = fakeSeat({ [currentFile]: "session" });
    Object.assign(tmux, { getSessionEnv: vi.fn(async () => { throw new Error("session unreadable"); }) });
    const launcher = new OmpSeatLauncher({
      tmux: tmux as unknown as TmuxAdapter, fsOps: fs, stateRoot, seatExtensionPath: extension, ...virtualTime(),
      newLaunchId: () => "attempt-1", now: () => "2026-11-11T00:00:00.000Z",
      seatEnvKeys: () => ["RIG_ONLY_VAR"],
    });
    const outcome = await launcher.launch({ sessionName: seat, nodeId: "node-1", cwd: "/work", model: "anthropic/claude-example" });
    expect(outcome.ok).toBe(true);
    const command = vi.mocked(tmux.sendShellCommand).mock.calls[0]?.[1] ?? "";
    expect(command).toContain('${RIG_ONLY_VAR+"RIG_ONLY_VAR=$RIG_ONLY_VAR"}');
  });

  it("writes this launch's settings overlay and scopes the sidecar to the attempt before typing", async () => {
    const order: string[] = [];
    const { adapter, fs, tmux } = fakeSeat({});
    const write = fs.writeFile;
    fs.writeFile = (path, content) => { order.push(path); write(path, content); };
    vi.mocked(tmux.sendShellCommand).mockImplementationOnce(async () => { order.push("typed"); return { ok: false, message: "pane busy" } as never; });
    const result = await adapter.launchHarness(binding(), { name: seat });
    expect(result).toMatchObject({ ok: false, error: "Failed to send launch command: pane busy" });
    expect(order).toEqual([paths.launchConfigPath, paths.statePath, "typed"]);
    expect(fs.readFile(paths.launchConfigPath)).toContain("setupWizard: false");
    expect(JSON.parse(fs.readFile(paths.statePath))).toEqual({ ready: false, launchId: "attempt-1", updatedAt: "2026-11-11T00:00:00.000Z" });
  });

  it("ignores a ready sidecar left by an earlier OMP process", async () => {
    const stale = JSON.stringify({ ready: true, launchId: "older-attempt", sessionFile: currentFile, updatedAt: "t" });
    // This launch's OMP never reports: only the stale record's id would say ready.
    const { adapter, tmux, fs } = fakeSeat({ [paths.statePath]: stale, [currentFile]: "history" }, () => null);
    vi.mocked(tmux.sendShellCommand).mockImplementationOnce(async () => { fs.writeFile(paths.statePath, stale); return { ok: true }; });
    const result = await adapter.launchHarness(binding(), { name: seat });
    expect(result).toMatchObject({ ok: false, recovery: "attention_required" });
  });

  it.each([["full_bypass", "yolo"], [undefined, "always-ask"]])("maps posture %s to %s and reports what it applied", async (launchPosture, approvalMode) => {
    const { adapter, sent } = fakeSeat({ [currentFile]: "session" });
    const result = await adapter.launchHarness(binding({ launchPosture }), { name: seat });
    expect(result).toMatchObject({ ok: true, appliedLaunch: { runtime: "omp-tui", axis: "permission", state: "observed", value: approvalMode } });
    expect(sent()).toContain(`'--approval-mode' '${approvalMode}'`);
  });

  it("loads managed skill storage on launch", async () => {
    const { adapter, fs, sent } = fakeSeat({ [currentFile]: "session" });
    await adapter.launchHarness(binding({ seatSkillsRoot: "/state/seats/rig/seat/omp/skills" }), { name: seat });
    expect(sent()).toContain("'-e' '/state/seats/rig/seat/omp'");
    expect(fs.readFile(paths.launchConfigPath)).not.toContain("skills:");
  });

  it("refuses a launch_wrapper without environment support and a resume combined with a fork, typing nothing", async () => {
    const { adapter, tmux } = fakeSeat({ [currentFile]: "session" });
    expect(await adapter.launchHarness(binding({ launchWrapper: ["sandbox"] }), { name: seat })).toMatchObject({ ok: false, error: expect.stringMatching(/launch_wrapper/) });
    expect(await adapter.launchHarness(binding(), { name: seat, resumeToken: currentFile, forkSource: { kind: "native_id", value: parentFile } }))
      .toMatchObject({ ok: false, error: expect.stringMatching(/mutually exclusive/) });
    expect(tmux.sendShellCommand).not.toHaveBeenCalled();
  });
});

describe("OMP exact session tokens", () => {
  it("resumes only the OMP token, and returns the same validated session file", async () => {
    const { adapter, sent } = fakeSeat({ [currentFile]: "session" });
    const result = await adapter.launchHarness(binding(), { name: seat, resumeToken: currentFile });
    expect(result).toEqual({ ok: true, resumeToken: currentFile, resumeType: "omp_tui_session_file", appliedLaunch: { runtime: "omp-tui", axis: "permission", state: "observed", value: "always-ask" } });
    expect(sent()).toContain(`'--session' '${currentFile}'`);
  });

  it("fails an exact resume when OMP comes up on a different session file", async () => {
    const requested = `${paths.sessionsDir}/requested.jsonl`;
    const { adapter } = fakeSeat({ [requested]: "history", [currentFile]: "other session" });
    const result = await adapter.launchHarness(binding(), { name: seat, resumeToken: requested });
    expect(result).toMatchObject({ ok: false, recovery: "attention_required", error: expect.stringMatching(/does not report the requested session file/) });
  });

  it("refuses to resume a session file that is gone, without typing, as a missing conversation", async () => {
    const { adapter, tmux } = fakeSeat({});
    const result = await adapter.launchHarness(binding(), { name: seat, resumeToken: currentFile });
    expect(result).toMatchObject({ ok: false, recovery: "retry_fresh", missingConversation: true });
    expect(tmux.sendShellCommand).not.toHaveBeenCalled();
  });

  it("reads OMP's own not-found line when it exits before loading the extension", async () => {
    const { adapter, tmux } = fakeSeat({ [currentFile]: "session" }, () => null);
    vi.mocked(tmux.capturePaneContent).mockResolvedValueOnce("").mockResolvedValue(`Error: Session "${currentFile}" not found.\nRun \`omp --resume\` without an argument to pick from recent sessions.\n$ `);
    const result = await adapter.launchHarness(binding(), { name: seat, resumeToken: currentFile });
    expect(result).toMatchObject({ ok: false, recovery: "retry_fresh", missingConversation: true });
  });

  it.each(["historical", "wrong-file"])("keeps a %s not-found message from authorizing a fresh conversation", async kind => {
    const { adapter, tmux } = fakeSeat({ [currentFile]: "session" }, () => null);
    const line = 'Error: Session "' + (kind === "historical" ? currentFile : parentFile) + '" not found.';
    tmux.capturePaneContent.mockResolvedValueOnce(kind === "historical" ? line : "").mockResolvedValue(line);
    expect(await adapter.launchHarness(binding(), { name: seat, resumeToken: currentFile })).toMatchObject({ ok: false, recovery: "attention_required" });
  });

  it("rejects an ID-form fork that still reports the parent conversation", async () => {
    const { adapter } = fakeSeat({}, launchId => ({ ready: true, launchId, sessionId: "parent-id", sessionFile: currentFile, updatedAt: "t" }));
    expect(await adapter.launchHarness(binding(), { name: seat, forkSource: { kind: "native_id", value: "parent-id" } }))
      .toMatchObject({ ok: false, recovery: "attention_required" });
  });

  it("reports an OMP that exits during startup as needing attention, with the pane's last lines", async () => {
    const { adapter, tmux } = fakeSeat({}, () => null);
    vi.mocked(tmux.capturePaneContent).mockResolvedValue("env: 'omp': No such file or directory\n$ ");
    const result = await adapter.launchHarness(binding(), { name: seat });
    expect(result).toMatchObject({ ok: false, recovery: "attention_required", evidence: expect.stringContaining("No such file or directory") });
  });

  it("forks a parent exact file and captures a distinct child token", async () => {
    const { adapter, sent } = fakeSeat({ [parentFile]: "session", [currentFile]: "forked session" });
    const result = await adapter.launchHarness(binding({ launchPosture: "full_bypass" }), { name: seat, forkSource: { kind: "native_id", value: parentFile } });
    expect(result).toMatchObject({ ok: true, resumeToken: currentFile, resumeType: "omp_tui_session_file", appliedLaunch: { runtime: "omp-tui", axis: "permission", value: "yolo" } });
    expect(sent()).toContain(`'--fork' '${parentFile}'`);
  });

  it("refuses a fork that reports the parent's own file", async () => {
    const { adapter } = fakeSeat({ [parentFile]: "session" }, (launchId) => ({ ready: true, launchId, sessionFile: parentFile, updatedAt: "t" }));
    const result = await adapter.launchHarness(binding(), { name: seat, forkSource: { kind: "native_id", value: parentFile } });
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/parent session file or ID instead of the post-fork child/) });
  });

  it("reports a ready fresh seat without claiming an unwritten resume token", async () => {
    const { adapter, fs } = fakeSeat({});
    const result = await adapter.launchHarness(binding(), { name: seat });
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) throw new Error("launch failed");
    expect(result.resumeToken).toBeUndefined();
    expect(adapter.readSessionFile(seat)).toEqual({ ok: false, reason: "missing_sidecar" });
    fs.writeFile(currentFile, "persisted first turn");
    expect(adapter.readSessionFile(seat)).toEqual({ ok: true, sessionFile: currentFile });
  });

  it("resume adapter refuses Pi tokens and proves the requested file via the sidecar", async () => {
    const { launcher, sent, fs } = fakeSeat({ [currentFile]: "session" });
    const adapter = new OmpTuiResumeAdapter(launcher, (path) => fs.exists(path));
    expect(adapter.canResume("pi_session_file", currentFile)).toBe(false);
    const result = await adapter.resume(seat, "omp_tui_session_file", currentFile, "/work", "openrouter/example", "floor", "high");
    expect(result).toMatchObject({ ok: true, appliedLaunch: { runtime: "omp-tui", axis: "permission", value: "always-ask" } });
    expect(sent()).toContain("'--thinking' 'high'");
    expect(sent()).toContain(`'--session' '${currentFile}'`);
    expect(await adapter.resume(seat, "omp_tui_session_file", `${paths.sessionsDir}/gone.jsonl`, "/work")).toMatchObject({ ok: false, code: "retry_fresh" });
  });
});

describe("OMP readiness", () => {
  it("is ready only while OMP holds the pane", async () => {
    const { adapter, setPaneCommand, setProcesses } = fakeSeat({});
    expect(await adapter.checkReady(binding())).toMatchObject({ ready: false, code: "runner_exited" });
    await adapter.launchHarness(binding(), { name: seat });
    expect(await adapter.checkReady(binding())).toEqual({ ready: true });
    // OMP was killed: its last sidecar still says ready, but the pane is back at the shell.
    setProcesses([]);
    setPaneCommand("-zsh");
    expect(await adapter.checkReady(binding())).toMatchObject({ ready: false, code: "runner_exited" });
  });

  // A `launch_wrapper` such as `pwsh -File wrap.ps1` is the pane's foreground while it starts OMP or runs it as its child.
  describe("a shell-named launch wrapper", () => {
    const wrapper = { pid: 103, ppid: 101, command: "pwsh", startedAt: "2026-11-10T00:00:00Z" };
    const writer = { pid: 102, ppid: 103, command: "omp", startedAt: "2026-11-10T00:00:01Z" };
    const readySidecar = { [paths.statePath]: JSON.stringify({ ready: true, launchId: "launch", auth: "ok", pid: 102, sessionFile: currentFile, updatedAt: "2026-11-11T00:00:00Z" }) };

    it("reads ready while its OMP writer is verified in the pane", async () => {
      const { adapter, setPaneCommand, setProcesses } = fakeSeat({ ...readySidecar });
      setPaneCommand("pwsh.exe");
      setProcesses([wrapper, writer]);
      expect(await adapter.checkReady(binding())).toEqual({ ready: true });
    });

    it.each(["pwsh.exe", "cmd"])("reads exited once %s is the pane's foreground and the OMP writer is gone", async command => {
      const { adapter, setPaneCommand, setProcesses } = fakeSeat({ ...readySidecar });
      setPaneCommand(command);
      setProcesses([]);
      expect(await adapter.checkReady(binding())).toMatchObject({ ready: false, code: "runner_exited" });
    });

    // Evidence that couldn't be read is not a writer that is gone: only a successful check that finds none reads exited.
    it.each([
      ["the pane's process has no PID", (s: ReturnType<typeof fakeSeat>) => s.tmux.getPanePid.mockResolvedValue(null)],
      ["the process table can't be listed", (s: ReturnType<typeof fakeSeat>) => s.listProcesses.mockRejectedValue(new Error("process listing failed"))],
      ["the pane's process stops having a PID while it is checked", (s: ReturnType<typeof fakeSeat>) => s.tmux.getPanePid.mockResolvedValueOnce(101).mockResolvedValue(null)],
    ])("stays awaiting_runtime, not exited, when %s", async (_what, unreadable) => {
      const seatUnderTest = fakeSeat({ ...readySidecar });
      seatUnderTest.setPaneCommand("pwsh.exe");
      seatUnderTest.setProcesses([wrapper, writer]);
      unreadable(seatUnderTest);
      expect(await seatUnderTest.adapter.checkReady(binding())).toMatchObject({ ready: false, code: "awaiting_runtime" });
    });

    it("keeps waiting through a slow wrapper launch and still reports a pane that returned to its shell", async () => {
      const slow = fakeSeat({}, () => null);
      slow.setPaneCommand("pwsh.exe");
      slow.tmux.sendShellCommand.mockImplementation(async () => { slow.setProcesses([wrapper]); return { ok: true }; });
      expect(await slow.adapter.launchHarness(binding(), { name: seat })).toMatchObject({ ok: false, error: expect.stringContaining("timed out") });

      const gone = fakeSeat({}, () => null);
      gone.setPaneCommand("pwsh.exe");
      expect(await gone.adapter.launchHarness(binding(), { name: seat })).toMatchObject({ ok: false, error: expect.stringContaining("exited during startup") });
    });
  });

  describe("a shell-named launch wrapper that is still starting OMP", () => {
    const wrapper = { pid: 103, ppid: 101, command: "pwsh", startedAt: "2026-11-10T00:00:00Z" };
    // The sidecar stays pending: the wrapper is alive, and OMP hasn't reported ready.
    const starting = async () => {
      const seatUnderTest = fakeSeat({}, () => null);
      seatUnderTest.setPaneCommand("pwsh.exe");
      seatUnderTest.tmux.sendShellCommand.mockImplementation(async () => { seatUnderTest.setProcesses([wrapper]); return { ok: true }; });
      expect(await seatUnderTest.adapter.launchHarness(binding(), { name: seat })).toMatchObject({ ok: false, error: expect.stringContaining("timed out") });
      return seatUnderTest;
    };

    it("stays awaiting_runtime while the wrapper lives under the pane", async () => {
      const { adapter } = await starting();
      expect(await adapter.checkReady(binding())).toMatchObject({ ready: false, code: "awaiting_runtime" });
    });

    it("reads exited once the wrapper is gone and the pane holds only what it held before the launch", async () => {
      const { adapter, setProcesses } = await starting();
      setProcesses([]);
      expect(await adapter.checkReady(binding())).toMatchObject({ ready: false, code: "runner_exited" });
    });

    it("does not read exited when the pane's process or the process table can't be read", async () => {
      const { adapter, setProcesses, tmux, listProcesses } = await starting();
      setProcesses([]);
      tmux.getPanePid.mockResolvedValueOnce(null);
      expect(await adapter.checkReady(binding())).toMatchObject({ ready: false, code: "awaiting_runtime" });
      listProcesses.mockRejectedValueOnce(new Error("process listing failed"));
      expect(await adapter.checkReady(binding())).toMatchObject({ ready: false, code: "awaiting_runtime" });
      expect(await adapter.checkReady(binding())).toMatchObject({ ready: false, code: "runner_exited" });
    });

    // A daemon that restarted has no record of what the pane held before the launch command it never sent.
    describe("a pending launch this daemon didn't send", () => {
      const pending = { [paths.statePath]: JSON.stringify(buildPendingOmpSeatState("earlier", "2026-11-11T00:00:00Z")) };

      it.each([["only the pane's own shell", []], ["a wrapper", [wrapper]]])("stays awaiting_runtime while the pane holds %s", async (_what, processes) => {
        const { adapter, setPaneCommand, setProcesses } = fakeSeat({ ...pending });
        setPaneCommand("pwsh.exe");
        setProcesses(processes);
        expect(await adapter.checkReady(binding())).toMatchObject({ ready: false, code: "awaiting_runtime" });
      });

      it("reads exited once the sidecar says OMP exited", async () => {
        const exited = { [paths.statePath]: JSON.stringify({ ...JSON.parse(pending[paths.statePath]), exited: { code: 1 } }) };
        const { adapter, setPaneCommand } = fakeSeat(exited);
        setPaneCommand("pwsh.exe");
        expect(await adapter.checkReady(binding())).toMatchObject({ ready: false, code: "runner_exited" });
      });
    });

    // A failed reading is not an empty table: the launch keeps waiting within its limit, and only a pane observed back at
    // its shell, twice, reads exited.
    it.each([
      ["the process table can't be listed", (s: ReturnType<typeof fakeSeat>) => s.listProcesses.mockResolvedValueOnce([]).mockRejectedValue(new Error("process listing failed"))],
      ["the pane's process has no PID", (s: ReturnType<typeof fakeSeat>) => s.tmux.getPanePid.mockResolvedValueOnce(101).mockResolvedValue(null)],
      ["the pane was unreadable before the launch", (s: ReturnType<typeof fakeSeat>) => s.tmux.getPanePid.mockResolvedValueOnce(null)],
    ])("keeps waiting, within its limit, when %s", async (_name, unreadable) => {
      const unread = fakeSeat({}, () => null);
      unread.setPaneCommand("pwsh.exe");
      unread.tmux.sendShellCommand.mockImplementation(async () => { unread.setProcesses([]); return { ok: true }; });
      unreadable(unread);
      expect(await unread.adapter.launchHarness(binding(), { name: seat })).toMatchObject({ ok: false, error: expect.stringContaining("timed out") });
    });
  });

  it.each(["exited", "replaced"])("refuses the stale identity file after the bound pane's writer is %s", async change => {
    const files = { [currentFile]: "history", [paths.statePath]: JSON.stringify({ ready: true, launchId: "launch",
      generation: "original", pid: 102, sessionFile: currentFile, updatedAt: "2026-11-11T00:00:00Z" }) };
    const { adapter, listProcesses, tmux } = fakeSeat(files);
    const original = { pid: 102, ppid: 101, command: "omp", startedAt: "2026-11-10T00:00:00Z" };
    listProcesses.mockResolvedValueOnce([original]).mockResolvedValueOnce(change === "exited" ? []
      : [{ ...original, startedAt: "2026-11-11T00:00:01Z" }]);
    expect(await adapter.readLiveSessionFile(seat, "original", "%4")).toEqual({ ok: false, reason: "process_unreadable" });
    expect(tmux.getPanePid.mock.calls).toEqual([["%4"], ["%4"]]);
  });

  it.each(["provided", "lookup"])("checks readiness in the bound pane (%s) while a different pane in its session is active", async source => {
    const { adapter, tmux, boundPaneForSession } = fakeSeat({ [paths.statePath]: JSON.stringify({ ready: true, launchId: "launch",
      auth: "ok", pid: 102, sessionFile: currentFile, updatedAt: "2026-11-11T00:00:00Z" }) });
    tmux.getPaneCommand.mockImplementation(async target => target === "%4" ? "omp" : "zsh");
    if (source === "lookup") boundPaneForSession.mockReturnValue("%4");
    expect(await adapter.checkReady(binding({ tmuxPane: source === "provided" ? "%4" : null }))).toEqual({ ready: true });
    expect(tmux.getPaneCommand).toHaveBeenCalledWith("%4");
  });

  it("reads OMP's own exit record, and a seat that hasn't reported yet as still starting", async () => {
    const exited = fakeSeat({}, (launchId) => ({ ready: false, launchId, exited: { code: 0, at: "t" }, updatedAt: "t" }));
    await exited.adapter.launchHarness(binding(), { name: seat });
    expect(await exited.adapter.checkReady(binding())).toMatchObject({ ready: false, code: "runner_exited" });

    const starting = fakeSeat({ [paths.statePath]: JSON.stringify({ ready: false, launchId: "attempt-1", updatedAt: "t" }) });
    starting.setPaneCommand("omp");
    expect(await starting.adapter.checkReady(binding())).toMatchObject({ ready: false, code: "awaiting_runtime" });
  });

  it("an OMP at its prompt without credentials for its model needs a login, not a message", async () => {
    const { adapter } = fakeSeat({}, (launchId) => ({ ready: true, launchId, sessionFile: currentFile, auth: "missing", model: "anthropic/claude-example", updatedAt: "t" }));
    expect(await adapter.launchHarness(binding(), { name: seat })).toMatchObject({ ok: true });
    expect(await adapter.checkReady(binding())).toMatchObject({ ready: false, code: "login_required", reason: expect.stringContaining("anthropic/claude-example") });
  });
});

describe("OMP projection into the seat's own home", () => {
  const entry = (extra: Partial<ProjectionEntry>): ProjectionEntry =>
    ({ sourceSpec: "", sourcePath: "", resourcePath: "", classification: "safe_projection", ...extra }) as ProjectionEntry;
  const plan = (entries: ProjectionEntry[]): ProjectionPlan =>
    ({ runtime: "omp-tui", cwd: "/work", entries, startup: {}, conflicts: [], noOps: [], diagnostics: [] }) as unknown as ProjectionPlan;

  it("puts a skill and its helpers in the seat's skills folder", async () => {
    const { adapter, fs } = fakeSeat({ "/src/review/SKILL.md": "# skill", "/src/review/scripts/run.sh": "#!/bin/sh" });
    const result = await adapter.project(plan([entry({ category: "skill", effectiveId: "review", absolutePath: "/src/review" })]), binding());
    expect(result.projected).toEqual(["review"]);
    expect(fs.readFile(`${paths.agentDir}/skills/review/scripts/run.sh`)).toBe("#!/bin/sh");
    expect(adapter.skillTargetPath(seat, "review")).toBe(`${paths.agentDir}/skills/review/SKILL.md`);
  });

  it("protects edited managed skills during projection", async () => {
    const storage = "/tmp/omp-stock-test/state/seats/rig/seat/omp/skills";
    const { adapter, fs } = fakeSeat({ "/src/review/SKILL.md": "new source", [`${storage}/review/SKILL.md`]: "operator edit" });
    const result = await adapter.project(plan([entry({ category: "skill", effectiveId: "review", absolutePath: "/src/review", classification: "operator_conflict" })]), binding({ seatSkillsRoot: storage }));
    expect(result.skipped).toEqual(["review"]);
    expect(fs.readFile(`${storage}/review/SKILL.md`)).toBe("operator edit");
  });

  it("keeps managed guidance in the seat's agent folder, never the repository's AGENTS.md", async () => {
    const { adapter, fs } = fakeSeat({ "/src/guide.md": "Team guidance" });
    const choice = adapter.guidanceFileFor(binding());
    expect(choice).toEqual({ file: `${paths.agentDir}/AGENTS.md` });
    await adapter.project(plan([entry({ category: "guidance", effectiveId: "guide.md", mergeStrategy: "managed_block", absolutePath: "/src/guide.md" })]),
      binding({ guidanceFile: choice.file }));
    expect(fs.readFile(`${paths.agentDir}/AGENTS.md`)).toContain("Team guidance");
    expect(fs.exists("/work/AGENTS.md")).toBe(false);
  });

  it("loads a selected plugin that declares OMP extensions, and skips one written for another runtime", async () => {
    const { adapter, fs, sent } = fakeSeat({
      "/plugins/core/package.json": JSON.stringify({ name: "core", omp: { extensions: ["./omp/index.js"] } }),
      "/plugins/core/omp/index.js": "export default function () {}",
      "/plugins/core/skills/refocusing/SKILL.md": "# refocusing",
      "/plugins/claude-only/.claude-plugin/plugin.json": "{}",
      "/plugins/pinned/package.json": JSON.stringify({ omp: { extensions: ["./index.js"] } }),
    });
    const result = await adapter.project(plan([
      entry({ category: "plugin", effectiveId: "core", absolutePath: "/plugins/core" }),
      entry({ category: "plugin", effectiveId: "claude-only", absolutePath: "/plugins/claude-only" }),
      entry({ category: "plugin", effectiveId: "pinned", absolutePath: "/plugins/pinned", pluginType: "codex" }),
      entry({ category: "subagent", effectiveId: "helper", absolutePath: "/src/helper.md" }),
    ]), binding());
    expect(result).toMatchObject({ projected: ["core"], skipped: ["claude-only", "pinned", "helper"], failed: [] });
    expect(fs.exists(`${paths.pluginsDir}/core/skills/refocusing/SKILL.md`)).toBe(true);
    await adapter.launchHarness(binding(), { name: seat });
    // The plugin is loaded as an extension package after the seat extension, so its skills come with it.
    expect(sent()).toContain(`'-e' '${extension}' '-e' '${paths.pluginsDir}/core'`);
    expect(await adapter.listInstalled(binding())).toEqual(expect.arrayContaining([
      { effectiveId: "core", category: "plugin", installedPath: `${paths.pluginsDir}/core` },
    ]));
  });

  it.each(["removed", "foreign", "failed"])("keeps the last working copy only for a still-selected plugin when projection is %s", async change => {
    const { adapter, fs, launcher } = fakeSeat({
      "/plugins/core/package.json": JSON.stringify({ omp: { extensions: ["./index.js"] } }),
      "/plugins/core/index.js": "export default function () {}",
    });
    const selected = entry({ category: "plugin", effectiveId: "core", absolutePath: "/plugins/core" });
    await adapter.project(plan([selected]), binding());
    expect(launcher.pluginRoots(seat)).toEqual([`${paths.pluginsDir}/core`]);
    if (change === "failed") fs.copyFile = () => { throw new Error("copy failed"); };
    const result = await adapter.project(plan(change === "removed" ? [] : [
      { ...selected, ...(change === "foreign" ? { pluginType: "claude" as const } : {}) },
    ]), binding());
    expect(result.failed).toHaveLength(change === "failed" ? 1 : 0);
    expect(fs.exists(`${paths.pluginsDir}/core/index.js`)).toBe(true);
    expect(launcher.pluginRoots(seat)).toEqual(change === "failed" ? [paths.pluginsDir + "/core"] : []);
    expect((await adapter.listInstalled(binding())).filter(item => item.category === "plugin")).toHaveLength(change === "failed" ? 1 : 0);
  });

  it("uses OMP's whole-manifest precedence instead of borrowing Pi extensions", async () => {
    const { adapter, launcher } = fakeSeat({
      "/plugins/dual/package.json": JSON.stringify({ omp: { skills: ["./skills"] }, pi: { extensions: ["./pi-only.js"] } }),
      "/plugins/dual/pi-only.js": "export default function () {}",
    });
    const result = await adapter.project(plan([entry({ category: "plugin", effectiveId: "dual", absolutePath: "/plugins/dual" })]), binding());
    expect(result.projected).toEqual([]);
    expect(result.skipped).toEqual(["dual"]);
    expect(launcher.pluginRoots(seat)).toEqual([]);
  });

  it.each(["read error", "invalid JSON", "invalid entry"])("preserves an unreadable plugin selection (%s) through a failed refresh and launch", async fault => {
    const files: Record<string, string> = {
      "/source/package.json": JSON.stringify({ omp: { extensions: ["./index.js"] } }),
      "/source/index.js": "export default function () {}",
    };
    const { adapter, fs, launcher, tmux } = fakeSeat(files);
    const selected = plan([entry({ category: "plugin", effectiveId: "core", absolutePath: "/source" })]);
    const initial = await adapter.project(selected, binding());
    expect(initial.failed).toEqual([]);
    expect(initial.warnings ?? []).toEqual([]);
    const installed = paths.pluginsDir + "/core";
    expect(launcher.pluginRoots(seat)).toEqual([installed]);
    const healthy = fs.readFile(paths.selectedPluginsPath);
    if (fault === "invalid JSON") files[paths.selectedPluginsPath] = "{";
    if (fault === "invalid entry") files[paths.selectedPluginsPath] = '["core","../other"]';
    const original = files[paths.selectedPluginsPath];
    const read = fs.readFile;
    fs.readFile = path => {
      if (fault === "read error" && path === paths.selectedPluginsPath) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      return read(path);
    };
    fs.copyFile = () => { throw new Error("source refresh failed"); };
    const result = await adapter.project(selected, binding());
    expect(result.failed).toEqual([]);
    expect(result.skipped).toContain("core");
    expect(result.warnings).toContainEqual(expect.stringContaining("source refresh failed"));
    expect(files[paths.selectedPluginsPath]).toBe(original);
    expect(result.warnings).toContainEqual(expect.stringContaining(paths.selectedPluginsPath));
    expect(fs.readFile(installed + "/index.js")).toBe(files["/source/index.js"]);
    expect(await adapter.launchHarness(binding(), { name: seat })).toMatchObject({
      ok: true, warnings: [expect.stringContaining(paths.selectedPluginsPath)],
    });
    const command = tmux.sendShellCommand.mock.calls[0]![1];
    expect(command).toContain(extension);
    expect(command).not.toContain(installed);
    expect(files[paths.selectedPluginsPath]).toBe(original);
    fs.readFile = read;
    files[paths.selectedPluginsPath] = healthy;
    expect(launcher.pluginRoots(seat)).toEqual([installed]);
  });

  it("does not discover plugin roots from unselected files or malformed selection metadata", () => {
    const { launcher, fs } = fakeSeat({ [`${paths.pluginsDir}/old/package.json`]: "{}" });
    expect(launcher.readPluginSelection(seat)).toEqual({ roots: [] });
    fs.writeFile(paths.selectedPluginsPath, JSON.stringify(["../old", ".", null]));
    expect(launcher.pluginRoots(seat)).toEqual([]);
    fs.writeFile(paths.selectedPluginsPath, "broken json");
    expect(launcher.pluginRoots(seat)).toEqual([]);
  });

  it("projects a portable skills-only plugin without an extension warning", async () => {
    const { adapter, fs, launcher } = fakeSeat({
      "/src/plugin/.claude-plugin/plugin.json": JSON.stringify({ name: "portable-acceptance", version: "1.0.0" }),
      "/src/plugin/.codex-plugin/plugin.json": JSON.stringify({ name: "portable-acceptance", version: "1.0.0" }),
      "/src/plugin/skills/portable/SKILL.md": "portable instructions",
    });
    const result = await adapter.project(plan([entry({ category: "plugin", effectiveId: "portable", absolutePath: "/src/plugin" })]), binding());
    expect(result).toEqual({ projected: ["portable"], skipped: [], failed: [] });
    expect(fs.readFile(`${paths.agentDir}/skills/portable/SKILL.md`)).toBe("portable instructions");
    expect(launcher.pluginRoots(seat)).toEqual([]);
  });

  it("projects portable skills from a Claude-only plugin without loading its hooks", async () => {
    const { adapter, fs, sent } = fakeSeat({
      "/src/plugin/.claude-plugin/plugin.json": "{}",
      "/src/plugin/skills/portable/SKILL.md": "portable instructions",
      "/src/plugin/hooks/unsafe.js": "must not execute",
    });
    const result = await adapter.project(plan([entry({ category: "plugin", effectiveId: "portable-plugin", absolutePath: "/src/plugin", pluginType: "claude" })]), binding());
    expect(result.projected).toEqual(["portable-plugin"]);
    expect(result.warnings).toBeUndefined();
    expect(fs.readFile(`${paths.agentDir}/skills/portable/SKILL.md`)).toBe("portable instructions");
    expect(fs.exists(`${paths.pluginsDir}/portable-plugin/hooks/unsafe.js`)).toBe(false);
    fs.writeFile("/src/plugin/skills/portable/SKILL.md", "updated instructions");
    await adapter.project(plan([entry({ category: "plugin", effectiveId: "portable-plugin", absolutePath: "/src/plugin", pluginType: "claude" })]), binding());
    expect(fs.readFile(`${paths.agentDir}/skills/portable/SKILL.md`)).toBe("updated instructions");
    await adapter.project(plan([entry({ category: "plugin", effectiveId: "competing-plugin", absolutePath: "/src/plugin", pluginType: "claude" })]), binding());
    expect(JSON.parse(fs.readFile(paths.agentDir + "/skills/portable/.openrig-plugin")).id).toBe("competing-plugin");
    await adapter.launchHarness(binding(), { name: seat });
    expect(sent()).not.toContain("portable-plugin");
  });

  it.each(["line one\nline two", "line one\r\nline two"])("submits the acknowledged startup file once and reports any editor normalization (%j)", async original => {
    const staged = "line one\nline two";
    const { adapter, tmux, fs } = fakeSeat({ "/src/first-turn.txt": original });
    fs.writeFile(paths.statePath, JSON.stringify({ ready: true, launchId: "attempt-1", updatedAt: "t", inputProtocol: 1 }));
    tmux.sendText.mockImplementationOnce(async () => {
      fs.writeFile(paths.statePath, JSON.stringify({ ready: true, launchId: "attempt-1", updatedAt: "t", inputProtocol: 1,
        inputReceipt: { requestId: JSON.parse(fs.readFile(`${paths.statePath}.input.json`)).id, sequence: 1,
          sha256: createHash("sha256").update(original).digest("hex"),
          stagedSha256: staged !== original ? createHash("sha256").update(staged).digest("hex") : undefined } }));
      return { ok: true };
    });
    const result = await adapter.deliverStartup([{ path: "first-turn.txt", absolutePath: "/src/first-turn.txt", ownerRoot: "/src",
      deliveryHint: "send_text", required: true, appliesOn: ["fresh_start"] }], binding());
    expect(result).toMatchObject({ delivered: 1, failed: [] });
    expect(result.warnings ?? []).toEqual(staged === original ? [] : [expect.stringContaining("normalized")]);
    expect(tmux.sendText).toHaveBeenCalledWith(seat, original);
    expect(vi.mocked(tmux.sendKeys).mock.calls).toEqual([[seat, ["Enter"]]]);
  });
});

describe("OMP paste completion", () => {
  it("waits for the matching composer acknowledgement before submitting", async () => {
    const text = "small input";
    const digest = createHash("sha256").update(text).digest("hex");
    const state = { ready: true, launchId: "attempt-1", updatedAt: "t", inputProtocol: 1,
      inputReceipt: { sequence: 4, sha256: digest } };
    const { fs, launcher, tmux } = fakeSeat({ [paths.statePath]: JSON.stringify(state), "/src/input": text });
    const observed = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let polls = 0;
    const adapter = new OmpTuiRuntimeAdapter({ fsOps: fs, launcher, tmux: tmux as never, sleep: async () => {
      if (++polls === 1) {
        fs.writeFile(paths.statePath, JSON.stringify({ ...state, inputReceipt: { sequence: 5, sha256: "partial" } }));
        return;
      }
      observed.resolve();
      await release.promise;
      const { id } = JSON.parse(fs.readFile(paths.statePath + ".input.json"));
      fs.writeFile(paths.statePath, JSON.stringify({ ...state, inputReceipt: { sequence: 6, requestId: id, sha256: digest } }));
    } });
    const sending = adapter.deliverStartup([{ path: "input", absolutePath: "/src/input", ownerRoot: "/src",
      deliveryHint: "send_text", required: true, appliesOn: ["fresh_start"] }], binding());
    await observed.promise;
    expect(tmux.sendText).toHaveBeenCalledTimes(1);
    expect(tmux.sendKeys).not.toHaveBeenCalled();
    release.resolve();
    expect(await sending).toMatchObject({ delivered: 1, failed: [] });
    expect(tmux.sendKeys.mock.calls).toEqual([[seat, ["Enter"]]]);
  });

  it("does not submit incomplete startup input on timeout", async () => {
    const { adapter, tmux, fs } = fakeSeat({ "/src/input": "payload", "/src/next": "later payload" });
    fs.writeFile(paths.statePath, JSON.stringify({ ready: true, launchId: "attempt-1", updatedAt: "t", inputProtocol: 1 }));
    const result = await adapter.deliverStartup([{ path: "input", absolutePath: "/src/input", ownerRoot: "/src",
      deliveryHint: "send_text", required: false, appliesOn: ["fresh_start"] },
      { path: "next", absolutePath: "/src/next", ownerRoot: "/src", deliveryHint: "send_text", required: true, appliesOn: ["fresh_start"] }], binding());
    expect(result.delivered).toBe(0);
    expect(result.failed[0]?.error).toContain("Enter was not sent");
    expect(tmux.sendText).toHaveBeenCalledTimes(1);
    expect(tmux.sendKeys).not.toHaveBeenCalled();
  });

  it("does not overwrite another pending input and disarms a cancelled request", () => {
    const { adapter, fs } = fakeSeat({ [paths.statePath]: JSON.stringify({ ready: true, launchId: "one", updatedAt: "t", inputProtocol: 1 }) });
    const first = adapter.prepareInput(seat, "first");
    const request = fs.readFile(`${paths.statePath}.input.json`);
    expect(() => adapter.prepareInput(seat, "second")).toThrow("still pending");
    expect(fs.readFile(`${paths.statePath}.input.json`)).toBe(request);
    first.cancel?.();
    const next = adapter.prepareInput(seat, "second");
    expect(fs.readFile(`${paths.statePath}.input.json`)).not.toBe(request);
    next.cancel?.();
  });

  it("refuses a replaced OMP process even if its receipt matches", async () => {
    const { adapter, fs } = fakeSeat({ [paths.statePath]: JSON.stringify({ ready: true, launchId: "first", updatedAt: "t", inputProtocol: 1 }) });
    const wait = adapter.prepareInput(seat, "x");
    fs.writeFile(paths.statePath, JSON.stringify({ ready: true, launchId: "second", updatedAt: "t", inputProtocol: 1,
      inputReceipt: { sequence: 1, sha256: createHash("sha256").update("x").digest("hex") } }));
    await expect(wait()).rejects.toThrow("changed or exited");
  });
});

it.each(["skill", "plugin"])("preserves binary bytes and executable modes in %s projection", async category => {
  const root = realFs.mkdtempSync(nodePath.join(os.tmpdir(), "omp-binary-test-"));
  try {
    const source = nodePath.join(root, "source");
    realFs.mkdirSync(source);
    realFs.writeFileSync(nodePath.join(source, "SKILL.md"), "instructions");
    realFs.writeFileSync(nodePath.join(source, "package.json"), JSON.stringify({ omp: { extensions: ["index.js"] } }));
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0, 0x80]);
    realFs.writeFileSync(nodePath.join(source, "asset"), bytes);
    realFs.chmodSync(nodePath.join(source, "asset"), 0o755);
    const fsOps = {
      readFile: (p: string) => realFs.readFileSync(p, "utf8"), writeFile: (p: string, c: string) => realFs.writeFileSync(p, c),
      copyFile: realFs.copyFileSync, exists: realFs.existsSync, mkdirp: (p: string) => { realFs.mkdirSync(p, { recursive: true }); },
      listFiles: (p: string) => realFs.readdirSync(p), statMode: (p: string) => realFs.statSync(p).mode, chmod: realFs.chmodSync,
    };
    const launcher = new OmpSeatLauncher({ fsOps, tmux: {} as never, stateRoot: root, seatExtensionPath: extension });
    const adapter = new OmpTuiRuntimeAdapter({ fsOps, launcher, tmux: {} as never });
    const result = await adapter.project({ entries: [{ category, effectiveId: "binary", absolutePath: source }] } as never, binding());
    expect(result.failed).toEqual([]);
    const target = category === "skill" ? nodePath.join(launcher.paths(seat).agentDir, "skills", "binary", "asset")
      : nodePath.join(launcher.paths(seat).pluginsDir, "binary", "asset");
    expect(realFs.readFileSync(target)).toEqual(bytes);
    expect(realFs.statSync(target).mode & 0o777).toBe(0o755);
  } finally { realFs.rmSync(root, { recursive: true, force: true }); }
});
