import { execFile } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { readNativeExecutablePaths } from "../src/domain/native-process-executable.js";
import { windowsPowerShell } from "../src/domain/windows-executables.js";

it.runIf(process.platform === "win32")("reads the current executable with a Unicode Windows TEMP", async ctx => {
  const dir = mkdtempSync(join(tmpdir(), "openrig-临时-"));
  try {
    vi.stubEnv("TEMP", dir);
    vi.stubEnv("TMP", dir);
    // Probe the host independently of the helper under test. Some volumes have no usable short names.
    const { stdout } = await promisify(execFile)(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", `
      $ansi = [Text.Encoding]::Default
      function CanSpell($path) { $path -and $ansi.GetString($ansi.GetBytes($path)) -ceq $path }
      if (CanSpell $env:TEMP) { 'usable' } else {
        try { $short = (New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:TEMP).ShortPath }
        catch { $short = $null }
        if (CanSpell $short) { 'usable' } else { 'unavailable' }
      }
    `], { windowsHide: true, timeout: 10_000 });
    if (stdout.trim() === "unavailable") ctx.skip("TEMP has no ANSI-representable long or short path");
    const paths = await readNativeExecutablePaths([process.pid]);
    expect(paths.get(process.pid)).toBe(realpathSync.native(process.execPath));
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
