import { afterEach, expect, it } from "vitest";
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { windowsPowerShell } from "../src/domain/windows-executables.js";
import { readWindowsProcessesStrict } from "../src/domain/windows-process-table.js";

const execFileAsync = promisify(execFile);
const SCRIPT = join(import.meta.dirname, "../assets/windows-console-input.ps1");
const POWERSHELL = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"];

// A console program that reads its own console input one key at a time, slowly. Codex 0.177.3 in a psmux pane took
// 380-440 ms to read 976 typed keys, so an Enter sent 450 ms after the write landed right behind them and Codex took it
// for part of the paste: a newline, the message left unsent. It writes the time it read its last key, then keeps
// running as Codex does, or exits with -Exit. With -ChildPid it is a pane's shell instead: it starts the reader as its
// child in its own console (3 keys, then exit), and once the child exits it reads what the child left, as a shell does.
const SLOW_READER = `param([string]$Ready, [string]$Out, [int]$Count, [int]$DelayMs, [switch]$Exit, [string]$ChildPid)
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Threading;
public static class SlowConsoleReader {
  [StructLayout(LayoutKind.Explicit, Size=20)] public struct InputRecord { [FieldOffset(0)] public ushort Type; [FieldOffset(4)] public int Down; }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool ReadConsoleInputW(IntPtr handle, [Out] InputRecord[] records, uint length, out uint read);
  public static long Read(int count, int delayMs) {
    IntPtr handle = CreateFileW("CONIN$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
    var records = new InputRecord[1];
    for (int keys = 0; ; Thread.Sleep(delayMs)) {
      uint read;
      if (!ReadConsoleInputW(handle, records, 1, out read)) throw new InvalidOperationException("read failed");
      if (read == 1 && records[0].Type == 1 && records[0].Down != 0 && ++keys == count) return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    }
  }
}
'@
if ($ChildPid) {
  $child = Start-Process -FilePath (Get-Process -Id $PID).Path -NoNewWindow -PassThru -ArgumentList @('-NoProfile', '-NonInteractive',
    '-ExecutionPolicy', 'Bypass', '-File', ('"' + $PSCommandPath + '"'), '-Ready', ('"' + $Ready + '.child"'), '-Out', ('"' + $Out + '"'), '-Count', '3', '-DelayMs', '15', '-Exit')
  while (-not (Test-Path "$Ready.child")) { Start-Sleep -Milliseconds 20 }
  [IO.File]::WriteAllText($ChildPid, [string]$child.Id + ' ' + $child.StartTime.ToUniversalTime().Ticks)
  [IO.File]::WriteAllText($Ready, 'ready')
  $child.WaitForExit()
  [void][SlowConsoleReader]::Read(1000000, 0)
  exit
}
[IO.File]::WriteAllText($Ready, 'ready')
if ($Count -eq 0) { Start-Sleep -Seconds 60; exit }
$last = [SlowConsoleReader]::Read($Count, $DelayMs)
[IO.File]::WriteAllText($Out, [string]$last)
if (-not $Exit) { Start-Sleep -Seconds 60 }
`;

const cleanup: Array<() => void> = [];
afterEach(() => { for (const run of cleanup.splice(0).reverse()) run(); });

