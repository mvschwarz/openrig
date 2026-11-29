import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processStartToken } from "../../cli/src/daemon-start-lock.js";
import type { HermeticScaffold } from "./helpers/hermetic-env.js";
import { spawnScenarioDaemon } from "./helpers/scenario-daemon.js";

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
    for (const child of sleepers.splice(0)) child.kill("SIGKILL");
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  // A stand-in `rig` whose start records a daemon and fails, as a pending start does. Its stop removes the record
  // only when `stops` is true.
  async function failedStart({ stops = false, record = "{}", rigBin = "" } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "scenario-start-failed-"));
    dirs.push(dir);
    const lock = join(dir, "daemon-start.lock");
    const calls = join(dir, "calls");
    const standIn = join(dir, "rig.mjs");
    writeFileSync(standIn, `import fs from "node:fs";
const [verb, op] = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, op + " " + (process.env.OPENRIG_URL ?? "-") + "\\n");
if (op === "start") { fs.writeFileSync(${JSON.stringify(lock)}, ${JSON.stringify(record)}); console.error("startup is pending"); process.exit(1); }
if (${stops}) fs.rmSync(${JSON.stringify(lock)}, { force: true });
`);
    let cleaned = 0;
    const scaffold = { env: { PATH: process.env.PATH }, root: dir, openrigHome: dir, stateDir: dir,
      cleanup: () => { cleaned++; } } as unknown as HermeticScaffold;
    const error = await spawnScenarioDaemon(scaffold, { rigBin: rigBin || standIn, port: 1 }).then(() => undefined, (e: Error) => e);
    return { error, cleaned, calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [] };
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

  it("stops at its own address, releases the scaffold and keeps the start error", async () => {
    const { error, cleaned, calls } = await failedStart({ stops: true });
    expect(calls).toEqual(["start -", "stop http://127.0.0.1:1"]);
    expect(cleaned).toBe(1);
    expect(error?.message).toMatch(/failed to start \(exit 1\).*startup is pending/s);
    expect(error?.message).not.toContain("After the failed start");
  });

  it.skipIf(process.platform === "win32")("ends the reserved child that stop left, then releases the scaffold", async () => {
    const { child, exited, record } = reservedSleeper();
    const { error, cleaned } = await failedStart({ record });
    await exited;
    expect(child.signalCode).toBe("SIGTERM");
    expect(cleaned).toBe(1);
    expect(error?.message).not.toContain("After the failed start");
  });

  it.skipIf(process.platform === "win32")("signals nothing when the reserved start token doesn't match", async () => {
    const { child, record } = reservedSleeper("linux:0");
    const { error, cleaned } = await failedStart({ record });
    expect(child.exitCode ?? child.signalCode).toBeNull();
    expect(cleaned).toBe(0);
    expect(error?.message).toMatch(/not confirmed stopped \(PID \d+ isn't shown to be the reserved child; no signal sent\)/);
  });

  it("releases the scaffold when nothing could be started", async () => {
    const { error, cleaned, calls } = await failedStart({ rigBin: join(tmpdir(), "no-such-rig.mjs") });
    expect(calls).toEqual([]);
    expect(cleaned).toBe(1);
    expect(error?.message).toContain("the rig CLI is not built");
  });
});
