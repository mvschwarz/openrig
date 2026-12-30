// Measurement only, on the production read path: the macOS argument helper's slow read is recorded with what actually
// happened (timed out, failed, or how many argument lists came back), and callers still get the same map as before.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const helper = vi.hoisted(() => ({ run: null as null | ((args: string[]) => Promise<string>) }));
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  // The module promisifies execFile once; a plain callback function resolves with the value passed to the callback.
  const execFile = (_file: string, args: string[], _options: unknown, callback: (error: unknown, value?: unknown) => void) => {
    helper.run!(args).then(stdout => callback(null, { stdout, stderr: "" }), error => callback(error));
  };
  return { ...actual, execFile };
});

import { readNativeProcessArguments } from "../src/domain/native-process-arguments.js";
import { configureSyncSiteRecorder } from "../src/domain/sync-site-wrap.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
let records: Array<Record<string, unknown>>;
beforeEach(() => {
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  records = [];
  configureSyncSiteRecorder({ recordDiagnostic: (record: Record<string, unknown>) => { records.push(record); return true; } } as never);
});
afterEach(() => { Object.defineProperty(process, "platform", platform); configureSyncSiteRecorder(undefined); helper.run = null; });

const after = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** The helper's JSON answer for the requested pids it gives arguments for. */
const answer = (args: string[], give: number[]) => JSON.stringify(args.slice(4).map(r => JSON.parse(r).pid)
  .filter((pid: number) => give.includes(pid)).map((pid: number) => [pid, ["codex", "resume"]]));

it("a helper that times out: callers get no argument lists, as before, and the record says timed_out with none returned", async () => {
  helper.run = async () => { await after(260); throw Object.assign(new Error("Command failed"), { killed: true, signal: "SIGTERM" }); };
  const result = await readNativeProcessArguments([71001, 71002]);
  expect(result.size).toBe(0);
  expect(records).toEqual([expect.objectContaining({ schema: "openrig.process-arguments/v1", requested: 2, returned: 0, outcome: "timed_out", platform: "darwin" })]);
  expect(records[0]!.elapsedMs).toBeGreaterThanOrEqual(250);
});

it("a helper that fails outright is recorded as failed, not ok", async () => {
  helper.run = async () => { await after(260); throw Object.assign(new Error("Command failed"), { code: 1 }); };
  expect((await readNativeProcessArguments([71011])).size).toBe(0);
  expect(records).toEqual([expect.objectContaining({ requested: 1, returned: 0, outcome: "failed" })]);
});

it("a helper that answers for some processes only is recorded as partial, with the count that came back", async () => {
  helper.run = async (args) => { await after(260); return answer(args, [71021]); };
  const result = await readNativeProcessArguments([71021, 71022]);
  expect([...result.keys()]).toEqual([71021]);
  expect(records).toEqual([expect.objectContaining({ requested: 2, returned: 1, outcome: "partial" })]);
});

it("a fast helper read writes nothing", async () => {
  helper.run = async (args) => answer(args, [71031]);
  expect((await readNativeProcessArguments([71031])).size).toBe(1);
  expect(records).toEqual([]);
});
