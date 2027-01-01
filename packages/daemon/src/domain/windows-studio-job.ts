import { spawn } from "node:child_process";
import os from "node:os";
import { ADD_TYPE_IN_MEMORY } from "./windows-add-type-temp.js";
import { windowsPowerShell } from "./windows-executables.js";

/** The PowerShell keeper holds the only handle to the helper's kill-on-close job. */
export interface WindowsHelperJob {
  contained: Promise<boolean>;
  /** Cancels pending assignment or ends the job. True only on an empty-job report. */
  stop(): Promise<boolean>;
  readonly keeperExited: boolean;
  /** The keeper reported the job empty. */
  readonly reportedEmpty: boolean;
  /** The keeper exited saying processes remained 30 s after it ended the job. */
  readonly processesRemained: boolean;
  failure(): string;
}

const PROCESSES_REMAIN = 3; // the keeper's exit code

const keeperScript = (pid: number) => String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
${ADD_TYPE_IN_MEMORY}
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Threading;
public static class OpenRigStudioJob {
  [StructLayout(LayoutKind.Sequential)] struct BASIC_LIMITS {
    public long processTime,jobTime; public uint flags; public UIntPtr minWorking,maxWorking;
    public uint activeProcesses; public UIntPtr affinity; public uint priority,scheduling;
  }
  [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS { public ulong rOps,wOps,oOps,rBytes,wBytes,oBytes; }
  [StructLayout(LayoutKind.Sequential)] struct EXTENDED_LIMITS {
    public BASIC_LIMITS basic; public IO_COUNTERS io; public UIntPtr processMemory,jobMemory,peakProcess,peakJob;
  }
  [StructLayout(LayoutKind.Sequential)] struct ACCOUNTING {
    public long user,kernel,periodUser,periodKernel; public uint pageFaults,total,active,terminated;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateJobObjectW(IntPtr security,string name);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int info,ref EXTENDED_LIMITS data,int size);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job,int info,out ACCOUNTING data,int size,IntPtr returned);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access,bool inherit,int pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateJobObject(IntPtr job,uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  static IntPtr job = IntPtr.Zero;
  static void Check(bool ok) { if(!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
  public static bool Contain(int pid) {
    job=CreateJobObjectW(IntPtr.Zero,null); Check(job!=IntPtr.Zero);
    var limits=new EXTENDED_LIMITS(); limits.basic.flags=0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    Check(SetInformationJobObject(job,9,ref limits,Marshal.SizeOf(typeof(EXTENDED_LIMITS))));
    var process=OpenProcess(0x0101,false,pid); // PROCESS_TERMINATE | PROCESS_SET_QUOTA
    Check(process!=IntPtr.Zero);
    try {
      Console.WriteLine("opened");
      if(Console.ReadLine()!="assign") return false;
      Check(AssignProcessToJobObject(job,process));
      return true;
    } finally { CloseHandle(process); }
  }
  public static bool Stop(int ms) {
    Check(TerminateJobObject(job,1));
    int start=Environment.TickCount;
    while(true) {
      ACCOUNTING now; Check(QueryInformationJobObject(job,1,out now,Marshal.SizeOf(typeof(ACCOUNTING)),IntPtr.Zero));
      if(now.active==0) return true;
      if(unchecked(Environment.TickCount-start)>=ms) return false;
      Thread.Sleep(10);
    }
  }
}
'@
try { if (![OpenRigStudioJob]::Contain(${pid})) { exit 0 } }
catch { [Console]::Error.WriteLine('OpenRig Studio job: ' + $_.Exception.Message); exit 125 }
[Console]::Out.WriteLine('contained')
# Stop on request or if Core closes the pipe.
$null = [Console]::In.ReadLine()
if ([OpenRigStudioJob]::Stop(30000)) { [Console]::Out.WriteLine('empty'); exit 0 }
[Console]::Error.WriteLine('OpenRig Studio job: processes remain 30 s after the job was ended')
exit ${PROCESSES_REMAIN}
`;

export function containWindowsHelper(pid: number): WindowsHelperJob {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new TypeError(`Invalid Studio helper pid ${pid}`);
  let failure = "";
  let said = "";
  let reportedEmpty = false;
  let contained!: (value: boolean) => void;
  let empty!: (value: boolean) => void;
  const result = { contained: new Promise<boolean>(resolve => { contained = resolve; }), empty: new Promise<boolean>(resolve => { empty = resolve; }) };
  const keeper = spawn(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(keeperScript(pid), "utf16le").toString("base64")],
    { cwd: os.tmpdir(), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  // A failed spawn can return without stdio before emitting its error.
  const ended = (error?: Error) => {
    if (error) failure ||= error.message;
    contained(false);
    empty(false);
  };
  keeper.once("error", ended);
  keeper.once("close", () => ended());
  // A keeper stuck in Add-Type cannot read a cancellation from stdin.
  const timeout = setTimeout(() => { failure ||= "job assignment timed out"; keeper.kill(); }, 30_000).unref();
  void result.contained.then(() => clearTimeout(timeout));
  let stopping = false;
  keeper.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    said += chunk;
    const lines = said.split(/\r?\n/);
    said = lines.pop()!;
    // Core cancels on helper exit. Approve only the handle already opened, never a later PID lookup.
    if (lines.includes("opened") && !stopping) keeper.stdin.write("assign\n");
    if (lines.includes("contained")) contained(true);
    if (lines.includes("empty")) { reportedEmpty = true; empty(true); }
  });
  keeper.stderr?.setEncoding("utf8").on("data", (chunk: string) => { failure = (failure + chunk).slice(-2000); });
  keeper.stdin?.on("error", () => { /* A closed pipe can race the keeper's exit. */ });
  return {
    contained: result.contained,
    stop: () => {
      if (!stopping) keeper.stdin?.end("stop\n");
      stopping = true;
      return result.empty;
    },
    get keeperExited() { return keeper.exitCode !== null || keeper.signalCode !== null; },
    get reportedEmpty() { return reportedEmpty; },
    get processesRemained() { return keeper.exitCode === PROCESSES_REMAIN; },
    failure: () => failure.trim(),
  };
}
