// A Studio stop retried on Windows after a helper's job keeper has exited, and where a helper's output goes. Core's helpers
// (fork), their PowerShell keepers (spawn) and Core's own stdout and stderr are simulated at the process boundary, so nothing
// starts; the keeper here answers as the script in windows-studio-job.ts does. Windows is simulated too, so these run on
// every platform.
import { EventEmitter, once } from "node:events";
import { closeSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { fork, spawn, type ChildProcess } from "node:child_process";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { startStudioRuntime } from "../src/domain/studio-runtime.js";

vi.mock("node:child_process", async (original) => ({ ...await original<typeof import("node:child_process")>(), fork: vi.fn(), spawn: vi.fn() }));

const SDK_PORT = 41_001, UI_PORT = 41_002;
const REMAIN = "OpenRig Studio job: processes remain 30 s after the job was ended";

// A helper waiting in the lifecycle module: it asks to run, and listens once Core lets it.
class Helper extends EventEmitter {
  static nextPid = 900_001;
  pid = Helper.nextPid++;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  connected = true;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  constructor(private readonly port: number) {
    super();
    setImmediate(() => this.emit("message", { type: "openrig-studio-waiting" }));
  }
  send(message: { type?: string }, callback?: (error: Error | null) => void) {
    if (message.type === "openrig-studio-run") setImmediate(() => this.emit("message", { type: "openrig-studio-listening", port: this.port }));
    callback?.(null);
    return true;
  }
  kill(signal: NodeJS.Signals = "SIGTERM") { return this.end(null, signal); }
  end(code: number | null, signal: NodeJS.Signals | null) {
    if (this.exitCode !== null || this.signalCode !== null) return false;
    Object.assign(this, { exitCode: code, signalCode: signal, connected: false });
    this.emit("exit", code, signal);
    return true;
  }
}

// The keeper: "opened", then "contained" on "assign"; a stop request ends the job (its helper with it), then the test answers.
class Keeper extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  closed = once(this, "close");
  private ending = false;
  constructor(helper: Helper, private readonly script: string) {
    super();
    let read = "", assigned = false;
    // The first line is Core's approval; the next one, or the pipe's end, is the stop request: TerminateJobObject ends the helper.
    const answer = (line: string | null) => {
      if (assigned) helper.end(1, null);
      else if (line === "assign") { assigned = true; this.stdout.write("contained\n"); }
      else this.end(0, null);
    };
    this.stdin.setEncoding("utf8").on("data", (chunk: string) => {
      read += chunk;
      for (let at = read.indexOf("\n"); at >= 0; at = read.indexOf("\n")) { answer(read.slice(0, at)); read = read.slice(at + 1); }
    });
    this.stdin.on("end", () => answer(null));
    setImmediate(() => this.stdout.write("opened\n"));
  }
  empty() { this.stdout.write("empty\n"); this.end(0, null); }
  // With the exit code the script gives after this message (a script that ends there exits 0).
  giveUp() {
    this.stderr.write(`${REMAIN}\r\n`);
    this.end(Number(new RegExp(`${REMAIN}'\\)\\nexit (\\d+)\\n$`).exec(this.script)?.[1] ?? 0), null);
  }
  kill(signal: NodeJS.Signals = "SIGTERM") { this.end(null, signal); return true; }
  end(code: number | null, signal: NodeJS.Signals | null) {
    if (this.ending) return;
    this.ending = true;
    const drained = Promise.all([once(this.stdout, "end"), once(this.stderr, "end")]);
    this.stdout.end();
    this.stderr.end();
    void drained.then(() => {
      Object.assign(this, { exitCode: code, signalCode: signal });
      this.emit("exit", code, signal);
      this.emit("close", code, signal);
    });
  }
}

