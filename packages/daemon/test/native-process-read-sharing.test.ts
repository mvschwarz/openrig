import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("node:child_process", () => ({ execFile: Object.assign(vi.fn(), { [Symbol.for("nodejs.util.promisify.custom")]: execute }) }));
import { readNativeExecutablePaths } from "../src/domain/native-process-executable.js";
import { readNativeProcessArguments, readNativeProcessLaunches, type NativeProcessLaunch } from "../src/domain/native-process-arguments.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() => { vi.resetAllMocks(); Object.defineProperty(process, "platform", { value: "darwin" }); });
afterEach(() => { Object.defineProperty(process, "platform", platform); });
function deferred() {
  let resolve!: (value: { stdout: string }) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<{ stdout: string }>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const reply = (value: unknown) => ({ stdout: JSON.stringify([[7, value], [9, value]]) });
const readers: Array<{
  name: string; read: (pids: number[]) => Promise<Map<number, unknown>>; first: unknown; next: unknown; cap: number;
}> = [
  { name: "executable paths", read: readNativeExecutablePaths, first: "/opt/old/claude", next: "/opt/new/claude", cap: 1024 },
  { name: "arguments", read: readNativeProcessArguments, first: ["claude", "--resume", "old"], next: ["claude", "--resume", "new"], cap: 128 },
  { name: "launch captures", read: readNativeProcessLaunches, first: { argv: ["claude", "--resume", "old"], env: { HOME: "/old" } },
    next: { argv: ["claude", "--resume", "new"], env: { HOME: "/new" } }, cap: 128 },
];

describe.each(readers)("overlapping macOS $name", ({ read, first, next, cap }) => {
  it("starts one helper for ten identical bounded batches, isolates each result, then reads fresh evidence", async () => {
    const pending = deferred();
    execute.mockReturnValueOnce(pending.promise);
    const reads = Array.from({ length: 10 }, (_, i) => read(i % 2 ? [7, 9] : [7, 9, 7, 0, NaN, 2147483648]));
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]![2]).toMatchObject({ timeout: 2000, maxBuffer: cap === 1024 ? 1048576 : 2097152 });
    pending.resolve(reply(first));
    const results = await Promise.all(reads);
    expect(new Set(results).size).toBe(10);
    results[0]!.delete(9);
    const value = results[0]!.get(7);
    if (Array.isArray(value)) value.push("changed by caller");
    else if (value && typeof value === "object") {
      (value as NativeProcessLaunch).argv.push("changed by caller");
      (value as NativeProcessLaunch).env.HOME = "/changed";
    }
    for (const result of results.slice(1)) {
      expect(result.get(7)).toEqual(first);
      expect(result.get(9)).toEqual(first);
    }
    // Same PIDs can exec or rewrite argv: completion must end sharing before the next proof read.
    execute.mockResolvedValueOnce(reply(next));
    expect((await read([7, 9])).get(7)).toEqual(next);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it.each(["unavailable", "malformed", "empty"])("never keeps an %s read for a later caller", async mode => {
    const pending = deferred();
    execute.mockReturnValueOnce(pending.promise);
    const firstRead = read([7, 9]), secondRead = read([7, 9]);
    expect(execute).toHaveBeenCalledTimes(1);
    if (mode === "unavailable") pending.reject(new Error("timeout/denied"));
    else pending.resolve({ stdout: mode === "malformed" ? "not JSON" : "[]" });
    expect((await firstRead).size).toBe(0);
    expect((await secondRead).size).toBe(0);
    execute.mockResolvedValueOnce(reply(next));
    expect((await read([7, 9])).get(7)).toEqual(next);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("does not merge different ordered batches or widen the caller's PID budget", async () => {
    const one = deferred(), two = deferred();
    execute.mockReturnValueOnce(one.promise).mockReturnValueOnce(two.promise);
    const pids = Array.from({ length: cap }, (_, i) => i + 1);
    const firstRead = read([...pids, cap + 1]);
    const sameBoundedRead = read(pids);
    const differentOrder = read([...pids].reverse());
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[0]![1].slice(4)).toHaveLength(cap);
    expect(execute.mock.calls[1]![1].slice(4)).toHaveLength(cap);
    one.resolve(reply(first)); two.resolve(reply(next));
    expect((await firstRead).get(7)).toEqual(first);
    expect((await sameBoundedRead).get(7)).toEqual(first);
    expect((await differentOrder).get(7)).toEqual(next);
  });

  it("starts no helper for an empty or wholly invalid request", async () => {
    expect((await read([])).size).toBe(0);
    expect((await read([0, -1, NaN, Infinity, 1.5, 2147483648])).size).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });
});

it("keeps argv-only reads separate from transient environment captures", async () => {
  const argv = deferred(), launch = deferred();
  execute.mockReturnValueOnce(argv.promise).mockReturnValueOnce(launch.promise);
  const argsRead = readNativeProcessArguments([7]);
  const launchRead = readNativeProcessLaunches([7]);
  expect(execute).toHaveBeenCalledTimes(2);
  const normalRequest = JSON.parse(execute.mock.calls[0]![1][4]);
  const launchRequest = JSON.parse(execute.mock.calls[1]![1][4]);
  expect(normalRequest.environment).toBeUndefined();
  expect(launchRequest.environment).toBe(true);
  argv.resolve(reply(["claude", "--resume", "current"]));
  launch.resolve(reply({ argv: ["claude", "--resume", "current"], env: { HOME: "/private-home" } }));
  expect((await argsRead).get(7)).toEqual(["claude", "--resume", "current"]);
  expect((await launchRead).get(7)?.env).toEqual({ HOME: "/private-home" });
});
