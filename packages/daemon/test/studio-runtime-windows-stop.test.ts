// Exercise the Windows jobs that own Studio helpers and their descendants.
import { afterEach, expect, it, vi } from "vitest";
import { once } from "node:events";
import { mkdtemp, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { ChildProcess, execFileSync, fork, spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { ADD_TYPE_IN_MEMORY } from "../src/domain/windows-add-type-temp.js";
import { windowsPowerShell } from "../src/domain/windows-executables.js";
import { startStudioRuntime } from "../src/domain/studio-runtime.js";
import { containWindowsHelper, type WindowsHelperJob } from "../src/domain/windows-studio-job.js";

// Keep handles to the real helpers and keepers, including when startup throws.
vi.mock("node:child_process", async (original) => {
  const real = await original<typeof import("node:child_process")>();
  return { ...real, fork: vi.fn(real.fork), spawn: vi.fn(real.spawn) };
});

const keeper = vi.hoisted(() => ({ standIn: null as null | ((pid: number) => WindowsHelperJob) }));
vi.mock("../src/domain/windows-studio-job.js", async (original) => {
  const real = await original<typeof import("../src/domain/windows-studio-job.js")>();
  return { ...real, containWindowsHelper: (pid: number) => keeper.standIn?.(pid) ?? real.containWindowsHelper(pid) };
});

interface Descendants { child: number; detached: number; orphan: number }
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  keeper.standIn = null;
  for (const c of cleanups.splice(0).reverse()) await c().catch(() => {});
  vi.clearAllMocks();
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
  return port;
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const living = (set: Descendants) => ({ child: alive(set.child), detached: alive(set.detached), orphan: alive(set.orphan) });
const none = { child: false, detached: false, orphan: false }, all = { child: true, detached: true, orphan: true };

// Each helper starts, as the first thing it does, three long-lived descendants in the shapes a real helper can leave: a
// plain node child, a detached one, and an orphan whose cmd.exe has ended. Removing the fixture stops survivors.
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "studio-win-stop-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const uiPort = await freePort(), sdkPort = await freePort();
  const helper = join(dir, "helper.mjs"), config = join(dir, "ui.json");
  await writeFile(config, JSON.stringify({ port: uiPort }));
  cleanups.push(() => rm(config, { force: true }));
  await writeFile(helper, `import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path';
    import { spawn, execFileSync } from 'node:child_process';
    const [flag, value] = process.argv.slice(2);
    const me = path.join(${JSON.stringify(dir)}, (flag === '--port' ? 'sdk-' : 'ui-') + process.pid);
    fs.writeFileSync(me + '.ran', '');
    const keep = "setInterval(() => { if (!require('fs').existsSync('ui.json')) process.exit(0) }, 100); setTimeout(() => process.exit(1), 90000)";
    const child = spawn(process.execPath, ['-e', keep], { stdio: 'ignore', windowsHide: true });
    const detached = spawn(process.execPath, ['-e', keep], { stdio: 'ignore', detached: true, windowsHide: true }); detached.unref();
    const marker = path.join(${JSON.stringify(dir)}, process.pid + '.orphan');
    execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'start', '/b', '""', process.execPath, '-e',
      "require('fs').writeFileSync(" + JSON.stringify(marker) + ", String(process.pid)); " + keep], { stdio: 'ignore', windowsHide: true });
    while (!fs.existsSync(marker) || !fs.readFileSync(marker, 'utf8')) await new Promise(r => setTimeout(r, 20));
    fs.writeFileSync(me + '.json', JSON.stringify({ child: child.pid, detached: detached.pid, orphan: Number(fs.readFileSync(marker, 'utf8')) }));
    const port = flag === '--port' ? Number(value) : JSON.parse(fs.readFileSync(value)).port;
    http.createServer((req, res) => { res.writeHead(200); res.end('ok'); }).listen(port, '127.0.0.1');`);
  const errors: Error[] = [];
  const options = { uiEntry: helper, uiConfig: config, uiPort, sdkEntry: helper, sdkPort, studioDir: dir,
    environment: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec },
    onError: (error: Error) => errors.push(error) };
  const ran = async () => (await readdir(dir)).filter(name => name.endsWith(".ran"));
  // The descendants each helper recorded so far, by file name (sdk-<pid> or ui-<pid>).
  const descendants = async (count: number): Promise<Record<string, Descendants>> => {
    const end = Date.now() + 10_000;
    let names: string[] = [];
    while (Date.now() < end && (names = (await readdir(dir)).filter(name => /^(sdk|ui)-\d+\.json$/.test(name))).length < count) await delay(25);
    const out: Record<string, Descendants> = {};
    for (const name of names) {
      out[name.slice(0, -5)] = JSON.parse(await readFile(join(dir, name), "utf8")) as Descendants;
    }
    return out;
  };
  return { options, errors, descendants, ran };
}