// Core's stdout or stderr, on a real fd: a log file opened for append, as `rig daemon start` opens daemon.log, the null
// device, or an fd that doesn't exist, so fstat fails. The stream records what Core forwards; nothing is written to the fd.
type Destination = "file" | "device" | "missing";
let dir = "";
const fds: Record<Destination, number> = { file: -1, device: -1, missing: 2 ** 30 };
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "studio-output-"));
  fds.file = openSync(join(dir, "daemon.log"), "a");
  fds.device = openSync(devNull, "w");
});
afterAll(() => {
  closeSync(fds.file);
  closeSync(fds.device);
  rmSync(dir, { recursive: true, force: true });
});
function output(kind: Destination, failure: Error | null = null) {
  const got: string[] = [];
  const stream = Object.assign(new Writable({ write(chunk, _encoding, callback) { got.push(String(chunk)); callback(failure); } }), { fd: fds[kind] });
  return { got, stream };
}

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const outputs = { stdout: Object.getOwnPropertyDescriptor(process, "stdout")!, stderr: Object.getOwnPropertyDescriptor(process, "stderr")! };
let core = { stdout: output("file"), stderr: output("file") };
let helpers: Helper[] = [], keepers: Keeper[] = [];
beforeEach(() => {
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  core = { stdout: output("file"), stderr: output("file") };
  for (const name of ["stdout", "stderr"] as const) Object.defineProperty(process, name, { ...outputs[name], get: () => core[name].stream });
  vi.stubGlobal("fetch", vi.fn(async () => new Response("ok")));
  vi.mocked(fork).mockImplementation(((_entry: string, args: string[]) => {
    const helper = new Helper(args[0] === "--port" ? Number(args[1]) : UI_PORT);
    helpers.push(helper);
    return helper as unknown as ChildProcess;
  }) as unknown as typeof fork);
  // Core starts each keeper right after its helper, with its script last (-EncodedCommand).
  vi.mocked(spawn).mockImplementation(((_command: string, args: string[]) => {
    const keeper = new Keeper(helpers.at(-1)!, Buffer.from(args.at(-1)!, "base64").toString("utf16le"));
    keepers.push(keeper);
    return keeper as unknown as ChildProcess;
  }) as unknown as typeof spawn);
});
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  for (const name of ["stdout", "stderr"] as const) Object.defineProperty(process, name, outputs[name]);
  vi.unstubAllGlobals();
  vi.mocked(fork).mockReset();
  vi.mocked(spawn).mockReset();
  helpers = [];
  keepers = [];
});

const start = () => startStudioRuntime({ uiEntry: "ui.mjs", uiConfig: "ui.json", uiPort: UI_PORT, sdkEntry: "sdk.mjs",
  sdkPort: SDK_PORT, studioDir: "studio", environment: {}, onError: () => {} });

/** A started Studio whose first stop timed out: the helpers ended with their jobs, and both keepers are still polling. */
async function timedOutStop() {
  const runtime = await start();
  expect(helpers).toHaveLength(2);
  expect(keepers).toHaveLength(2);
  await expect(runtime.close()).rejects.toThrow(/did not report empty within 5s/);
  expect(helpers.map(helper => helper.exitCode)).toEqual([1, 1]);
  return runtime;
}

it("a retry after a keeper gave up with processes left fails with the keeper's report, on every retry", async () => {
  const runtime = await timedOutStop();
  keepers[0]!.giveUp();
  keepers[1]!.empty();
  await Promise.all(keepers.map(keeper => keeper.closed));
  const incomplete = `Studio helper shutdown is incomplete; the Windows jobs of helpers ${helpers[0]!.pid} did not report empty within 5s (${REMAIN})`;
  await expect(runtime.close()).rejects.toThrow(incomplete);
  await expect(runtime.close()).rejects.toThrow(incomplete);
}, 30_000);

it.each([
  ["PowerShell failed", (keeper: Keeper) => keeper.end(1, null)],
  ["PowerShell crashed", (keeper: Keeper) => keeper.end(0xC0000005, null)],
  ["it was killed", (keeper: Keeper) => keeper.kill()],
])("a retry after a keeper ended without a report (%s) counts its helper stopped: its job closed with it", async (_how, ended) => {
  const runtime = await timedOutStop();
  ended(keepers[0]!);
  keepers[1]!.empty();
  await Promise.all(keepers.map(keeper => keeper.closed));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await expect(runtime.close()).resolves.toBeUndefined();
    // Only the helper whose job never reported empty is named: kill-on-close may still be ending a process in it.
    const unconfirmed = warn.mock.calls.map(([text]) => String(text)).filter(text => text.includes("empty report"));
    expect(unconfirmed).toEqual([`[studio] SDK (helper ${helpers[0]!.pid}) counted stopped without its Windows job's empty report; `
      + "its keeper ended without one, so a process in the job may still be ending"]);
  } finally { warn.mockRestore(); }
}, 30_000);

