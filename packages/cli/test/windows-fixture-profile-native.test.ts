import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { windowsPowerShell } from "@openrig/daemon/windows-launch";

// The test setup points USERPROFILE at the fixture's own user home. Windows PowerShell looks up the user's local
// application folder under it and keeps its module cache there; when that folder was missing it got an empty path and
// wrote `Microsoft\Windows\PowerShell\...` into its working folder, which left a Microsoft folder in packages/cli.
it.runIf(process.platform === "win32")("Windows PowerShell started by a test keeps its own files out of the working folder", () => {
  const cwd = mkdtempSync(join(tmpdir(), "fixture-profile-"));
  try {
    // Get-Process loads a module on demand, which is what writes PowerShell's module cache.
    const script = "[Console]::OutputEncoding=[Text.UTF8Encoding]::new(); Get-Process -Id $PID | Out-Null; [Console]::Write([Environment]::GetFolderPath('LocalApplicationData'))";
    const local = execFileSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { cwd, encoding: "utf8", windowsHide: true, timeout: 30_000 });
    expect(local).not.toBe("");
    expect(realpathSync.native(local)).toBe(realpathSync.native(join(process.env.USERPROFILE!, "AppData", "Local")));
    expect(readdirSync(cwd)).toEqual([]);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}, 40_000);
