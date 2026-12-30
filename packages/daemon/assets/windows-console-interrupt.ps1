# Windows refused taskkill without /F for Claude Code in a console. Seats can inherit "ignore Ctrl+C" from the detached daemon.
# Ctrl+Break reaches the whole console, so use it only when closing the pane.
# Detaching early lost the event for everyone. Wait for our own copy, then detach before the console closes.
param([Parameter(Mandatory=$true)][int]$PanePid,
      [Parameter(Mandatory=$true)][int]$TargetPid,
      [Parameter(Mandatory=$true)][string]$PaneStartedAt,
      [Parameter(Mandatory=$true)][string]$TargetStartedAt,
      [Parameter(Mandatory=$true)][int]$CallerPid,
      [hashtable]$AddTypeArgs = @{})
$ErrorActionPreference = 'Stop'
# Match the microsecond precision of Win32_Process.CreationDate in the census.
function StartStamp($process) {
  $process.StartTime.ToUniversalTime().ToString('o') -replace '\dZ$', '0Z'
}
$phase = 'compile'
try {
  Add-Type @AddTypeArgs -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Threading;
public static class OpenRigConsoleInterrupt {
  [DllImport("kernel32.dll")] public static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint GetConsoleProcessList([Out] uint[] processes, uint capacity);
  delegate bool Handler(uint ctrlEvent);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetConsoleCtrlHandler(Handler handler, bool add);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GenerateConsoleCtrlEvent(uint ctrlEvent, uint group);
  static readonly ManualResetEvent Seen = new ManualResetEvent(false);
  static readonly Handler Survive = ctrlEvent => { if (ctrlEvent == 1) Seen.Set(); return true; };
  public static void Send() {
    if (!SetConsoleCtrlHandler(Survive, true)) throw new InvalidOperationException("Own handler unavailable");
    if (!GenerateConsoleCtrlEvent(1, 0)) throw new InvalidOperationException("Event not sent");
  }
  public static void Confirm() {
    if (!Seen.WaitOne(3000)) throw new InvalidOperationException("Event not confirmed");
    FreeConsole();
  }
  public static uint[] Members() {
    for (uint capacity = 64; ; ) {
      var members = new uint[capacity];
      uint count = GetConsoleProcessList(members, capacity);
      if (count == 0) throw new InvalidOperationException("Console members unavailable");
      if (count > capacity) { capacity = count; continue; }
      Array.Resize(ref members, (int)count);
      return members;
    }
  }
}
'@
  $phase = 'attach'
  [OpenRigConsoleInterrupt]::FreeConsole() | Out-Null
  if (-not [OpenRigConsoleInterrupt]::AttachConsole([uint32]$PanePid)) { throw 'Console attach failed' }
  $members = [OpenRigConsoleInterrupt]::Members()
  $phase = 'own-console'
  if ($members -contains [uint32]$CallerPid) { throw 'The caller is on this console' }
  $phase = 'target'
  if ($members -notcontains [uint32]$TargetPid) { throw 'The program is not on this console' }
  $phase = 'identity'
  $pane = Get-Process -Id $PanePid
  if ($PanePid -ne $TargetPid -and $pane.ProcessName -notin 'powershell', 'pwsh') { throw 'Not a PowerShell pane' }
  if ((StartStamp $pane) -cne $PaneStartedAt) { throw 'Pane changed' }
  if ((StartStamp (Get-Process -Id $TargetPid)) -cne $TargetStartedAt) { throw 'Target changed' }
  $phase = 'send'
  [OpenRigConsoleInterrupt]::Send()
  $phase = 'confirm'
  [OpenRigConsoleInterrupt]::Confirm()
} catch {
  if ($phase -ne 'confirm') {
    [Console]::Error.WriteLine("Windows console interrupt refused at $phase.")
    exit 2
  }
  [Console]::Error.WriteLine("Ctrl+Break delivery was not confirmed.")
  exit 1
}
