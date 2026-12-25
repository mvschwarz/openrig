import { afterEach, describe, expect, it, vi } from "vitest";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { PsmuxAdapter } from "../src/adapters/psmux.js";
import * as launch from "../src/adapters/windows-launch.js";
import { windowsPowerShell } from "../src/domain/windows-executables.js";
import { readWindowsProcessesStrict } from "../src/domain/windows-process-table.js";

const execFileAsync = promisify(execFile);
const SCRIPT = join(import.meta.dirname, "../assets/windows-console-interrupt.ps1");

// The program inherits "ignore Ctrl+C" and records its Ctrl+Break handler running.
const PROGRAM = `const fs = require("node:fs"), [, , ready, out, stubborn] = process.argv;
process.on("SIGBREAK", () => { fs.writeFileSync(out, "its own shutdown ran"); if (!stubborn) process.exit(0); });
// Written under another name first, so the test never reads a part of it.
fs.writeFileSync(ready + ".tmp", String(process.pid)); fs.renameSync(ready + ".tmp", ready);
setInterval(() => {}, 1000);
`;

const cleanup: Array<() => void> = [];
afterEach(() => { for (const run of cleanup.splice(0).reverse()) run(); });

async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Start the program in a console of its own with no window, under a shell (the pane's) that ignores Ctrl+C as the daemon does. */
async function start(options: { stubborn?: boolean; paneShell?: "cmd.exe" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "openrig-console-interrupt-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const files = { program: join(dir, "program.cjs"), starter: join(dir, "starter.ps1"), ready: join(dir, "ready"), out: join(dir, "out") };
  writeFileSync(files.program, PROGRAM);
  const quoted = [process.execPath, files.program, files.ready, files.out, ...(options.stubborn ? ["stubborn"] : [])].map((part) => `'${part.replaceAll("'", "''")}'`);
  writeFileSync(files.starter, `Add-Type -Namespace W -Name K -MemberDefinition '[DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(System.IntPtr h, bool add);'
[void][W.K]::SetConsoleCtrlHandler([IntPtr]::Zero, $true)
& ${quoted.join(" ")}
`);
  const powershell = [windowsPowerShell(), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", files.starter];
  const [shell, ...args] = options.paneShell ? [options.paneShell, "/d", "/c", ...powershell] : powershell;
  const starter = spawn(shell!, args, { windowsHide: true, stdio: "ignore" });
  cleanup.push(() => { starter.kill("SIGKILL"); });
  if (!await until(() => existsSync(files.ready) && readFileSync(files.ready, "utf8") !== "", 20_000)) throw new Error("the program didn't start");
  const pid = Number(readFileSync(files.ready, "utf8"));
  cleanup.push(() => { if (alive(pid)) process.kill(pid, "SIGKILL"); });
  const panePid = starter.pid!;
  // The start times rig down passes: the census rows of both processes, read as the daemon reads them.
  const rows = await readWindowsProcessesStrict();
  const startedAt = (id: number) => {
    const stamp = rows.find(row => row.pid === id)?.startedAt;
    if (!stamp) throw new Error(`the census has no start time for pid ${id}`);
    return stamp;
  };
  const paneStartedAt = startedAt(panePid), targetStartedAt = startedAt(pid);
  return { dir, pid, panePid, closing: { panePid, paneStartedAt, targetStartedAt }, shutdownRan: () => existsSync(files.out) };
}

function runHelper(program: Awaited<ReturnType<typeof start>>, script: string, callerPid: number) {
  return execFileAsync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script,
    "-PanePid", String(program.panePid), "-TargetPid", String(program.pid), "-CallerPid", String(callerPid),
    "-PaneStartedAt", program.closing.paneStartedAt, "-TargetStartedAt", program.closing.targetStartedAt], { windowsHide: true });
}

function useHelper(dir: string, source: string) {
  const file = join(dir, "interrupt.ps1");
  writeFileSync(file, source);
  const quote = launch.powershellQuote;
  const spy = vi.spyOn(launch, "powershellQuote").mockImplementation(value => quote(value === SCRIPT ? file : value));
  cleanup.push(() => spy.mockRestore());
}

describe.skipIf(process.platform !== "win32")("TERM to a program in a Windows console", () => {
  const runCommand = vi.fn(async (command: string) => {
    const run = execFileAsync("cmd.exe", ["/d", "/s", "/c", command], { windowsHide: true });
    run.child.stdin?.end();
    return (await run).stdout;
  });
  afterEach(() => { runCommand.mockClear(); });
  const adapter = (panePid: number | null = null) => {
    const psmux = new PsmuxAdapter(runCommand);
    vi.spyOn(psmux, "getPanePid").mockResolvedValue(panePid);
    return psmux;
  };

  it("lets the program run its own shutdown and exit", async () => {
    const program = await start();
    const psmux = adapter(program.panePid);
    const result = await psmux.signalPaneRuntime("%1", program.pid, "TERM", async () => true, undefined, program.closing);
    expect(psmux.getPanePid).not.toHaveBeenCalled();
    expect(result).toEqual({ ok: true });
    expect(await until(() => !alive(program.pid), 5_000)).toBe(true);
    expect(program.shutdownRan()).toBe(true);
  }, 30_000);

  it("compiles when CodeDom cannot create a default scratch directory", async () => {
    const program = await start();
    useHelper(program.dir, readFileSync(SCRIPT, "utf8").replace("$phase = 'compile'", `
function Add-Type($TypeDefinition, $CompilerParameters) {
  if (!$CompilerParameters.GenerateInMemory -or !$CompilerParameters.TempFiles.TempDir) { throw 'Default scratch unavailable' }
  Microsoft.PowerShell.Utility\\Add-Type @PSBoundParameters
}
$phase = 'compile'`));
    expect(await adapter().signalPid(program.pid, "TERM", program.closing)).toEqual({ ok: true });
    expect(await until(program.shutdownRan, 5_000)).toBe(true);
  }, 30_000);

  it("refuses when PowerShell can't load the helper", async () => {
    const program = await start();
    useHelper(program.dir, "param(");
    expect(await adapter().signalPid(program.pid, "TERM", program.closing)).toEqual({
      ok: false, code: "console_interrupt_refused", message: "Windows console interrupt refused: its helper did not start.",
    });
    expect(program.shutdownRan()).toBe(false);
  }, 30_000);

  it("compiles the interrupt helper with a non-ANSI TEMP", async ctx => {
    const program = await start();
    const temp = mkdtempSync(join(tmpdir(), "openrig-用户 临时-"));
    cleanup.push(() => { vi.unstubAllEnvs(); rmSync(temp, { recursive: true, force: true }); });
    vi.stubEnv("TEMP", temp);
    vi.stubEnv("TMP", temp);
    const { stdout } = await execFileAsync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", `
      $ansi = [Text.Encoding]::Default
      $short = (New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:TEMP).ShortPath
      if ($ansi.GetString($ansi.GetBytes($env:TEMP)) -cne $env:TEMP -and $short -and
          $ansi.GetString($ansi.GetBytes($short)) -ceq $short) { 'usable' }
    `], { windowsHide: true });
    if (stdout.trim() !== "usable") return ctx.skip("Requires a non-ANSI TEMP with an ANSI short name");
    const result = await adapter().signalPaneRuntime("%1", program.pid, "TERM", async () => true, undefined, program.closing);
    expect(result).toEqual({ ok: true });
    expect(await until(program.shutdownRan, 5_000)).toBe(true);
  }, 30_000);

  it.each(["paneStartedAt", "targetStartedAt"])("refuses a reused PID with a stale %s", async field => {
    const program = await start();
    const stale = { ...program.closing, [field]: "2000-01-01T00:00:00.0000000Z" };
    const result = await adapter(program.panePid).signalPaneRuntime("%1", program.pid, "TERM", async () => true, undefined, stale);
    expect(result).toMatchObject({ ok: false, code: "console_interrupt_refused" });
    expect([program.shutdownRan(), alive(program.pid)]).toEqual([false, true]);
  }, 30_000);

  it("leaves a program that doesn't exit on it running, for KILL to end", async () => {
    const program = await start({ stubborn: true });
    expect(await adapter(program.panePid).signalPaneRuntime("%1", program.pid, "TERM", async () => true, undefined, program.closing)).toEqual({ ok: true });
    expect(await until(() => program.shutdownRan(), 5_000)).toBe(true);
    expect(alive(program.pid)).toBe(true);
    const kill = await adapter().signalPid(program.pid, "KILL");
    expect(runCommand).toHaveBeenLastCalledWith(`taskkill /PID ${program.pid} /T /F`);
    expect(kill).toEqual({ ok: true });
    expect(await until(() => !alive(program.pid), 5_000)).toBe(true);
  }, 30_000);

  it("sends nothing when the program isn't on the pane's console: the event would reach another terminal", async () => {
    const [program, other] = await Promise.all([start(), start()]);
    const closing = { ...other.closing, targetStartedAt: program.closing.targetStartedAt };
    expect(await adapter(other.panePid).signalPaneRuntime("%1", program.pid, "TERM", async () => true, undefined, closing))
      .toEqual({ ok: false, code: "console_interrupt_refused", message: "Windows console interrupt refused at target." });
    expect([program.shutdownRan(), other.shutdownRan()]).toEqual([false, false]);
    expect([alive(program.pid), alive(other.pid)]).toEqual([true, true]);
  }, 30_000);

  // Measured: OpenRig's setup PowerShell around the pane's shell stops in its debugger once that shell ends, so the pane
  // wouldn't read as dead and an in-place restart would lose the seat.
  it("sends nothing while the pane is to be used again, as an in-place restart does", async () => {
    const program = await start();
    expect((await adapter(program.panePid).signalPaneRuntime("%1", program.pid, "TERM", async () => true)).ok).toBe(false);
    expect(runCommand).toHaveBeenLastCalledWith(`taskkill /PID ${program.pid} /T`);
    expect([program.shutdownRan(), alive(program.pid)]).toEqual([false, true]);
  }, 30_000);

  // Measured: Bash exits on the event, and its pane with it.
  it("sends nothing to a pane whose own process isn't PowerShell", async () => {
    const program = await start({ paneShell: "cmd.exe" });
    expect(await adapter(program.panePid).signalPaneRuntime("%1", program.pid, "TERM", async () => true, undefined, program.closing))
      .toEqual({ ok: false, code: "console_interrupt_refused", message: "Windows console interrupt refused at identity." });
    expect([program.shutdownRan(), alive(program.pid)]).toEqual([false, true]);
  }, 30_000);

  it("leaves the pane-level TERM as it was: closing a whole pane isn't an agent's own exit", async () => {
    const program = await start();
    expect((await adapter(program.panePid).signalPid(program.panePid, "TERM")).ok).toBe(false);
    expect(runCommand).toHaveBeenLastCalledWith(`taskkill /PID ${program.panePid} /T`);
    expect(program.shutdownRan()).toBe(false);
  }, 30_000);

  it("refuses when PowerShell cannot start", async () => {
    const program = await start();
    vi.stubEnv("SystemRoot", program.dir);
    cleanup.push(() => vi.unstubAllEnvs());
    expect(await adapter().signalPid(program.pid, "TERM", program.closing)).toMatchObject({ ok: false, code: "console_interrupt_refused" });
    expect(program.shutdownRan()).toBe(false);
  }, 30_000);

  it.each(["SetConsoleCtrlHandler(Survive, true)", "GenerateConsoleCtrlEvent(1, 0)"])("refuses when %s fails", async call => {
    const program = await start();
    // Return false at runtime. A literal false makes the rest of Send unreachable at compile time.
    useHelper(program.dir, readFileSync(SCRIPT, "utf8").replace(call, "!Survive(0)"));
    expect(await adapter().signalPid(program.pid, "TERM", program.closing)).toMatchObject({
      ok: false, code: "console_interrupt_refused", message: expect.stringContaining("at send"),
    });
    expect(program.shutdownRan()).toBe(false);
  }, 30_000);

  it("does not acknowledge Ctrl+C as Ctrl+Break", async () => {
    const program = await start();
    // Simulate a successful send with only Ctrl+C arriving at the helper's handler.
    useHelper(program.dir, readFileSync(SCRIPT, "utf8").replace("GenerateConsoleCtrlEvent(1, 0)", "Survive(0)"));
    expect(await adapter().signalPid(program.pid, "TERM", program.closing)).toMatchObject({ ok: false, code: "signal_unknown" });
    expect(program.shutdownRan()).toBe(false);
  }, 30_000);

  it("sends nothing to a console its caller is on: the event would reach every program there", async () => {
    const program = await start();
    const run = runHelper(program, SCRIPT, program.pid);
    await expect(run).rejects.toMatchObject({ stderr: expect.stringContaining("at own-console") });
    expect(program.shutdownRan()).toBe(false);
    expect(alive(program.pid)).toBe(true);
  }, 30_000);
});

// The pane's pid goes into the helper's command line: like the target's, only a real process id is taken.
describe("a closing pane's pid", () => {
  it.each([0, 1, -5, 2.5, Number.NaN])("is refused before PowerShell runs: %s", async panePid => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    // With no PowerShell to start, a pid that got past the check would be refused as console_interrupt_refused.
    vi.stubEnv("SystemRoot", join(tmpdir(), "openrig-no-windows"));
    try {
      const exec = vi.fn(async () => "");
      const closing = { panePid, paneStartedAt: "2026-12-01T10:00:00.1234560Z", targetStartedAt: "2026-12-01T10:00:01.1234560Z" };
      expect(await new PsmuxAdapter(exec).signalPid(200, "TERM", closing))
        .toEqual({ ok: false, code: "invalid_pid", message: `Refusing to signal pid 200 in pane pid ${panePid}.` });
      expect(exec).not.toHaveBeenCalled();
    } finally { Object.defineProperty(process, "platform", platform); vi.unstubAllEnvs(); }
  });
});