async function studio() {
  const f = await fixture();
  const runtime = await startStudioRuntime(f.options);
  cleanups.push(() => runtime.close());
  return { ...f, runtime };
}

it.runIf(process.platform === "win32")("closing Studio ends every helper's descendants, however they were started, before it resolves", async () => {
  const s = await studio();
  const sets = Object.values(await s.descendants(2));
  expect(sets).toHaveLength(2);
  for (const set of sets) expect(living(set)).toEqual(all);
  await s.runtime.close();
  // Confirmed, not eventual: nothing is waited for after close() resolves.
  for (const set of sets) expect(living(set)).toEqual(none);
  expect(s.errors).toEqual([]);
}, 60_000);

it.runIf(process.platform === "win32")("restarting the UI ends the old UI's descendants and leaves the SDK's running", async () => {
  const s = await studio();
  const before = await s.descendants(2);
  const sdk = Object.keys(before).find(name => name.startsWith("sdk-"))!, oldUi = Object.keys(before).find(name => name.startsWith("ui-"))!;
  await s.runtime.restartUi();
  const after = await s.descendants(3);
  const newUi = Object.keys(after).find(name => name.startsWith("ui-") && name !== oldUi)!;
  expect(living(after[oldUi]!)).toEqual(none);
  expect(living(after[sdk]!)).toEqual(all);
  expect(living(after[newUi]!)).toEqual(all);
  expect((await fetch(s.runtime.uiUrl + "/healthz")).status).toBe(200);
  await s.runtime.close();
  for (const set of Object.values(after)) expect(living(set)).toEqual(none);
  expect(s.errors).toEqual([]);
}, 60_000);

// A write to a pipe blocks Core on Windows until it is read, so helper output is not forwarded to one.
it.runIf(process.platform === "win32")("Core reads helper output it does not forward to its own pipes", async () => {
  const { options } = await fixture();
  // Both helpers must flush more than a pipe can hold before they can become ready.
  await writeFile(options.sdkEntry, `import http from "node:http";
    for (const stream of [process.stdout, process.stderr])
      await new Promise(resolve => stream.write(Buffer.alloc(4 * 1024 * 1024), resolve));
    const port = process.argv[2] === "--port" ? ${options.sdkPort} : ${options.uiPort};
    http.createServer((req, res) => res.end("ok")).listen(port, "127.0.0.1");`);
  const moduleUrl = pathToFileURL(join(import.meta.dirname, "../src/domain/studio-runtime.ts")).href;
  const host = `import { startStudioRuntime } from ${JSON.stringify(moduleUrl)};
    const runtime = await startStudioRuntime({ ...${JSON.stringify(options)}, onError: () => {} });
    await runtime.close();`;
  const runner = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", host],
    { windowsHide: true, timeout: 45_000 });
  cleanups.push(async () => { runner.kill(); });
  let received = "";
  for (const stream of [runner.stdout, runner.stderr]) stream.on("data", (chunk: Buffer) => { received += chunk.toString("utf8", 0, 512); });
  const [code] = await once(runner, "close"); // after the last of its output
  expect(code, received.replaceAll("\0", "")).toBe(0);
  expect(received).not.toContain("\0"); // the helpers write only zero bytes
}, 60_000);