it("a helper counted stopped without a report is named once, though later retries fail on another helper", async () => {
  const runtime = await timedOutStop();
  keepers[0]!.end(1, null);
  keepers[1]!.giveUp();
  await Promise.all(keepers.map(keeper => keeper.closed));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await expect(runtime.close()).rejects.toThrow(`helpers ${helpers[1]!.pid} did not report empty`);
    await expect(runtime.close()).rejects.toThrow(`helpers ${helpers[1]!.pid} did not report empty`);
    expect(warn.mock.calls.map(([text]) => String(text)).filter(text => text.includes("empty report"))).toEqual([
      `[studio] SDK (helper ${helpers[0]!.pid}) counted stopped without its Windows job's empty report; `
        + "its keeper ended without one, so a process in the job may still be ending"]);
  } finally { warn.mockRestore(); }
}, 30_000);

it("a retry doesn't name a helper whose job reported empty after a first stop that timed out on another helper's root", async () => {
  const runtime = await start();
  // The UI's root outlives its job's end for the first stop's 5 s, so that stop gives up before it waits on any job's report.
  const ui = helpers[1]!;
  const end = ui.end.bind(ui);
  ui.end = () => false;
  await expect(runtime.close()).rejects.toThrow(/did not disappear within 5s/);
  keepers[0]!.empty();
  keepers[1]!.end(1, null);
  end(1, null);
  await Promise.all(keepers.map(keeper => keeper.closed));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await expect(runtime.close()).resolves.toBeUndefined();
    const unconfirmed = warn.mock.calls.map(([text]) => String(text)).filter(text => text.includes("empty report"));
    expect(unconfirmed).toEqual([`[studio] UI (helper ${ui.pid}) counted stopped without its Windows job's empty report; `
      + "its keeper ended without one, so a process in the job may still be ending"]);
  } finally { warn.mockRestore(); }
}, 30_000);

// On Windows a write to a console, a pipe or a device runs on Core's thread until the other end takes it, so one that stops
// taking it would freeze Core. Only a regular file gets helper output.
it.each([
  ["a log file", true, "file"],
  ["the null device", false, "device"],
  ["an fd fstat fails on", false, "missing"],
] as const)("with Core's output on %s, a helper's output is read, and forwarded: %s", async (_on, forwarded, kind) => {
  core = { stdout: output(kind), stderr: output(kind) };
  await start();
  for (const helper of helpers) { helper.stdout.write(`out ${helper.pid}\n`); helper.stderr.write(`err ${helper.pid}\n`); }
  await new Promise(setImmediate);
  for (const helper of helpers) {
    expect(core.stdout.got.includes(`out ${helper.pid}\n`)).toBe(forwarded);
    expect(core.stderr.got.includes(`err ${helper.pid}\n`)).toBe(forwarded);
    // Read either way, so the helper never waits on its own full pipe.
    expect([helper.stdout.readableLength, helper.stderr.readableLength]).toEqual([0, 0]);
  }
}, 30_000);

it("after a write to Core's log file fails, a helper's output is still read", async () => {
  core = { stdout: output("file", new Error("disk full")), stderr: output("file", new Error("disk full")) };
  await start();
  for (const helper of helpers) { helper.stdout.write("first\n"); helper.stderr.write("first\n"); }
  await new Promise(setImmediate);
  expect(core.stdout.got).toEqual(["first\n"]); // the failed write ended forwarding
  for (const helper of helpers) { helper.stdout.write("more\n"); helper.stderr.write("more\n"); }
  await new Promise(setImmediate);
  for (const helper of helpers) expect([helper.stdout.readableLength, helper.stderr.readableLength]).toEqual([0, 0]);
}, 30_000);
