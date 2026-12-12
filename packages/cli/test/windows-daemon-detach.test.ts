import { afterEach, expect, it } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runWindowsBreakawayCommand, windowsDaemonJobNeedsBreakaway } from "../src/windows-daemon-detach.js";

it.runIf(process.platform === "win32")("preserves native CLI arguments, cwd and caller temp through breakaway startup", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "daemon O'Brien 中文 "));
  const script = path.join(root, "owned child.cjs");
  await writeFile(script, "process.stdout.write(JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),temp:process.env.TEMP,payload:process.env.OPENRIG_DAEMON_DETACH_PAYLOAD}));");
  try {
    const args = ["quoted \"value\"", "中文 space", "trailing\\"];
    const result = await runWindowsBreakawayCommand(process.execPath, [script, ...args], root);
    expect(JSON.parse(result.stdout)).toEqual({ args, cwd: root, temp: process.env.TEMP });
    expect(result.stderr).toBe("");
  } finally { await rm(root, { recursive: true }); }
}, 15000);

it.runIf(process.platform === "win32")("propagates the startup CLI failure without launching a fallback", async () => {
  await expect(runWindowsBreakawayCommand(process.execPath, ["-e", "process.stderr.write('owned-startup-failure');process.exit(7)"]))
    .rejects.toMatchObject({ code: 7, stderr: expect.stringContaining("owned-startup-failure") });
}, 15000);

// Windows PowerShell's Add-Type compiles through csc.exe, which cannot write under a TEMP its ANSI code page cannot spell.
// A Chinese account name on an English Windows is such a TEMP; on a Chinese code page these pass without the fix too.
const callerTemp = { TEMP: process.env.TEMP, TMP: process.env.TMP };
afterEach(() => { process.env.TEMP = callerTemp.TEMP; process.env.TMP = callerTemp.TMP; });

async function withNonAnsiTemp<T>(run: (temp: string) => Promise<T>): Promise<T> {
  const temp = await mkdtemp(path.join(os.tmpdir(), "\u7528\u6237 \u4e34\u65f6 "));
  process.env.TEMP = temp; process.env.TMP = temp;
  try { return await run(temp); } finally { await rm(temp, { recursive: true }); }
}

it.runIf(process.platform === "win32")("probes the kill-on-close job with a non-ANSI TEMP", async () => {
  await withNonAnsiTemp(async () => { expect(typeof await windowsDaemonJobNeedsBreakaway()).toBe("boolean"); });
}, 30000);

it.runIf(process.platform === "win32")("starts through breakaway with a non-ANSI TEMP and hands it on unchanged", async () => {
  await withNonAnsiTemp(async temp => {
    const result = await runWindowsBreakawayCommand(process.execPath, ["-e", "process.stdout.write(JSON.stringify({temp:process.env.TEMP,tmp:process.env.TMP}))"]);
    expect(JSON.parse(result.stdout)).toEqual({ temp, tmp: temp });
  });
}, 30000);
