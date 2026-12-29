# The pane's shell (-TargetPid) can outlive Codex (-WatchPid) and read any keys left in the console.
# -WatchStartedAt is the start time of the Codex OpenRig found, as the Windows census read it.
param([Parameter(Mandatory=$true)][int]$TargetPid,
      [int]$WatchPid = 0,
      [string]$WatchStartedAt,
      [string]$PayloadFile,
      [ValidateSet('bracketed','codex','codex-clear')][string]$Mode = 'bracketed')
$ErrorActionPreference = 'Stop'
$failureCode = 2 # No write attempted.
$phase = 'read'
function Test-Reader { try { $p = Get-Process -Id $readerPid; -not $p.HasExited -and $p.StartTime.ToUniversalTime().Ticks -eq $readerBirth } catch { $false } }
try {
  $birth = (Get-Process -Id $TargetPid).StartTime.ToUniversalTime().Ticks
  $readerPid = if ($WatchPid) { $WatchPid } else { $TargetPid }
  $readerBirth = (Get-Process -Id $readerPid).StartTime.ToUniversalTime().Ticks
  if ($WatchPid) {
    # Windows may have given Codex's PID to another process. The census reads to the microsecond (10 ticks), PowerShell
    # to the tick. A missing start time fails here too.
    $found = [DateTimeOffset]::Parse($WatchStartedAt, [Globalization.CultureInfo]::InvariantCulture).UtcTicks
    if (($readerBirth - $readerBirth % 10) -ne ($found - $found % 10)) { $phase = 'exited'; throw 'Reader changed' }
  }
  $text = if ($Mode -eq 'codex-clear') { [char]21 } else { [IO.File]::ReadAllText($PayloadFile, [Text.Encoding]::UTF8) }
  $phase = 'compile'
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class OpenRigConsoleInput {
  [StructLayout(LayoutKind.Sequential)] public struct KeyEvent {
    public int Down; public ushort Repeat, VirtualKey, Scan, Character; public uint Control;
  }
  [StructLayout(LayoutKind.Explicit, Size=20)] public struct InputRecord {
    [FieldOffset(0)] public ushort Type;
    [FieldOffset(4)] public KeyEvent Key;
  }
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern bool WriteConsoleInputW(IntPtr handle, InputRecord[] records, uint count, out uint written);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool GetNumberOfConsoleInputEvents(IntPtr handle, out uint count);
  public static void Write(IntPtr handle, string text, bool codex) {
    for (int start=0; start<text.Length; start+=2048) {
      int count=Math.Min(2048, text.Length-start);
      var records=new InputRecord[count];
      for (int i=0;i<count;i++) {
        char character=text[start+i];
        // Crossterm's native Windows backend reads key events, not VT paste
        // delimiters. Shift+Return inserts a literal newline in Codex's composer.
        records[i]=new InputRecord { Type=1, Key=new KeyEvent {
          Down=1,Repeat=1,Character=(ushort)(codex && character=='\n' ? '\r' : character),
          VirtualKey=(ushort)(codex && character=='\n' ? 13 : codex && character==21 ? 85 : 0),
          Control=(uint)(codex && character=='\n' ? 16 : codex && character==21 ? 8 : 0)
        }};
      }
      uint written;
      if (!WriteConsoleInputW(handle,records,(uint)count,out written) || written != count)
        throw new InvalidOperationException("Console input write incomplete");
    }
  }
}
'@
  $phase = 'attach'
  if ((Get-Process -Id $TargetPid).StartTime.ToUniversalTime().Ticks -ne $birth) { throw 'Target changed' }
  [OpenRigConsoleInput]::FreeConsole() | Out-Null
  if (-not [OpenRigConsoleInput]::AttachConsole([uint32]$TargetPid)) { throw 'Console attach failed' }
  $phase = 'open'
  $handle = [OpenRigConsoleInput]::CreateFileW('CONIN$', [uint32]3221225472, 3, [IntPtr]::Zero, 3, 0, [IntPtr]::Zero)
  if ($handle -eq [IntPtr]::new(-1)) { throw 'Console input unavailable' }
  try {
    if ((Get-Process -Id $TargetPid).StartTime.ToUniversalTime().Ticks -ne $birth) { throw 'Target changed' }
    $phase = 'write'
    $codex = $Mode -ne 'bracketed'
    $payload = if ($codex) { $text } else { [char]27 + '[200~' + $text + [char]27 + '[201~' }
    if ($Mode -eq 'codex' -and -not (Test-Reader)) { $phase = 'exited'; throw 'Target exited' }
    $failureCode = 1
    [OpenRigConsoleInput]::Write($handle, $payload, $codex)
    if ($Mode -eq 'codex') {
      # Codex can treat Enter during a paste as a newline. Wait for an empty queue before the quiet period.
      $phase = 'drain'
      $left = [uint32]0
      $fewest = [uint32]::MaxValue
      $reading = [Diagnostics.Stopwatch]::StartNew()
      $progress = 0
      while ($true) {
        if (-not [OpenRigConsoleInput]::GetNumberOfConsoleInputEvents($handle, [ref]$left)) { throw 'Input count unavailable' }
        if ($left -eq 0) { break }
        if (-not (Test-Reader)) { $phase = 'exited'; throw 'Target exited' }
        if ($left -lt $fewest) { $fewest = $left; $progress = $reading.ElapsedMilliseconds }
        if ($reading.ElapsedMilliseconds - $progress -gt 6000) { throw 'Target stopped reading' }
        Start-Sleep -Milliseconds 20
      }
    }
    if ($codex) { Start-Sleep -Milliseconds 250 }
    if ($Mode -eq 'codex' -and -not (Test-Reader)) { $phase = 'exited'; throw 'Target exited' }
  } finally { [OpenRigConsoleInput]::CloseHandle($handle) | Out-Null; [OpenRigConsoleInput]::FreeConsole() | Out-Null }
} catch {
  # Diagnostics must never echo payload, credentials or launcher arguments.
  [Console]::Error.WriteLine("Windows console delivery failed at $phase; no successful delivery receipt.")
  exit $failureCode
}