it.runIf(process.platform === "win32")("abort before assignment spares a replacement process", async () => {
  const f = await fixture();
  const abort = new AbortController();
  // Model PID reuse at OpenProcess with a second process we own.
  const replacement = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", windowsHide: true });
  cleanups.push(async () => { replacement.kill(); });
  const real = await vi.importActual<typeof import("../src/domain/windows-studio-job.js")>("../src/domain/windows-studio-job.js");
  let job!: WindowsHelperJob;
  keeper.standIn = () => job = real.containWindowsHelper(replacement.pid!);
  const start = startStudioRuntime({ ...f.options, signal: abort.signal });
  const powerShell = vi.mocked(spawn).mock.results.at(-1)!.value;
  powerShell.stdout.pause(); // Deliver the keeper's first message only after the helper exits.
  abort.abort();
  const error = await start.then(() => null, (reason: unknown) => reason as Error);
  powerShell.stdout.resume();
  expect(error?.name).toBe("AbortError");
  expect(await job.contained).toBe(false);
  expect(powerShell.exitCode).toBe(0);
  expect(replacement.exitCode).toBeNull();
  expect(await f.ran()).toEqual([]);
}, 60_000);

it.runIf(process.platform === "win32")("abort while waiting for assignment withholds permission to run", async () => {
  const f = await fixture();
  const abort = new AbortController();
  let assign!: (ok: boolean) => void;
  keeper.standIn = () => ({ contained: new Promise(resolve => { assign = resolve; }),
    keeperExited: true, processesRemained: false, reportedEmpty: false, failure: () => "no job", stop: async () => false });
  const start = startStudioRuntime({ ...f.options, signal: abort.signal });
  const helper = vi.mocked(fork).mock.results[0]!.value as ChildProcess;
  const send = vi.spyOn(helper, "send");
  helper.once("message", () => { abort.abort(); assign(false); });
  const error = await start.then(() => null, (reason: unknown) => reason);
  expect(send.mock.calls.map(([message]) => message)).not.toContainEqual({ type: "openrig-studio-run" });
  expect(error).toMatchObject({ name: "AbortError" });
  expect(await f.ran()).toEqual([]);
});

it.runIf(process.platform === "win32").each(["before", "after"])("stop ends a silent helper's job assigned %s the stop request", async (when) => {
  const f = await fixture();
  const abort = new AbortController();
  // This helper has IPC but never reads a stop request.
  const stuck = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"],
    { stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true });
  cleanups.push(async () => { stuck.kill(); });
  vi.mocked(fork).mockReturnValueOnce(stuck);
  const contained = when === "before" ? Promise.resolve(true) : new Promise<boolean>(resolve => {
    vi.spyOn(stuck, "send").mockImplementation(() => { resolve(true); return true; });
  });
  keeper.standIn = () => ({ contained, keeperExited: false, processesRemained: false, reportedEmpty: false, failure: () => "",
    stop: async () => { if (!stuck.killed) stuck.kill(); return true; } });
  const start = startStudioRuntime({ ...f.options, signal: abort.signal });
  abort.abort();
  await expect(start).rejects.toMatchObject({ name: "AbortError" });
  expect(stuck.killed).toBe(true);
});

it.runIf(process.platform === "win32")("a silent keeper cannot outlive the startup budget even after cancellation", async () => {
  const silent = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { windowsHide: true });
  vi.mocked(spawn).mockReturnValueOnce(silent);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const job = containWindowsHelper(silent.pid!);
    const stopped = job.stop();
    vi.advanceTimersByTime(30_000);
    expect(silent.killed).toBe(true);
    expect(await job.contained).toBe(false);
    expect(await stopped).toBe(false);
  } finally {
    vi.useRealTimers();
    silent.kill();
  }
});

it.runIf(process.platform === "win32")("a keeper without stdio reports failed containment", async () => {
  const failed = new ChildProcess();
  vi.mocked(spawn).mockReturnValueOnce(failed);
  const job = containWindowsHelper(process.pid);
  failed.emit("error", new Error("spawn EMFILE"));
  expect(await job.contained).toBe(false);
  expect(job.failure()).toContain("EMFILE");
  expect(await job.stop()).toBe(false);
});

it.runIf(process.platform === "win32")("the keeper runs in the temp directory", async () => {
  vi.mocked(spawn).mockImplementationOnce((_command, _args, options) =>
    spawn(process.execPath, ["-e", "process.stderr.write(process.cwd())"], options));
  const job = containWindowsHelper(process.pid);
  await job.contained;
  expect(job.failure()).toBe(tmpdir());
});

