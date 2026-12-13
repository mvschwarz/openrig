import { afterEach, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readWindowsFileHolders } from "../src/windows-file-holders.js";

// A Chinese account name on an English Windows leaves a TEMP the system ANSI code page cannot spell, and Add-Type's
// csc.exe cannot write its output there. On a Chinese code page this passes without the fix too.
const callerTemp = { TEMP: process.env.TEMP, TMP: process.env.TMP };
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const run of cleanup.splice(0).reverse()) run();
  process.env.TEMP = callerTemp.TEMP;
  process.env.TMP = callerTemp.TMP;
});

it.runIf(process.platform === "win32")("names the process holding a file when TEMP is a folder the ANSI code page cannot spell", async () => {
  const dir = mkdtempSync(join(tmpdir(), "openrig-holder-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "held.db");
  writeFileSync(file, "");
  const holder = spawn(process.execPath, ["-e", "require('node:fs').openSync(process.argv[1],'r');console.log('open');setInterval(()=>{},1000)", file],
    { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
  cleanup.push(() => { holder.kill(); });
  await once(holder.stdout, "data");

  const temp = mkdtempSync(join(tmpdir(), "用户 临时 "));
  cleanup.push(() => rmSync(temp, { recursive: true, force: true }));
  process.env.TEMP = temp;
  process.env.TMP = temp;

  const holders = await readWindowsFileHolders(file);
  expect(holders.map(row => row.pid)).toContain(holder.pid);
}, 60000);
