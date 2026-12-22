import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execCommand, reconcileRun, type ExecRun } from "../src/commands/exec.js";

const census = vi.hoisted(() => vi.fn<() => string | undefined>());

vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFileSync: vi.fn(() => { throw new Error("ps timed out"); }),
  execFile: vi.fn((_file, _args, _options, callback) => {
    const stdout = census();
    if (stdout === undefined) callback(new Error("ps timed out"));
    // The mock uses generic promisify, so pass the result that Node's custom execFile wrapper would resolve.
    else callback(null, { stdout, stderr: "" });
  }),
}));

const run: ExecRun = {
  runId: "exec-slow", qitemId: "qitem-slow", harness: "claude", agent: ["claude-agent-acp"],
  cwd: ".", self: "builder@studio", pollMs: 1000, native: "x", state: "started", pid: 42,
  processStart: "start", requestedAt: "2026-11-06T00:00:00Z", transcript: "", connectorLog: "",
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
});

afterEach(() => {
  census.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("bounds both macOS status probes and surfaces a failed census", async () => {
  await expect(reconcileRun(run, undefined, { probeTimeout: 5_000 })).rejects.toThrow("ps timed out");
  for (const probe of [execFileSync, execFile]) {
    const [command, , options] = vi.mocked(probe).mock.calls[0]!;
    expect(command).toBe("ps");
    expect(options).toMatchObject({ timeout: 5_000, killSignal: "SIGKILL" });
  }
});

it.each(["connector", "agent cleanup"])("reports a failed %s scan without settling the run", async (scan) => {
  const home = mkdtempSync(join(tmpdir(), "openrig-exec-status-"));
  const originalExitCode = process.exitCode;
  try {
    vi.stubEnv("OPENRIG_HOME", home);
    const runs = join(home, "acp", "runs");
    mkdirSync(runs, { recursive: true });
    const record = join(runs, `${run.runId}.json`);
    const neighbor = { ...run, runId: "exec-finished", state: "finished", outcome: "completed", endedAt: "2026-11-06T00:01:00Z" };
    writeFileSync(record, JSON.stringify(run));
    writeFileSync(join(runs, `${neighbor.runId}.json`), JSON.stringify(neighbor));
    if (scan === "agent cleanup") census.mockReturnValueOnce("43 /usr/bin/unrelated\n");
    const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});

    await execCommand().parseAsync(["node", "rig", "status", run.runId, neighbor.runId, "--json"]);

    expect(process.exitCode).toBe(1);
    expect(stderr).toHaveBeenCalledWith(`Cannot get status for ${run.runId}: ps timed out`);
    expect(JSON.parse(stdout.mock.calls[0]![0])).toEqual([null, neighbor]);
    expect(JSON.parse(readFileSync(record, "utf8"))).toEqual(run);
    expect(readdirSync(runs).sort()).toEqual(["exec-finished.json", "exec-slow.json"]);

    census.mockReturnValue("43 /usr/bin/unrelated\n");
    expect(await reconcileRun(run)).toMatchObject({ state: "interrupted", outcome: "unknown" });
  } finally {
    process.exitCode = originalExitCode;
    rmSync(home, { recursive: true, force: true });
  }
});

it("keeps the macOS reconciliation probes unbounded by default", async () => {
  expect(await reconcileRun(run)).toBe(run);
  for (const probe of [execFileSync, execFile]) {
    const [, , options] = vi.mocked(probe).mock.calls[0]!;
    expect(options).not.toHaveProperty("timeout");
  }
});

it("settles a started run when the PID lookup times out but the census finds no connector", async () => {
  const home = mkdtempSync(join(tmpdir(), "openrig-exec-status-"));
  try {
    vi.stubEnv("OPENRIG_HOME", home);
    const runs = join(home, "acp", "runs");
    mkdirSync(runs, { recursive: true });
    const record = join(runs, `${run.runId}.json`);
    writeFileSync(record, JSON.stringify(run));
    census.mockReturnValue("43 /usr/bin/unrelated\n");

    const settled = await reconcileRun(run, undefined, { probeTimeout: 5_000 });

    expect(execFileSync).toHaveBeenCalledTimes(1);
    expect(settled).toMatchObject({ state: "interrupted", outcome: "unknown", endedAt: expect.any(String) });
    expect(settled.summary).toContain("no process carrying the run's marker remains");
    expect(JSON.parse(readFileSync(record, "utf8"))).toMatchObject({
      state: "interrupted", outcome: "unknown", endedAt: settled.endedAt,
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