async function waitFor(check: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Start the slow reader in a console of its own (windowsHide gives it one with no window) and wait until it reads. */
async function startReader(count: number, delayMs: number, exit = false, shell = false) {
  const dir = mkdtempSync(join(tmpdir(), "openrig console-input-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const files = { reader: join(dir, "reader.ps1"), ready: join(dir, "ready"), lastRead: join(dir, "last-read"), payload: join(dir, "payload.txt"),
    childPid: join(dir, "child-pid") };
  writeFileSync(files.reader, SLOW_READER);
  const reader = spawn(windowsPowerShell(), [...POWERSHELL, files.reader, "-Ready", files.ready, "-Out", files.lastRead,
    "-Count", String(count), "-DelayMs", String(delayMs), ...(exit ? ["-Exit"] : []), ...(shell ? ["-ChildPid", files.childPid] : [])],
    { windowsHide: true, stdio: "ignore" });
  cleanup.push(() => reader.kill());
  await waitFor(() => existsSync(files.ready), 30_000);
  let child: number | null = null;
  if (shell) {
    // The shell's child waits for its 3 keys, so a run that typed none would leave it running. Stop it only while its PID
    // still names the process the shell started: once it exits, Windows can give the PID to another process. A child that
    // already exited is fine (Get-Process's error would otherwise make PowerShell exit 1).
    // Start ticks pass 2^53, so they stay text.
    const [, pid, ticks] = /^(\d+) (\d+)$/.exec(readFileSync(files.childPid, "utf8"))!;
    child = Number(pid);
    cleanup.push(() => {
      execFileSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; `
        + `if ($p -and $p.StartTime.ToUniversalTime().Ticks -eq ${ticks}) { $p.Kill() }; exit 0`], { windowsHide: true, timeout: 15_000 });
    });
  }
  return { pid: reader.pid!, files, child };
}

const deliver = (pid: number, payload: string, extra: string[] = []) => execFileAsync(windowsPowerShell(),
  [...POWERSHELL, SCRIPT, "-TargetPid", String(pid), "-PayloadFile", payload, "-Mode", "codex", ...extra], { windowsHide: true, timeout: 30_000 });

/** A process's start time as OpenRig observes it: the Windows census reads it to the microsecond, PowerShell to 100 ns. */
async function observedStart(pid: number): Promise<string> {
  const row = (await readWindowsProcessesStrict()).find(process => process.pid === pid);
  if (!row?.startedAt) throw new Error(`no census start time for ${pid}`);
  return row.startedAt;
}

it.runIf(process.platform === "win32")("codex-clear does not require the console queue to drain", async () => {
  const { pid } = await startReader(0, 0);
  await expect(execFileAsync(windowsPowerShell(), [...POWERSHELL, SCRIPT, "-TargetPid", String(pid), "-Mode", "codex-clear"],
    { windowsHide: true, timeout: 15_000 })).resolves.toMatchObject({ stderr: "" });
}, 90_000);

it.runIf(process.platform === "win32")("types nothing when the watched reader exits during compilation", async () => {
  const { pid, files } = await startReader(1, 0);
  writeFileSync(files.payload, "x");
  // End our stand-in reader at the compile boundary. The pane's shell would record the first key.
  const wrapper = files.reader + ".wrapper.ps1";
  writeFileSync(wrapper, `param($Script, $Target, $Payload)
$reader = Start-Process -FilePath (Get-Process -Id $PID).Path -WindowStyle Hidden -PassThru -ArgumentList '-NoProfile -NonInteractive -Command Start-Sleep -Seconds 30'
function Add-Type($TypeDefinition) {
  Microsoft.PowerShell.Utility\\Add-Type -TypeDefinition $TypeDefinition
  $reader.Kill()
  $reader.WaitForExit()
}
try { & $Script -TargetPid $Target -WatchPid $reader.Id -WatchStartedAt ($reader.StartTime.ToUniversalTime().ToString('o')) -PayloadFile $Payload -Mode codex }
finally { if (-not $reader.HasExited) { $reader.Kill() } }
exit $LASTEXITCODE
`);
  await expect(execFileAsync(windowsPowerShell(), [...POWERSHELL, wrapper, SCRIPT, String(pid), files.payload],
    { windowsHide: true, timeout: 30_000 })).rejects.toMatchObject({ code: 2, stderr: expect.stringContaining("failed at exited;") });
  expect(existsSync(files.lastRead)).toBe(false);
}, 90_000);

// A reader that takes 7 s, longer than the 6 s the script allows without progress: it waits while keys are being read.
it.runIf(process.platform === "win32")("Codex mode returns only after the pane read every typed key, then a quiet period", async () => {
  const text = `${"x".repeat(69)}Z`;
  const { pid, files } = await startReader(text.length, 100);
  writeFileSync(files.payload, text);
  await deliver(pid, files.payload);
  const returned = Date.now();
  await waitFor(() => existsSync(files.lastRead), 30_000);
  const lastKey = Number(readFileSync(files.lastRead, "utf8"));
  // The script waits 250 ms after the last key is read; 200 leaves room for the two clocks' granularity.
  expect(returned - lastKey).toBeGreaterThanOrEqual(200);
}, 90_000);

// A failed run sends no Enter: the transport reports the delivery unverified (psmux.ts deliverNativeText).
it.runIf(process.platform === "win32")("Codex mode fails, so no Enter follows, when the pane stops reading its input", async () => {
  const { pid, files } = await startReader(0, 0);
  writeFileSync(files.payload, "never read");
  const started = Date.now();
  await expect(deliver(pid, files.payload)).rejects.toMatchObject({ stderr: expect.stringContaining("failed at drain;") });
  // 6 s with no progress, plus Windows PowerShell's start and Add-Type compile.
  expect(Date.now() - started).toBeLessThan(11_000);
}, 90_000);

// The keys it left would be read by the pane's shell, and an Enter after them would run them as a command.
it.runIf(process.platform === "win32")("Codex mode fails when the pane's program exits before it read every key", async () => {
  const { pid, files } = await startReader(3, 15, true);
  writeFileSync(files.payload, "x".repeat(60));
  await expect(deliver(pid, files.payload)).rejects.toMatchObject({ stderr: expect.stringContaining("failed at exited;") });
  expect(existsSync(files.lastRead)).toBe(true);
}, 90_000);

// It read every key, but the program that read them is gone: nothing confirms the message reached Codex.
it.runIf(process.platform === "win32")("Codex mode fails when the pane's program exits right after reading every key", async () => {
  const text = "x".repeat(20);
  const { pid, files } = await startReader(text.length, 0, true);
  writeFileSync(files.payload, text);
  await expect(deliver(pid, files.payload)).rejects.toMatchObject({ stderr: expect.stringContaining("failed at exited;") });
  expect(existsSync(files.lastRead)).toBe(true);
}, 90_000);

// An OpenRig Codex seat runs Codex under the pane's shell, whose process is the pane's. When Codex exits, the shell
// reads the keys it left, and an Enter after them would run them as a command: the script watches Codex (-WatchPid).
it.runIf(process.platform === "win32")("Codex mode fails when Codex exits under the pane's shell, which reads what it left", async () => {
  const { pid, files, child: codex } = await startReader(0, 0, false, true);
  writeFileSync(files.payload, "x".repeat(60));
  await expect(deliver(pid, files.payload, ["-WatchPid", String(codex), "-WatchStartedAt", await observedStart(codex!)]))
    .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("failed at exited;") });
  expect(existsSync(files.lastRead)).toBe(true);
}, 90_000);

// OpenRig passes the start time of the Codex it found. If that Codex exits and Windows gives its PID to another process
// before the script starts, the process at that PID started at another time: nothing is typed to it.
it.runIf(process.platform === "win32")("types nothing when the watched process didn't start when the Codex found did", async () => {
  const { pid, files } = await startReader(1, 0);
  writeFileSync(files.payload, "x");
  const observed = await observedStart(pid);
  // One microsecond off, the census's precision.
  const other = observed.replace(/\.(\d{7})Z$/, (_match, fraction: string) => {
    const ticks = Number(fraction);
    return `.${String(ticks >= 9_999_990 ? ticks - 10 : ticks + 10).padStart(7, "0")}Z`;
  });
  expect(other).not.toBe(observed);
  await expect(deliver(pid, files.payload, ["-WatchPid", String(pid), "-WatchStartedAt", other]))
    .rejects.toMatchObject({ code: 2, stderr: expect.stringContaining("failed at exited;") });
  expect(existsSync(files.lastRead)).toBe(false);
}, 90_000);

// PowerShell reads the same start time to 100 ns, so the script compares the two to the census's microsecond.
it.runIf(process.platform === "win32")("types to the watched process when it started when the Codex found did", async () => {
  const text = "x".repeat(5);
  const { pid, files } = await startReader(text.length, 0);
  writeFileSync(files.payload, text);
  await expect(deliver(pid, files.payload, ["-WatchPid", String(pid), "-WatchStartedAt", await observedStart(pid)]))
    .resolves.toMatchObject({ stderr: "" });
  await waitFor(() => existsSync(files.lastRead), 30_000);
}, 90_000);

// Without a start time, the script can't tell the Codex found from a later process given its PID.
it.runIf(process.platform === "win32")("types nothing when the watched process comes without a start time", async () => {
  const { pid, files } = await startReader(1, 0);
  writeFileSync(files.payload, "x");
  await expect(deliver(pid, files.payload, ["-WatchPid", String(pid)])).rejects.toMatchObject({ code: 2 });
  expect(existsSync(files.lastRead)).toBe(false);
}, 90_000);
