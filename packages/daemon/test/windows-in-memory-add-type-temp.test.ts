import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { powershellQuote, renderWindowsManagedLaunch } from "../src/adapters/windows-launch.js";
import { claudeSeatTokenStep } from "../src/domain/claude-seat-token.js";
import { windowsPowerShell } from "../src/domain/windows-executables.js";
import { spawnWindowsJobProcess } from "../src/domain/windows-job-process.js";

const cleanup: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});

function powershellArgs(script: string): string[] {
  return ["-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from(`$ErrorActionPreference='Stop'\n$ProgressPreference='SilentlyContinue'\n${script}`, "utf16le").toString("base64")];
}

function fixture() {
  // The profile's TEMP can have short names even when the test runner's TEMP does not.
  const parent = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Temp") : tmpdir();
  const temp = mkdtempSync(join(parent, "openrig-用户 临时-"));
  cleanup.push(temp);
  // Keep PowerShell's profile and module lookup paths when overriding the compiler's TEMP.
  const { SystemRoot, USERPROFILE, APPDATA, LOCALAPPDATA, PSModulePath } = process.env;
  const env = { SystemRoot, USERPROFILE, APPDATA, LOCALAPPDATA, PSModulePath, TEMP: temp, TMP: temp };
  const usableShortName = execFileSync(windowsPowerShell(), powershellArgs(String.raw`
$ansi=[Text.Encoding]::Default
$path=$env:TEMP
if($ansi.GetString($ansi.GetBytes($path)) -ceq $path){exit}
$nested=[IO.Directory]::CreateDirectory([IO.Path]::Combine($path,'openrig-test-scratch')).FullName
$fso=[Activator]::CreateInstance([type]::GetTypeFromProgID('Scripting.FileSystemObject'))
foreach($dir in @($path,$nested)){
  $short=$fso.GetFolder($dir).ShortPath
  if(!$short -or $ansi.GetString($ansi.GetBytes($short)) -cne $short){exit}
}
[Console]::Write('yes')
`), { env, encoding: "utf8", timeout: 10000, windowsHide: true });
  return { temp, env, usableShortName: usableShortName === "yes" };
}

it.runIf(process.platform === "win32")("runs a Windows job probe with its original Unicode TEMP", async ctx => {
  const { temp, env, usableShortName } = fixture();
  if (!usableShortName) { ctx.skip("Requires a non-ANSI TEMP with an ANSI-compatible short name"); return; }
  vi.stubEnv("TEMP", temp);
  vi.stubEnv("TMP", temp);
  const job = spawnWindowsJobProcess(process.execPath,
    ["-e", "process.stdout.write(process.env.TEMP === process.argv[1] ? 'probe ran' : 'changed TEMP')", temp],
    { cwd: temp, env, stdio: "pipe" });
  let stdout = "";
  let stderr = "";
  job.stdout!.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  job.stderr!.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const timer = setTimeout(() => job.kill(), 10000);
  try {
    const [code] = await once(job, "close");
    expect(code, stderr).toBe(0);
    expect(stdout).toBe("probe ran");
  } finally {
    clearTimeout(timer);
  }
}, 30000);

it.runIf(process.platform === "win32").for(["powershell.exe", "pwsh.exe"])("%s applies a private key file with Unicode TEMP and preserves the launched child's TEMP", (shell, ctx) => {
  const desktop = shell === "powershell.exe";
  const { temp, env, usableShortName } = fixture();
  if (desktop && !usableShortName) { ctx.skip("Requires a non-ANSI TEMP with an ANSI-compatible short name"); return; }
  const tokenFile = join(temp, "synthetic-key.txt");
  writeFileSync(tokenFile, "synthetic-test-key\r\n");
  const tokenStep = claudeSeatTokenStep({ label: "synthetic", tokenFile, kind: "api-key" }, powershellQuote, { platform: "win32" });
  const launch = renderWindowsManagedLaunch(process.execPath, ["-e", `process.exit(
    process.env.ANTHROPIC_API_KEY === 'synthetic-test-key' && process.env.TEMP === process.cwd() &&
    process.env.TMP === process.cwd() ? 0 : 42)`], temp, {}, ["TEMP", "TMP", "SystemRoot"], tokenStep);
  const result = spawnSync(desktop ? windowsPowerShell() : shell, powershellArgs(String.raw`
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
$acl=New-Object Security.AccessControl.FileSecurity
$acl.SetOwner($sid)
$acl.SetAccessRuleProtection($true,$false)
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','Allow'))
# Avoid loading the pane's Microsoft.PowerShell.Security module in a different shell.
$file=[IO.FileInfo]::new($env:OPENRIG_TEST_KEY_FILE)
if($file.PSObject.Methods['SetAccessControl']){$file.SetAccessControl($acl)}
else{[IO.FileSystemAclExtensions]::SetAccessControl($file,$acl)}
$originalTemp=$env:TEMP
$originalTmp=$env:TMP
${launch}
if($env:TEMP -cne $originalTemp -or $env:TMP -cne $originalTmp){throw 'Compiler TEMP escaped into the launch shell'}
exit $LASTEXITCODE
`), { env: { ...env, OPENRIG_TEST_KEY_FILE: tokenFile }, encoding: "utf8", timeout: 15000, windowsHide: true });
  if (!desktop && !process.env.CI && (result.error as NodeJS.ErrnoException)?.code === "ENOENT") {
    ctx.skip("PowerShell 7 is not installed");
    return;
  }
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
}, 30000);
