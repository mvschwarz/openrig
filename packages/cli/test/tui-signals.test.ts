import { ChildProcess, spawn } from "node:child_process";
import { expect, it, vi } from "vitest";
import { openMissionControl } from "../src/front-door.js";
import { DaemonClient } from "../src/client.js";

vi.mock("node:child_process", { spy: true });

it.each([
  { code: 7, signal: null, status: 7 },
  { code: null, signal: "SIGHUP", status: 129 },
])("forwards parent signals until the TUI exits with status $status", async ({ code, signal, status }) => {
  const child = new ChildProcess();
  const kill = vi.spyOn(child, "kill").mockReturnValue(true);
  const owner = vi.spyOn(DaemonClient.prototype, "assertLocalOwner").mockResolvedValue();
  vi.mocked(spawn).mockReturnValueOnce(child);
  const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
  const before = signals.map(signal => process.listeners(signal));
  const exitListeners = process.listeners("exit");
  const exit = vi.fn();
  const launch = openMissionControl({ probeDaemon: async () => true, exit });
  try {
    await vi.waitFor(() => expect(child.listenerCount("exit")).toBeGreaterThan(0));
    signals.forEach((signal, i) => {
      const added = process.listeners(signal).filter(fn => !before[i]!.includes(fn));
      expect(added).toHaveLength(1);
      added[0]!(signal);
      expect(kill).toHaveBeenLastCalledWith(signal);
    });
    const guard = process.listeners("exit").filter(fn => !exitListeners.includes(fn));
    expect(guard).toHaveLength(1);
    guard[0]!(1);
    expect(kill).toHaveBeenLastCalledWith("SIGTERM");
  } finally {
    child.emit("exit", code, signal);
    await launch;
    owner.mockRestore();
  }
  expect(exit).toHaveBeenCalledWith(status);
  expect(process.listeners("exit")).toEqual(exitListeners);
  expect(signals.map(signal => process.listeners(signal))).toEqual(before);
});
