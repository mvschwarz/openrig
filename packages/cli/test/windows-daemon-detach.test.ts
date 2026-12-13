import { afterEach, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ADD_TYPE_TEMP, windowsPowerShell } from "@openrig/daemon/windows-launch";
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
// Everything below runs the real script in Windows PowerShell, so it only runs on Windows.
const callerTemp = { TEMP: process.env.TEMP, TMP: process.env.TMP };
afterEach(() => { process.env.TEMP = callerTemp.TEMP; process.env.TMP = callerTemp.TMP; });

const nonAnsiName = "用户 临时 ";
// Represented by cp1252 and cp936 but not ASCII; an account such as José on an English Windows.
const ansiName = "José temp ";
// Spelled by no single- or double-byte code page, so it needs the 8.3 name wherever the ANSI code page is not UTF-8.
const unspellableName = "temp \u{1F600} ";

async function withTemp<T>(prefix: string, run: (temp: string) => Promise<T>): Promise<T> {
  const temp = await mkdtemp(path.join(os.tmpdir(), prefix));
  process.env.TEMP = temp; process.env.TMP = temp;
  try { return await run(temp); } finally { await rm(temp, { recursive: true }); }
}
const withNonAnsiTemp = <T>(run: (temp: string) => Promise<T>) => withTemp(nonAnsiName, run);

const run = promisify(execFile);
const base64 = (text: string) => Buffer.from(text, "utf16le").toString("base64");
const powershell = (script: string, env: Record<string, string>) =>
  run(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-EncodedCommand", base64(script)], { encoding: "utf8", windowsHide: true, timeout: 30000, env: { ...process.env, ...env } });

/** Whether the process ANSI code page spells the text, asked of Windows PowerShell itself. */
async function ansiSpells(text: string): Promise<boolean> {
  const { stdout } = await powershell("$t=[Environment]::GetEnvironmentVariable('OPENRIG_TEST_TEXT');$a=[Text.Encoding]::Default;[Console]::Write($(if($a.GetString($a.GetBytes($t)) -ceq $t){'yes'}else{'no'}))", { OPENRIG_TEST_TEXT: text });
  return stdout === "yes";
}

/** Run only the TEMP preamble in Windows PowerShell and report the TEMP/TMP that Add-Type would then see. */
async function addTypeTemp(temp: string, tmp = temp, before = "") {
  const report = "[Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -Compress @{temp=$env:TEMP;tmp=$env:TMP}))))";
  const { stdout, stderr } = await powershell(`$ProgressPreference='SilentlyContinue';$ErrorActionPreference='Stop'\n${before}${ADD_TYPE_TEMP}\n${report}`, { TEMP: temp, TMP: tmp });
  return { seen: JSON.parse(Buffer.from(stdout, "base64").toString("utf8")) as { temp: string; tmp: string }, stderr };
}

// A volume without 8.3 names makes the real lookup answer with the long path. Running the unmodified script with the
// lookup standing in for that answer is a simulation inside real Windows PowerShell, not a run on such a volume.
const noShortName = "function New-Object{param([string]$ComObject) [pscustomobject]@{}|Add-Member -MemberType ScriptMethod -Name GetFolder -Value {param($d) [pscustomobject]@{ShortPath=$d}} -PassThru}\n";

it.runIf(process.platform === "win32")("probes the kill-on-close job with a non-ANSI TEMP", async () => {
  await withNonAnsiTemp(async () => { expect(typeof await windowsDaemonJobNeedsBreakaway()).toBe("boolean"); });
}, 30000);

it.runIf(process.platform === "win32")("starts through breakaway with a non-ANSI TEMP and hands it on unchanged", async () => {
  await withNonAnsiTemp(async temp => {
    const result = await runWindowsBreakawayCommand(process.execPath, ["-e", "process.stdout.write(JSON.stringify({temp:process.env.TEMP,tmp:process.env.TMP}))"]);
    expect(JSON.parse(result.stdout)).toEqual({ temp, tmp: temp });
  });
}, 30000);

it.runIf(process.platform === "win32")("starts with an ANSI-representable non-ASCII TEMP and hands it on unchanged", async ctx => {
  if (!await ansiSpells(ansiName)) ctx.skip();
  await withTemp(ansiName, async temp => {
    expect(typeof await windowsDaemonJobNeedsBreakaway()).toBe("boolean");
    const result = await runWindowsBreakawayCommand(process.execPath, ["-e", "process.stdout.write(JSON.stringify({temp:process.env.TEMP,tmp:process.env.TMP}))"]);
    expect(JSON.parse(result.stdout)).toEqual({ temp, tmp: temp });
    expect(result.stderr).toBe("");
  });
}, 60000);

it.runIf(process.platform === "win32")("keeps a TEMP the ANSI code page can spell, even though it is not ASCII", async ctx => {
  if (!await ansiSpells(ansiName)) ctx.skip();
  await withTemp(ansiName, async temp => {
    const { seen, stderr } = await addTypeTemp(temp);
    expect(seen).toEqual({ temp, tmp: temp });
    expect(stderr).toBe("");
  });
}, 30000);

it.runIf(process.platform === "win32")("points TEMP and TMP at the 8.3 name when the ANSI code page cannot spell them", async ctx => {
  if (await ansiSpells(unspellableName)) ctx.skip();
  await withTemp(unspellableName, async temp => {
    const { seen, stderr } = await addTypeTemp(temp);
    expect(seen.temp).toMatch(/^[\x20-\x7e]+$/);
    expect(seen.tmp).toBe(seen.temp);
    expect(seen.temp).not.toBe(temp);
    expect(stderr).toBe("");
  });
}, 30000);

it.runIf(process.platform === "win32")("keeps the original TEMP and warns when the short-path lookup fails", async ctx => {
  if (await ansiSpells(unspellableName)) ctx.skip();
  // The lookup only accepts a folder, so a file named like a TEMP makes the real lookup throw.
  const notAFolder = path.join(os.tmpdir(), `${unspellableName}${process.pid}.txt`);
  await writeFile(notAFolder, "");
  try {
    const { seen, stderr } = await addTypeTemp(notAFolder);
    expect(seen).toEqual({ temp: notAFolder, tmp: notAFolder });
    expect(stderr).toMatch(/openrig: TEMP \(.*\) cannot be spelled in the ANSI code page and has no 8\.3 name/);
  } finally { await rm(notAFolder); }
}, 30000);

it.runIf(process.platform === "win32")("keeps the original TEMP and warns when no 8.3 name exists for the folder", async ctx => {
  if (await ansiSpells(unspellableName)) ctx.skip();
  await withTemp(unspellableName, async temp => {
    const { seen, stderr } = await addTypeTemp(temp, temp, noShortName);
    expect(seen).toEqual({ temp, tmp: temp });
    expect(stderr).toMatch(/openrig: TEMP .* no 8\.3 name/);
    expect(stderr).toMatch(/openrig: TMP .* no 8\.3 name/);
  });
}, 30000);
