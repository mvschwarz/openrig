import { ChildProcess, spawn } from "node:child_process";
import { expect, it, vi } from "vitest";
import { openMissionControl } from "../src/front-door.js";
import { DaemonClient } from "../src/client.js";

vi.mock("node:child_process", { spy: true });

it("forwards parent signals only while the mission-control child is running", async () => {
  const child = new ChildProcess();
  const kill = vi.spyOn(child, "kill").mockReturnValue(true);
  const owner = vi.spyOn(DaemonClient.prototype, "assertLocalOwner").mockResolvedValue();
  vi.mocked(spawn).mockReturnValueOnce(child);
  const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
  const before = signals.map(signal => process.listeners(signal));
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
  } finally {
    child.emit("exit", 7, null);
    await launch;
    owner.mockRestore();
  }
  expect(exit).toHaveBeenCalledWith(7);
  expect(signals.map(signal => process.listeners(signal))).toEqual(before);
});
