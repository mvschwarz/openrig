import { afterEach, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replaceWindowsFilePreservingMetadata } from "../src/domain/windows-owned-text.js";
import { windowsPowerShell } from "../src/domain/windows-executables.js";

// A Chinese account name on an English Windows leaves a TEMP the system ANSI code page cannot spell, and Add-Type's
// csc.exe cannot write the owned-text helper there. On a Chinese code page this passes without the fix too.
const callerTemp = { TEMP: process.env.TEMP, TMP: process.env.TMP };
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const run of cleanup.splice(0).reverse()) run();
  process.env.TEMP = callerTemp.TEMP;
  process.env.TMP = callerTemp.TMP;
});

it.runIf(process.platform === "win32")("replaces a text file with a Unicode TEMP", ctx => {
  const dir = mkdtempSync(join(tmpdir(), "openrig-owned-text-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, "config.json");
  const staging = join(dir, "config.json.new");
  writeFileSync(target, "old");
  writeFileSync(staging, "new");

  // Hosted Windows runners enable short names on the profile volume but not the workspace volume.
  const parent = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Temp") : tmpdir();
  const temp = mkdtempSync(join(parent, "用户 临时 "));
  cleanup.push(() => rmSync(temp, { recursive: true, force: true }));
  process.env.TEMP = temp;
  process.env.TMP = temp;

  // Check the volume independently of the helper under test. Short names can be disabled.
  const availability = execFileSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    $ansi = [Text.Encoding]::Default
    function CanSpell($path) { $path -and $ansi.GetString($ansi.GetBytes($path)) -ceq $path }
    if (-not (CanSpell $env:TEMP)) {
      $short = (New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:TEMP).ShortPath
      if (-not (CanSpell $short)) { 'unavailable' }
    }
  `], { encoding: "utf8", windowsHide: true, timeout: 10_000 });
  if (availability.trim() === "unavailable") ctx.skip("TEMP has no ANSI-representable long or short path");

  replaceWindowsFilePreservingMetadata(target, staging);
  expect(readFileSync(target, "utf8")).toBe("new");
}, 60000);
