import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  // A stand-in `rig` whose start records a daemon and fails, as a pending start does. Its stop removes the record
  // only when `stops` is true.
  async function failedStart(stops: boolean) {
    const dir = mkdtempSync(join(tmpdir(), "scenario-start-failed-"));
    dirs.push(dir);
    const record = join(dir, "daemon-start.lock");
    const calls = join(dir, "calls");
    const rigBin = join(dir, "rig.mjs");
    writeFileSync(rigBin, `import fs from "node:fs";
const [verb, op] = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, op + " " + (process.env.OPENRIG_URL ?? "-") + "\\n");
if (op === "start") { fs.writeFileSync(${JSON.stringify(record)}, "{}"); console.error("startup is pending"); process.exit(1); }
if (${stops}) fs.rmSync(${JSON.stringify(record)}, { force: true });
`);
    let cleaned = 0;
    const scaffold = { env: { PATH: process.env.PATH }, root: dir, openrigHome: dir, stateDir: dir,
      cleanup: () => { cleaned++; } } as unknown as HermeticScaffold;
    const error = await spawnScenarioDaemon(scaffold, { rigBin, port: 1 }).then(() => undefined, (e: Error) => e);
    return { error, cleaned, calls: readFileSync(calls, "utf8").trim().split("\n") };
  }

  it("stops at its own address, releases the scaffold and keeps the start error", async () => {
    const { error, cleaned, calls } = await failedStart(true);
    expect(calls).toEqual(["start -", "stop http://127.0.0.1:1"]);
    expect(cleaned).toBe(1);
    expect(error?.message).toMatch(/failed to start \(exit 1\).*startup is pending/s);
    expect(error?.message).not.toContain("scaffold kept");
  });

  it("keeps the scaffold while a daemon is still recorded there", async () => {
    const { error, cleaned } = await failedStart(false);
    expect(cleaned).toBe(0);
    expect(error?.message).toMatch(/failed to start \(exit 1\).*Scenario scaffold kept at .*daemon-start\.lock/s);
  });
});