it.runIf(process.platform === "win32")("a synchronous keeper failure reaps the waiting helper", async () => {
  const f = await fixture();
  vi.mocked(spawn).mockImplementationOnce(() => { throw new Error("keeper spawn failed"); });
  await expect(startStudioRuntime(f.options)).rejects.toThrow("keeper spawn failed");
  const helper = vi.mocked(fork).mock.results[0]!.value;
  cleanups.push(async () => { helper.kill(); });
  expect(helper.exitCode ?? helper.signalCode).not.toBeNull();
  expect(await f.ran()).toEqual([]);
});

it.runIf(process.platform === "win32")("NODE_OPTIONS cannot preload code before containment", async () => {
  const f = await fixture();
  await writeFile(join(f.options.studioDir, "early.cjs"), `if (process.env.OPENRIG_STUDIO_WINDOWS_JOB)
    require("fs").writeFileSync(process.pid + ".early", "");`);
  const runtime = await startStudioRuntime({ ...f.options,
    environment: { ...f.options.environment, NODE_OPTIONS: "--require ./early.cjs" },
    uiEnvironment: { Node_Options: "--require ./early.cjs" } });
  cleanups.push(() => runtime.close());
  expect((await readdir(f.options.studioDir)).filter(name => name.endsWith(".early"))).toEqual([]);
}, 60_000);

it.runIf(process.platform === "win32")("keeper death does not block the next Studio start", async () => {
  const s = await studio();
  const sets = Object.values(await s.descendants(2));
  const sdkKeeper = vi.mocked(spawn).mock.results[0]!.value;
  expect(sdkKeeper.kill()).toBe(true);
  // The exit triggers close. Core retries cleanup before launching the replacement.
  await vi.waitFor(() => expect(s.errors[1]?.message).toMatch(/did not report empty/), { timeout: 10_000 });
  expect(s.errors[0]?.message).toMatch(/SDK exited/);
  await s.runtime.close();
  for (const set of sets) expect(living(set)).toEqual(none);
  const next = await startStudioRuntime(s.options);
  cleanups.push(() => next.close());
  expect((await fetch(next.uiUrl + "/healthz")).status).toBe(200);
}, 60_000);

