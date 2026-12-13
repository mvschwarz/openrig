import { afterEach, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replaceWindowsFilePreservingMetadata } from "../src/domain/windows-owned-text.js";

// A Chinese account name on an English Windows leaves a TEMP the system ANSI code page cannot spell, and Add-Type's
// csc.exe cannot write the owned-text helper there. On a Chinese code page this passes without the fix too.
const callerTemp = { TEMP: process.env.TEMP, TMP: process.env.TMP };
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const run of cleanup.splice(0).reverse()) run();
  process.env.TEMP = callerTemp.TEMP;
  process.env.TMP = callerTemp.TMP;
});

it.runIf(process.platform === "win32")("replaces a text file when TEMP is a folder the ANSI code page cannot spell", () => {
  const dir = mkdtempSync(join(tmpdir(), "openrig-owned-text-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, "config.json");
  const staging = join(dir, "config.json.new");
  writeFileSync(target, "old");
  writeFileSync(staging, "new");

  const temp = mkdtempSync(join(tmpdir(), "用户 临时 "));
  cleanup.push(() => rmSync(temp, { recursive: true, force: true }));
  process.env.TEMP = temp;
  process.env.TMP = temp;

  replaceWindowsFilePreservingMetadata(target, staging);
  expect(readFileSync(target, "utf8")).toBe("new");
}, 60000);
