import { execFile, spawnSync, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, expect } from "vitest";
import { shellQuote } from "../../src/adapters/shell-quote.js";

// The runner conformance check that ships in docs/reference, run against a test double that keeps the contract, and
// against copies of it that each break one promise: the check must pass the first and catch every break. The cases are
// split across the runner-conformance-*.test.ts files so Vitest can schedule them on separate workers; each check run
// has its own tmux server, port and temporary folders.
export const CHECK = resolve(__dirname, "../../../../docs/reference/runner-conformance/check-runner.mjs");
const RUNNER = resolve(__dirname, "../fixtures/runner-conformance/minimal-acp-runner.mjs");
export const LATE_TIMERS = resolve(__dirname, "../fixtures/runner-conformance/late-check-timers.cjs");
export const SCALED_CLOCK = resolve(__dirname, "../fixtures/runner-conformance/scaled-clock.cjs");
export const hasTmux = spawnSync("tmux", ["-V"]).status === 0;

// A test that times out leaves its check running, and a stopped run would leave it too. Stopping it by SIGTERM lets the
// check end its tmux server and the runners in it: after each test file, and when the worker itself ends.
const liveChecks = new Set<ChildProcess>();
// A check ends its own tmux calls within seconds. One that hasn't gone by `escalateAfterMs` is stuck, and is killed: its
// tmux server is then ended by the next test setup's sweep, which names it for the check's pid.
export async function stopLiveChecks(escalateAfterMs = 10_000): Promise<void> {
  await Promise.all([...liveChecks].map((child) => new Promise<void>((done) => {
    if (child.exitCode !== null || child.signalCode !== null) return done();
    const escalate = setTimeout(() => child.kill("SIGKILL"), escalateAfterMs);
    child.once("exit", () => { clearTimeout(escalate); done(); });
    child.kill("SIGTERM");
  })));
}
afterAll(() => stopLiveChecks());
const signalLiveChecks = () => { for (const child of liveChecks) child.kill("SIGTERM"); };
process.once("exit", signalLiveChecks);
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
  // Ahead of the setup's handlers: a stopping worker may be killed while one of those is still cleaning up.
  process.prependOnceListener(signal, () => { signalLiveChecks(); process.kill(process.pid, signal); });
}

type Check = { name: string; ok: boolean; detail?: string };
type Result = { id: string; status: "pass" | "fail" | "skip" | "advisory"; met?: boolean; checks: Check[]; reason?: string };
type Report = { results: Result[]; summary: { pass: number; fail: number; skip: number; advisory: number } };

export async function check(args: string[], runnerFlags = "", nodeArgs: string[] = [], timeoutMs = 90_000, env?: NodeJS.ProcessEnv, runnerPrefix = ""): Promise<{ code: number; report: Report }> {
  const runner = `${runnerPrefix}${shellQuote(process.execPath)} ${shellQuote(RUNNER)} --agent {agent}${runnerFlags}`;
  try {
    const running = promisify(execFile)(process.execPath, [...nodeArgs, CHECK, "--runner", runner, "--name", "minimal", "--json", ...args], { timeout: timeoutMs, env });
    liveChecks.add(running.child);
    running.child.once("exit", () => liveChecks.delete(running.child));
    const { stdout } = await running;
    return { code: 0, report: JSON.parse(stdout) };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    if (!failed.stdout) throw new Error(`the check didn't report (exit ${failed.code}): ${failed.stderr}`);
    return { code: failed.code ?? -1, report: JSON.parse(failed.stdout) };
  }
}

export const failing = (report: Report) => report.results.filter((r) => r.status === "fail")
  .map((r) => `${r.id}: ${r.checks.filter((c) => !c.ok).map((c) => `${c.name} (${c.detail})`).join("; ")}`);

// The check, the double and its fake agent all read one clock that runs `factor` times faster (scaled-clock.cjs), so each
// window, beat and bound keeps its value in scaled time while the case takes 1/factor of the wall time. Only real I/O
// latency counts for more in scaled terms, which is why the factor stays small. How long a runner takes to start and open
// its conversation is such latency, and the check's default bound for it is 8 s: --launch-wait-ms keeps that bound at 8 s of
// wall time, so a slow or busy machine gets the same time to start a runner as in an unscaled run.
const DEFAULT_LAUNCH_WAIT_MS = 8_000;
export function scaledClock(factor = 4): { args: string[]; env: NodeJS.ProcessEnv } {
  return {
    args: ["--launch-wait-ms", String(DEFAULT_LAUNCH_WAIT_MS * factor), "--pass-env", "NODE_OPTIONS", "--pass-env", "OPENRIG_TEST_CLOCK_SCALE", "--pass-env", "OPENRIG_TEST_CLOCK_EPOCH"],
    env: { ...process.env, NODE_OPTIONS: `--require ${JSON.stringify(SCALED_CLOCK)}`, OPENRIG_TEST_CLOCK_SCALE: String(factor), OPENRIG_TEST_CLOCK_EPOCH: String(Date.now()) },
  };
}

// Each break, the case that must catch it, and the check in that case that names it.
export async function expectCaught(broken: string, id: string, name: string): Promise<void> {
  const clock = scaledClock();
  const { code, report } = await check(["--cases", id, "--resume", "--first-input", ...clock.args], ` --break ${broken}`, [], 90_000, clock.env);
  const result = report.results.find((r) => r.id === id)!;
  expect(result.status).toBe("fail");
  // A case with several runs (1b's four failed handshakes, 6's three resumes) names each check after its run.
  expect(result.checks.filter((c) => !c.ok).map((c) => c.name)).toContainEqual(expect.stringContaining(name));
  expect(code).toBe(1);
}
