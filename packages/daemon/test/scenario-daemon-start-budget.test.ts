import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processStartToken } from "../../cli/src/daemon-start-lock.js";
import { prepareHermeticEnv, type HermeticScaffold } from "./helpers/hermetic-env.js";
import { spawnScenarioDaemon } from "./helpers/scenario-daemon.js";

// Start tokens read normally until a test limits how many reads still succeed.
const tokenReads = vi.hoisted(() => ({ left: Infinity }));
vi.mock("../../cli/src/daemon-start-lock.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../cli/src/daemon-start-lock.js")>();
  return { ...real, processStartToken: (pid: number) => (tokenReads.left-- > 0 ? real.processStartToken(pid) : undefined) };
});

// `rig daemon start` waits for its own daemon's readiness for up to the product's start budget. The scenario helper used
// to cut the start off at the per-invocation timeout (30 s by default), so a slow but healthy start read as a failure.
describe("spawnScenarioDaemon: the start gets the product's start budget", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  it("waits for a start that takes longer than the per-invocation timeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scenario-start-budget-"));
    dirs.push(dir);
    // A stand-in `rig`: its start answers after 800 ms, as a slow daemon start does; stop answers at once.
    const rigBin = join(dir, "rig.mjs");
    writeFileSync(rigBin, `const [verb, op] = process.argv.slice(2);
if (verb === "daemon" && op === "start") setTimeout(() => { console.log("Daemon started"); process.exit(0); }, 800);
else process.exit(0);
`);
    const scaffold = { env: { PATH: process.env.PATH }, stateDir: dir, cleanup: () => {} } as unknown as HermeticScaffold;
    const daemon = await spawnScenarioDaemon(scaffold, { rigBin, timeoutMs: 300 });
    expect(daemon.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    await daemon.stop();
  });
});

// A failed start returns no handle, so the helper itself has to stop what the start left and release the scaffold.
describe("spawnScenarioDaemon: a failed start", () => {
  const dirs: string[] = [];
  const sleepers: ChildProcess[] = [];
  afterEach(() => {
    tokenReads.left = Infinity;
    for (const child of sleepers.splice(0)) child.kill("SIGKILL");
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  // A stand-in `rig` whose start records a daemon and fails, as a pending start does. Its stop removes the record
  // only when `stops` is true.
  async function failedStart({ stops = false, record = "{}", rigBin = "" } = {}) {
    const scaffold = prepareHermeticEnv({ baseEnv: { PATH: process.env.PATH } });
    const dir = mkdtempSync(join(tmpdir(), "scenario-start-failed-"));
    dirs.push(dir, scaffold.root);
    const lock = join(scaffold.openrigHome, "daemon-start.lock");
    const calls = join(dir, "calls");
    const standIn = join(dir, "rig.mjs");
    writeFileSync(standIn, `import fs from "node:fs";
const [verb, op] = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, op + " " + (process.env.OPENRIG_URL ?? "-") + "\\n");
if (op === "start") { fs.writeFileSync(${JSON.stringify(lock)}, ${JSON.stringify(record)}); console.error("startup is pending"); process.exit(1); }
if (${stops}) fs.rmSync(${JSON.stringify(lock)}, { force: true });
`);
    const error = await spawnScenarioDaemon(scaffold, { rigBin: rigBin || standIn, port: 1 }).then(() => undefined, (e: Error) => e);
    return { error, scaffold, calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [] };
  }

  // A process standing in for a daemon child that never listened, and the reservation a start would write for it.
  function reservedSleeper(token?: string) {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    sleepers.push(child);
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const record = [{ launcherPid: 1 }, { childPid: child.pid, startToken: token ?? processStartToken(child.pid!),
      pidNamespace: process.platform === "linux" ? readlinkSync("/proc/self/ns/pid") : "host" }]
      .map((line) => JSON.stringify(line)).join("\n") + "\n";
    return { child, exited, record };
  }

  // Callers clean the scaffold up when they got no handle: that must not remove a retained one.
  function expectRetained(scaffold: HermeticScaffold, error: Error | undefined) {
    expect(() => scaffold.cleanup()).toThrow(error!);
    expect(existsSync(join(scaffold.openrigHome, "daemon-start.lock"))).toBe(true);
  }

  it("stops at its own address, releases the scaffold and keeps the start error", async () => {
    const { error, scaffold, calls } = await failedStart({ stops: true });
    expect(calls).toEqual(["start -", "stop http://127.0.0.1:1"]);
    expect(existsSync(scaffold.root)).toBe(false);
    expect(error?.message).toMatch(/failed to start \(exit 1\).*startup is pending/s);
    expect(error?.message).not.toContain("After the failed start");
  });

  it.skipIf(process.platform === "win32")("ends the reserved child that stop left, then releases the scaffold", async () => {
    const { child, exited, record } = reservedSleeper();
    const { error, scaffold } = await failedStart({ record });
    await exited;
    expect(child.signalCode).toBe("SIGTERM");
    expect(existsSync(scaffold.root)).toBe(false);
    expect(error?.message).not.toContain("After the failed start");
  });

  it.skipIf(process.platform === "win32")("signals nothing and retains the scaffold when the reserved start token doesn't match", async () => {
    const { child, record } = reservedSleeper("linux:0");
    const { error, scaffold } = await failedStart({ record });
    expect(child.exitCode ?? child.signalCode).toBeNull();
    expect(error?.message).toMatch(/not confirmed stopped \(PID \d+ isn't shown to be the reserved child; no signal sent\)/);
    expectRetained(scaffold, error);
  });

  it.skipIf(process.platform === "win32")("doesn't take an unreadable start token as an exit", async () => {
    const { child, record } = reservedSleeper();
    tokenReads.left = 1; // the first match succeeds; every read after it fails
    const { error, scaffold } = await failedStart({ record });
    expect(child.exitCode ?? child.signalCode).toBeNull();
    expect(error?.message).toMatch(/not confirmed stopped \(child PID \d+ is not confirmed to have exited\)/);
    expectRetained(scaffold, error);
  });

  it("releases the scaffold when nothing could be started", async () => {
    const { error, scaffold, calls } = await failedStart({ rigBin: join(tmpdir(), "no-such-rig.mjs") });
    expect(calls).toEqual([]);
    expect(existsSync(scaffold.root)).toBe(false);
    expect(error?.message).toContain("the rig CLI is not built");
  });
});
