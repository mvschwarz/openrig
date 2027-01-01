// A queue read changes nothing, so a failed one must not warn about a write. Panels show a failed command's last
// stderr line, which made a timed-out refresh read as a write that might have happened.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { QueueDeps } from "../src/commands/queue.js";
import { createProgram } from "../src/index.js";
import { runProgram } from "../src/cli-error.js";
import { DaemonConnectionError, DaemonResponseError, DaemonTimeoutError } from "../src/client.js";

vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return {
    ...actual,
    getDaemonStatus: vi.fn(async () => ({ state: "running", healthy: true, pid: 1234, port: 7433 })),
    getDaemonUrl: vi.fn(() => "http://localhost:7433"),
  };
});

describe("queue transport failures warn about a write only for a write", () => {
  let home: string;
  let stderr: string[];

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "queue-read-failure-"));
    vi.stubEnv("OPENRIG_HOME", home);
    vi.stubEnv("OPENRIG_SESSION_NAME", "lead@rig-a");
    stderr = [];
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { stderr.push(a.join(" ")); });
    process.exitCode = undefined;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  async function fail(argv: string[], error: Error): Promise<void> {
    const reject = vi.fn(async () => { throw error; });
    const deps: QueueDeps = {
      lifecycleDeps: {} as QueueDeps["lifecycleDeps"],
      clientFactory: () => ({ get: reject, post: reject, isLocalInstance: async () => true }) as unknown as ReturnType<QueueDeps["clientFactory"]>,
    };
    const program = createProgram({ queueDeps: deps });
    program.exitOverride();
    const json = argv[0] === "transfer" && argv[1] !== "status" ? [] : ["--json"];
    await expect(program.parseAsync(["node", "rig", "queue", ...argv, ...json])).rejects.toBe(error);
  }

  const READS: string[][] = [
    ["list"],
    ["show", "qitem-1"],
    ["transitions", "qitem-1"],
    ["overdue"],
    ["undelivered"],
    ["whoami"],
    ["wait"],
    ["artifact", "qitem-1"],
    ["staged", "--for", "vps-b"],
    ["inbox-pending", "dev@rig-a"],
    ["outbox-list", "lead@rig-a"],
    ["transfer", "status"],
  ];

  for (const argv of READS) {
    it(`${argv.slice(0, argv[0] === "transfer" ? 2 : 1).join(" ")} that gets no answer says so last, with no write warning`, async () => {
      await fail(argv, new DaemonTimeoutError("no answer within 5000ms"));
      expect(stderr.join("\n")).not.toContain("write outcome");
      expect(stderr.at(-1)).toBe("queue request got no answer in time: no answer within 5000ms");
    });
  }

  it("list that can't connect has no write warning", async () => {
    await fail(["list"], new DaemonConnectionError("connection refused"));
    expect(stderr.join("\n")).not.toContain("write outcome");
    expect(stderr.at(-1)).toBe("queue transport failure: connection refused");
  });

  // What the person sees from the real entry point: the shared render prints after the command's own lines.
  async function run(argv: string[], error: Error): Promise<string> {
    const reject = vi.fn(async () => { throw error; });
    const program = createProgram({ queueDeps: {
      lifecycleDeps: {} as QueueDeps["lifecycleDeps"],
      clientFactory: () => ({ get: reject, post: reject, isLocalInstance: async () => true }) as unknown as ReturnType<QueueDeps["clientFactory"]>,
    } });
    const printed: string[] = [];
    await runProgram(program, ["node", "rig", "queue", ...argv], { out: (l) => printed.push(l), err: (l) => printed.push(l), exit: () => {} });
    return [...stderr, ...printed].join("\n");
  }

  const FAILURES: Array<[string, () => Error]> = [
    ["gets no answer", () => new DaemonTimeoutError("no answer within 5000ms")],
    ["gets an unreadable answer", () => new DaemonResponseError(200, "<html>")],
    ["loses the connection", () => new DaemonConnectionError("socket hang up", "ECONNRESET")],
  ];

  for (const [name, error] of FAILURES) {
    for (const json of [[], ["--json"]]) {
      it(`a read that ${name} ends by saying it is safe to repeat (${json[0] ?? "plain"})`, async () => {
        const text = await run(["list", ...json], error());
        expect(text).not.toMatch(/may or may not have been applied|before any retry|command's effect/);
        expect(text).toContain("safe to repeat");
      });
    }
  }

  // #275: a connection this machine blocked keeps its own explanation and step; only the write wording goes.
  for (const json of [[], ["--json"]]) {
    const blocked = () => new DaemonConnectionError("connect EPERM", "EPERM");
    it(`a blocked read keeps the blocked-connection help (${json[0] ?? "plain"})`, async () => {
      const text = await run(["list", ...json], blocked());
      expect(text).toContain("This machine blocked the connection");
      expect(text).toContain("the help guide");
      expect(text).toContain("This command only reads, so nothing was changed.");
      expect(text).not.toMatch(/safe to repeat|Reconcile|write (failed|was applied)/);
    });

    it(`a blocked write keeps its advice (${json[0] ?? "plain"})`, async () => {
      const text = await run(["claim", "qitem-1", ...json], blocked());
      expect(text).toContain("This machine blocked the connection");
      expect(text).toContain("the help guide");
      expect(text).not.toContain("only reads");
    });
  }

  it("a write that gets no answer still says its outcome is unknown, through the same entry point", async () => {
    const text = await run(["claim", "qitem-1"], new DaemonTimeoutError("no answer within 5000ms"));
    expect(text).toContain("The command's outcome is UNKNOWN");
    expect(text).toContain("before any retry");
  });

  const WRITES: Array<[string, () => string[]]> = [
    ["claim", () => ["claim", "qitem-1"]],
    ["staged --push", () => ["staged", "--push", "--for", "vps-b"]],
    ["transfer replay", () => {
      const file = path.join(home, "record.json");
      fs.writeFileSync(file, "{}");
      return ["transfer", "replay", file];
    }],
  ];

  for (const [name, argv] of WRITES) {
    it(`${name}, a write, still says its outcome is indeterminate`, async () => {
      await fail(argv(), new DaemonTimeoutError("no answer within 5000ms"));
      expect(stderr.join("\n")).toContain("The write outcome is INDETERMINATE");
    });
  }
});
