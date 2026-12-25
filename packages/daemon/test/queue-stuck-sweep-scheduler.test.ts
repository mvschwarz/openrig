// The stuck sweep yields the event loop, so the scheduler must not start a second pass while one is still running, and re-arms at the top of each tick with the live interval.
import { afterEach, describe, expect, it, vi } from "vitest";

const runStuckSweep = vi.fn();
const intervalSeconds = vi.fn(() => 1);
vi.mock("../src/domain/queue-stuck-sweep.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/domain/queue-stuck-sweep.js")>()),
  runStuckSweep: (...args: unknown[]) => runStuckSweep(...args),
  resolveStuckSweepIntervalSeconds: () => intervalSeconds(),
}));

const runRemoteBlockerPass = vi.fn(async () => {});
vi.mock("../src/domain/remote-blocker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/domain/remote-blocker.js")>()),
  runRemoteBlockerPass: (...args: unknown[]) => runRemoteBlockerPass(...args),
}));

afterEach(() => {
  vi.useRealTimers(); vi.restoreAllMocks(); runStuckSweep.mockReset(); intervalSeconds.mockReset(); intervalSeconds.mockReturnValue(1);
  runRemoteBlockerPass.mockReset(); runRemoteBlockerPass.mockImplementation(async () => {});
});

describe("startStuckSweepScheduler", () => {
  it("skips the ticks that come while a pass is still running, and runs again once it ends", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    runStuckSweep.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { startStuckSweepScheduler } = await import("../src/index.js");
    const handle = startStuckSweepScheduler({ rigRepo: { db: {} as never }, queueRepo: {} as never });
    try {
      expect(runStuckSweep).toHaveBeenCalledTimes(1); // the boot pass
      await vi.advanceTimersByTimeAsync(3_000); // three ticks while the boot pass runs
      expect(runStuckSweep).toHaveBeenCalledTimes(1);
      // each skipped tick says so, with the running pass's start
      expect(errors.mock.calls.filter(([line]) => String(line).startsWith("[stuck-sweep] tick skipped"))).toHaveLength(3);
      finish();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(runStuckSweep).toHaveBeenCalledTimes(2);
    } finally {
      handle?.stop();
    }
  });

  it("shows the running pass and its skipped ticks on the status snapshot that /healthz serves", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-07T12:00:00.000Z"));
    let finish!: () => void;
    runStuckSweep.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { startStuckSweepScheduler } = await import("../src/index.js");
    const deps: Parameters<typeof startStuckSweepScheduler>[0] = { rigRepo: { db: {} as never }, queueRepo: {} as never };
    const handle = startStuckSweepScheduler(deps);
    try {
      const status = deps.stuckSweepStatus!;
      expect(status.snapshot()).toMatchObject({ runningSince: "2026-11-07T12:00:00.000Z", skippedTicks: 0 });
      await vi.advanceTimersByTimeAsync(2_000); // two ticks while the boot pass runs
      expect(status.snapshot()).toMatchObject({ runningSince: "2026-11-07T12:00:00.000Z", skippedTicks: 2 });
      finish();
      await vi.advanceTimersByTimeAsync(0);
      // the pass ended: nothing running; the count stays until the next pass starts (what the last pass cost)
      expect(status.snapshot()).toMatchObject({ runningSince: null, skippedTicks: 2 });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(status.snapshot()).toMatchObject({ runningSince: "2026-11-07T12:00:03.000Z", skippedTicks: 0 });
    } finally {
      handle?.stop();
    }
  });

  it("boot tick calls runRemoteBlockerPass once; a remote pass still running does not skip the local sweep", async () => {
    vi.useFakeTimers();
    runStuckSweep.mockResolvedValue(undefined);
    let finishRemote!: () => void;
    runRemoteBlockerPass.mockImplementation(() => new Promise<void>((resolve) => { finishRemote = resolve; }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { startStuckSweepScheduler } = await import("../src/index.js");
    const handle = startStuckSweepScheduler({ rigRepo: { db: {} as never }, queueRepo: {} as never });
    try {
      expect(runRemoteBlockerPass).toHaveBeenCalledTimes(1); // the boot pass
      expect(runStuckSweep).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(3_000); // three ticks while the remote pass runs
      expect(runStuckSweep).toHaveBeenCalledTimes(4);
      expect(runRemoteBlockerPass).toHaveBeenCalledTimes(1);
      finishRemote();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(runRemoteBlockerPass).toHaveBeenCalledTimes(2);
      // And the other way round: a local sweep still running doesn't hold the remote check back.
      finishRemote();
      runStuckSweep.mockImplementation(() => new Promise<void>(() => {}));
      runRemoteBlockerPass.mockImplementation(async () => {});
      await vi.advanceTimersByTimeAsync(1_000); // this tick's local sweep never ends
      const localCalls = runStuckSweep.mock.calls.length;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(runStuckSweep).toHaveBeenCalledTimes(localCalls);
      expect(runRemoteBlockerPass).toHaveBeenCalledTimes(6);
    } finally {
      handle?.stop();
    }
  });

  it("hands the check of host: blockers the host reads createApp set on its deps", async () => {
    vi.useFakeTimers();
    runStuckSweep.mockResolvedValue(undefined);
    const { startStuckSweepScheduler } = await import("../src/index.js");
    const remoteHostReads = { loadRegistry: () => ({ ok: true as const, registry: { hosts: [] } }), fetchImpl: (async () => new Response()) as typeof fetch };
    const queueRepo = {} as never;
    const handle = startStuckSweepScheduler({ rigRepo: { db: {} as never }, queueRepo, remoteHostReads });
    try {
      expect(runRemoteBlockerPass).toHaveBeenCalledWith(expect.objectContaining({ repo: queueRepo,
        loadRegistry: remoteHostReads.loadRegistry, fetchImpl: remoteHostReads.fetchImpl }));
    } finally {
      handle?.stop();
    }
  });

  it("re-reads queue.stuck_sweep_interval_seconds for the next pass without a daemon restart (#3635)", async () => {
    vi.useFakeTimers();
    runStuckSweep.mockResolvedValue(undefined);
    intervalSeconds.mockReturnValue(5);
    const { startStuckSweepScheduler } = await import("../src/index.js");
    const handle = startStuckSweepScheduler({ rigRepo: { db: {} as never }, queueRepo: {} as never });
    try {
      expect(runStuckSweep).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(0);
      intervalSeconds.mockReturnValue(2);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(runStuckSweep).toHaveBeenCalledTimes(1); // first pass armed with 5s
      await vi.advanceTimersByTimeAsync(1);
      expect(runStuckSweep).toHaveBeenCalledTimes(2); // second pass starts, re-arms with 2s
      await vi.advanceTimersByTimeAsync(2_000);
      expect(runStuckSweep).toHaveBeenCalledTimes(3);
      handle?.stop();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(runStuckSweep).toHaveBeenCalledTimes(3);
    } finally {
      handle?.stop();
    }
  });
});