it.runIf(process.platform === "win32")("a helper that couldn't be put in a job still runs, and its stop says it is unconfirmed", async () => {
  const f = await fixture();
  // The keeper is Windows PowerShell under SystemRoot (windows-executables.ts): without it, no job can be made.
  const systemRoot = process.env.SystemRoot;
  process.env.SystemRoot = join(tmpdir(), "openrig-no-windows-here");
  let runtime: Awaited<ReturnType<typeof startStudioRuntime>>;
  try { runtime = await startStudioRuntime(f.options); } finally { process.env.SystemRoot = systemRoot; }
  cleanups.push(() => runtime.close());
  expect((await f.ran()).sort()).toHaveLength(2);
  expect((await fetch(runtime.uiUrl + "/healthz")).status).toBe(200);
  const sets = Object.values(await f.descendants(2));
  await expect(runtime.close()).rejects.toThrow(/run outside a Windows job, so their descendants can't be confirmed ended/);
  expect(sets).toHaveLength(2);
  expect(sets.some(set => alive(set.detached))).toBe(true);
  await rm(f.options.uiConfig);
  await vi.waitFor(() => { for (const set of sets) expect(living(set)).toEqual(none); }, { timeout: 5_000 });
}, 60_000);

it.runIf(process.platform === "win32")("close() resolves only once every helper's job says it is empty, and says which did not", async () => {
  const answers: Array<{ pid: number; resolve: (empty: boolean) => void }> = [];
  keeper.standIn = (pid) => {
    const root = vi.mocked(fork).mock.results.at(-1)!.value;
    expect(root.pid).toBe(pid);
    let asked: Promise<boolean> | null = null;
    return { contained: Promise.resolve(true), keeperExited: false, processesRemained: false, reportedEmpty: false, failure: () => "stand-in keeper",
      // Ends the helper's root at once, as TerminateJobObject would, and answers when the test says.
      stop: () => asked ??= (root.kill(), new Promise<boolean>(resolve => answers.push({ pid, resolve }))) };
  };
  const f = await fixture();
  const runtime = await startStudioRuntime(f.options);
  cleanups.push(() => runtime.close());
  await f.descendants(2);
  let settled = false;
  const closing = runtime.close();
  closing.then(() => { settled = true; }, () => { settled = true; });
  const end = Date.now() + 10_000;
  while (answers.length < 2 && Date.now() < end) await delay(25);
  expect(answers).toHaveLength(2);
  await delay(500);
  expect(settled).toBe(false);
  answers[0]!.resolve(true);
  answers[1]!.resolve(false);
  await expect(closing).rejects.toThrow(new Error(`Studio helper shutdown is incomplete; the Windows jobs of helpers ${answers[1]!.pid} did not report empty within 5s (stand-in keeper)`));
  await expect(runtime.close()).rejects.toThrow(/did not report empty/);
}, 60_000);

it.runIf(process.platform === "win32")("an uncontained helper does not cut short the wait for another job", async () => {
  let answer!: (empty: boolean) => void;
  const empty = new Promise<boolean>(resolve => { answer = resolve; });
  keeper.standIn = () => {
    const root = vi.mocked(fork).mock.results.at(-1)!.value;
    if (vi.mocked(fork).mock.calls.length === 1) {
      return { contained: Promise.resolve(false), keeperExited: true, processesRemained: false, reportedEmpty: false, failure: () => "no job", stop: () => Promise.resolve(false) };
    }
    return { contained: Promise.resolve(true), keeperExited: false, processesRemained: false, reportedEmpty: false, failure: () => "",
      stop: () => { if (!root.killed) root.kill(); return empty; } };
  };
  const s = await studio();
  const roots = vi.mocked(fork).mock.results.map(result => result.value);
  let settled = false;
  const closing = s.runtime.close();
  closing.then(() => { settled = true; }, () => { settled = true; });
  await vi.waitFor(() => expect(roots.every(child => child.exitCode !== null || child.signalCode !== null)).toBe(true), { timeout: 5_000 });
  expect(settled).toBe(false);
  answer(true);
  await expect(closing).rejects.toThrow(`helpers ${roots[0].pid} run outside a Windows job`);
}, 60_000);

it.runIf(process.platform === "win32")("helpers do not share Core's Ctrl+C console", async () => {
  await studio();
  // Inspect console membership without sending a control event to the test runner.
  const script = `${ADD_TYPE_IN_MEMORY}
using System.Runtime.InteropServices;
namespace Test { public static class ConsoleMembers {
    [DllImport("kernel32.dll")] public static extern bool FreeConsole();
    [DllImport("kernel32.dll")] public static extern bool AttachConsole(int pid);
    [DllImport("kernel32.dll")] public static extern uint GetConsoleProcessList([Out] int[] ids, uint size);
} }
'@
    foreach ($helper in @(${vi.mocked(fork).mock.results.map(r => r.value.pid).join(",")})) {
      $null = [Test.ConsoleMembers]::FreeConsole()
      if (![Test.ConsoleMembers]::AttachConsole($helper)) { throw "Cannot inspect helper console" }
      $ids = New-Object int[] 64
      $count = [Test.ConsoleMembers]::GetConsoleProcessList($ids, $ids.Length)
      if (!$count -or $count -gt $ids.Length -or $ids -notcontains $helper) { throw "Cannot list helper console" }
      if ($ids -contains ${process.pid}) { throw "Helper shares Core's console" }
    }`;
  execFileSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { windowsHide: true, timeout: 30_000 });
}, 60_000);

