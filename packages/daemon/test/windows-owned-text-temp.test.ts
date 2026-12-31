import { afterEach, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

/** A file's owner and this account, by SID. Read with .NET, not with the helper under test. */
function ownerOf(file: string): { owner: string; me: string } {
  const [me, owner] = execFileSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    [Console]::WriteLine([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
    [Console]::WriteLine([IO.File]::GetAccessControl($env:OWNED_FILE).GetOwner([Security.Principal.SecurityIdentifier]).Value)
  `], { encoding: "utf8", env: { ...process.env, OWNED_FILE: file }, windowsHide: true, timeout: 10_000 }).trimEnd().split(/\r?\n/);
  return { owner: owner!, me: me! };
}

// #5798. GitHub's Windows runner is an administrator shell, where a new file belongs to the Administrators group.
it.runIf(process.platform === "win32")("rig auth save takes a login that Administrators owns in an administrator shell, and names any other owner", async ctx => {
  const administrators = "S-1-5-32-544", system = "S-1-5-18";
  const home = mkdtempSync(join(tmpdir(), "openrig-login-owner-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const auth = join(home, "auth.json");
  const setOwner = (sid: string) => execFileSync("icacls", [auth, "/setowner", `*${sid}`], { windowsHide: true, timeout: 10_000, stdio: "pipe" });

  // A fresh copy of the modules: the helper the test above compiled went with its TEMP.
  vi.resetModules();
  const { authSave, authSwitch, codexAuthFileMode, resolveCodexHome } = await import("../src/domain/codex-auth.js");
  const paths = resolveCodexHome({ CODEX_HOME: home });
  writeFileSync(auth, "{}");
  if (ownerOf(auth).owner !== administrators) ctx.skip("not an administrator shell");

  expect(authSave(paths, "work")).toMatchObject({ ok: true });
  const saved = join(paths.profileDir, "work.json");
  const { owner, me } = ownerOf(saved);
  expect(owner).toBe(me); // the profile is this account's own, whoever owned the login
  expect(codexAuthFileMode(saved)).toBe("600");

  setOwner(system);
  const refused = authSave(paths, "theirs");
  expect(refused).toMatchObject({ ok: false, reason: "not_owner" });
  expect((refused as { detail: string }).detail).toContain(`icacls "${auth}" /setowner "`);
  expect((refused as { detail: string }).detail).toContain("leave it and sign in with rig auth login");
  expect(existsSync(join(paths.profileDir, "theirs.json"))).toBe(false);

  setOwner(me);
  expect(authSave(paths, "mine")).toMatchObject({ ok: true });

  // A switch still takes only a profile of this account's own.
  execFileSync("icacls", [saved, "/setowner", `*${administrators}`], { windowsHide: true, timeout: 10_000, stdio: "pipe" });
  rmSync(auth);
  expect(authSwitch(paths, "work")).toEqual({ ok: false, reason: "io_error" });
}, 60000);
