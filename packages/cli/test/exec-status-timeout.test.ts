import { expect, it, vi } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { reconcileRun, type ExecRun } from "../src/commands/exec.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFileSync: vi.fn(() => { throw new Error("ps timed out"); }),
  execFile: vi.fn((_file, _args, _options, callback) => callback(new Error("ps timed out"))),
}));

it("bounds both macOS status probes and leaves the run unsettled when ps times out", async () => {
  const run: ExecRun = {
    runId: "exec-slow", qitemId: "qitem-slow", harness: "claude", agent: ["claude-agent-acp"],
    cwd: ".", self: "builder@studio", pollMs: 1000, native: "x", state: "started", pid: 42,
    processStart: "start", requestedAt: "2026-11-06T00:00:00Z", transcript: "", connectorLog: "",
  };
  vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
  try {
    expect(await reconcileRun(run)).toBe(run);
    for (const probe of [execFileSync, execFile]) {
      const [command, , options] = vi.mocked(probe).mock.calls[0]!;
      expect(command).toBe("ps");
      expect(options).toMatchObject({ timeout: 5_000, killSignal: "SIGKILL" });
    }
  } finally {
    vi.unstubAllGlobals();
  }
});