// Visible top-level windows that host a console: conhost's own, or Windows Terminal's when it is the default terminal.
function consoleWindows(): string[] {
  const script = String.raw`$ErrorActionPreference='Stop'
${ADD_TYPE_IN_MEMORY}
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class OpenRigTestWindows {
  delegate bool Each(IntPtr window, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each each, IntPtr data);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassNameW(IntPtr window, StringBuilder name, int size);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowTextW(IntPtr window, StringBuilder text, int size);
  public static string Visible() {
    var found = new List<string>();
    EnumWindows((window, data) => {
      if (!IsWindowVisible(window)) return true;
      var name = new StringBuilder(256); GetClassNameW(window, name, 256);
      var text = new StringBuilder(256); GetWindowTextW(window, text, 256);
      found.Add(window.ToInt64() + " " + name + " " + text);
      return true;
    }, IntPtr.Zero);
    return string.Join("\n", found);
  }
}
'@
[Console]::Write([OpenRigTestWindows]::Visible())`;
  const out = execFileSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { encoding: "utf8", windowsHide: true, timeout: 30_000 });
  return out.split(/\r?\n/).filter(line => /^\d+ (ConsoleWindowClass|CASCADIA_HOSTING_WINDOW_CLASS) /.test(line));
}

// A detached host prevents the helper from simply sharing the test runner's console.
it.runIf(process.platform === "win32")("a console program started by a Studio helper opens no window", async () => {
  const dir = await mkdtemp(join(tmpdir(), "studio-win-window-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const uiPort = await freePort(), sdkPort = await freePort();
  const helper = join(dir, "helper.mjs"), config = join(dir, "ui.json"), stop = join(dir, "stop"), closed = join(dir, "closed");
  await writeFile(config, JSON.stringify({ port: uiPort }));
  // Keep the console program alive through both PowerShell compilation and enumeration.
  const probe = `const fs = require('fs');
    fs.writeFileSync('child.pid', String(process.pid));
    setInterval(() => { if (!fs.existsSync('child.pid')) process.exit(0); }, 50);
    setTimeout(() => process.exit(1), 45000);`;
  await writeFile(helper, `import http from 'node:http'; import fs from 'node:fs'; import { spawn } from 'node:child_process';
    const [flag, value] = process.argv.slice(2);
    if (flag === '--port') spawn(process.execPath, ['-e', ${JSON.stringify(probe)}], { stdio: 'ignore' });
    const port = flag === '--port' ? Number(value) : JSON.parse(fs.readFileSync(value)).port;
    http.createServer((req, res) => { res.writeHead(200); res.end('ok'); }).listen(port, '127.0.0.1');`);
  const moduleUrl = pathToFileURL(join(import.meta.dirname, "../src/domain/studio-runtime.ts")).href;
  const host = `import fs from "node:fs";
    import { startStudioRuntime } from ${JSON.stringify(moduleUrl)};
    const runtime = await startStudioRuntime({ uiEntry: ${JSON.stringify(helper)}, uiConfig: ${JSON.stringify(config)}, uiPort: ${uiPort},
      sdkEntry: ${JSON.stringify(helper)}, sdkPort: ${sdkPort}, studioDir: ${JSON.stringify(dir)},
      environment: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }, onError: () => {} });
    const end = Date.now() + 30000;
    while (!fs.existsSync(${JSON.stringify(stop)}) && Date.now() < end) await new Promise(r => setTimeout(r, 50));
    await runtime.close().catch(() => {});
    fs.writeFileSync(${JSON.stringify(closed)}, "");`;
  const handle = (window: string) => window.split(" ")[0]; // titles change; the handle does not
  const before = new Set(consoleWindows().map(handle));
  const runner = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", host],
    { detached: true, stdio: "ignore", windowsHide: true, env: process.env });
  cleanups.push(async () => { runner.kill(); });
  const end = Date.now() + 30_000;
  while (Date.now() < end && !(await readdir(dir)).includes("child.pid")) await delay(50);
  expect(await readdir(dir)).toContain("child.pid");
  const child = Number(await readFile(join(dir, "child.pid"), "utf8"));
  await delay(1_500); // a new console's window takes a moment to show
  const opened = consoleWindows().filter(window => !before.has(handle(window)));
  const present = alive(child);
  await rm(join(dir, "child.pid"));
  await vi.waitFor(() => expect(alive(child)).toBe(false), { timeout: 5_000 });
  await writeFile(stop, "");
  await vi.waitFor(async () => expect(await readdir(dir)).toContain("closed"), { timeout: 15_000 });
  expect(present).toBe(true);
  expect(opened).toEqual([]);
}, 60_000);
