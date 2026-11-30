// #3269 — the CLI verbs of queue delivery by pull, through the real `rig` program with a mocked daemon client:
//   - `rig queue pull --json`: the report on stdout, each item accepted through this host's /api/queue/pull/accept,
//     exit 1 when any entry needs attention;
//   - `rig queue staged`: the sender's listing; a plain 404 (a daemon from before #3269) reads as pull_staging_unsupported,
//     which is what the receiver's pull classifies as an older sender;
//   - `rig queue staged-ack`: the acks come on stdin (deps.readStdin); anything that isn't {acks: [...]} is refused
//     before the daemon is called;
//   - `rig queue create` answered 202 {staged: true}: the "Staged for pull" line, and --verify waits for no delivery.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { QueueDeps } from "../src/commands/queue.js";
import type { CrossHostResult } from "../src/cross-host-executor.js";
import type { HostEntry } from "../src/host-registry.js";
import { QUEUE_PULL_PROTOCOL } from "../src/queue-pull.js";
import { createProgram } from "../src/index.js";

vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return {
    ...actual,
    getDaemonStatus: vi.fn(async () => ({ state: "running", healthy: true, pid: 1234, port: 7433 })),
    getDaemonUrl: vi.fn(() => "http://localhost:7433"),
  };
});

type Answer = { status: number; data: unknown };
interface Call { method: string; path: string; body?: unknown }

function makeDeps(answers: { get?: (path: string) => Answer; post?: (path: string, body: unknown) => Answer }, extra: Partial<QueueDeps> = {}) {
  const calls: Call[] = [];
  const deps: QueueDeps = {
    lifecycleDeps: {} as QueueDeps["lifecycleDeps"],
    clientFactory: () => ({
      get: vi.fn(async (path: string) => { calls.push({ method: "GET", path }); return answers.get?.(path) ?? { status: 200, data: {} }; }),
      getText: vi.fn(async () => ({ status: 200, data: "" })),
      post: vi.fn(async (path: string, body: unknown) => { calls.push({ method: "POST", path, body }); return answers.post?.(path, body) ?? { status: 200, data: {} }; }),
      delete: vi.fn(async () => ({ status: 204, data: null })),
      postText: vi.fn(async () => ({ status: 200, data: "" })),
      postExpectText: vi.fn(async () => ({ status: 200, data: "" })),
    }) as unknown as ReturnType<QueueDeps["clientFactory"]>,
    ...extra,
  };
  return { deps, calls };
}

let stdout: string[];
let stderr: string[];

async function rig(deps: QueueDeps, argv: string[]): Promise<void> {
  const program = createProgram({ queueDeps: deps });
  program.exitOverride();
  await program.parseAsync(["node", "rig", "queue", ...argv]);
}

const listing = (senderHostId: string, items: Array<{ qitemId: string; digest: string }>): CrossHostResult => ({
  ok: true, failedStep: "none", remoteExitCode: 0, stderr: "",
  stdout: JSON.stringify({ protocol: QUEUE_PULL_PROTOCOL, senderHostId, receiver: "laptop-host",
    items: items.map((i) => ({ ...i, payload: { create: { body: i.qitemId } } })) }),
});
const acked = (ids: string[]): CrossHostResult => ({
  ok: true, failedStep: "none", remoteExitCode: 0, stderr: "",
  stdout: JSON.stringify({ protocol: QUEUE_PULL_PROTOCOL, results: ids.map((qitemId) => ({ qitemId, outcome: "accepted" })) }),
});

beforeEach(() => {
  vi.stubEnv("OPENRIG_SESSION_NAME", "seat@rig");
  stdout = [];
  stderr = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { stdout.push(a.map(String).join(" ")); });
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { stderr.push(a.map(String).join(" ")); });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  process.exitCode = undefined;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe("rig queue pull", () => {
  const hosts: HostEntry[] = [
    { id: "vm-a", transport: "ssh", target: "vm-a.lan", queue_pull: true },
    { id: "vm-b", transport: "ssh", target: "vm-b.lan", queue_pull: true, queue_pull_as: "laptop-on-b" },
  ];

  function pullDeps(answerFor: Record<string, (argv: readonly string[], stdin?: string) => CrossHostResult>) {
    const remote: Array<{ host: string; argv: readonly string[]; stdin?: string }> = [];
    let n = 0;
    const made = makeDeps({
      post: (path) => (path === "/api/queue/pull/accept" ? { status: 200, data: { outcome: "accepted", localQitemId: `qitem-local-${++n}` } } : { status: 404, data: {} }),
    }, {
      hostRegistryLoader: () => ({ ok: true, registry: { hosts, pullReceivers: [] } }),
      selfHostId: async () => "laptop-host",
      crossHostRun: async (host, argv, opts) => {
        remote.push({ host: host.id, argv, stdin: opts?.stdin });
        return answerFor[host.id](argv, opts?.stdin);
      },
    });
    return { ...made, remote };
  }

  it("--json prints the report, accepts through this host's daemon, and exits 0 when every entry is pulled and acknowledged", async () => {
    const { deps, calls, remote } = pullDeps({
      "vm-a": (argv) => (argv[2] === "staged" ? listing("host-a", [{ qitemId: "qa", digest: "da" }]) : acked(["qa"])),
      "vm-b": (argv) => (argv[2] === "staged" ? listing("host-b", [{ qitemId: "qb", digest: "db" }]) : acked(["qb"])),
    });

    await rig(deps, ["pull", "--json"]);

    expect(process.exitCode).toBeUndefined();
    const report = JSON.parse(stdout.join("\n")) as { ok: boolean; entries: Array<{ entry: string; outcome: string; acked: number; receiver: string }> };
    expect(report.ok).toBe(true);
    expect(report.entries.map((e) => [e.entry, e.outcome, e.receiver, e.acked])).toEqual([["vm-a", "pulled", "laptop-host", 1], ["vm-b", "pulled", "laptop-on-b", 1]]);
    expect(calls.filter((c) => c.path === "/api/queue/pull/accept").map((c) => (c.body as { entry: string; item: { qitemId: string } })))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ entry: "vm-a", senderHostId: "host-a", item: expect.objectContaining({ qitemId: "qa", digest: "da" }) }),
        expect.objectContaining({ entry: "vm-b", senderHostId: "host-b", item: expect.objectContaining({ qitemId: "qb", digest: "db" }) }),
      ]));
    expect(remote.filter((r) => r.argv[2] === "staged-ack").map((r) => [r.host, r.argv.join(" "), JSON.parse(r.stdin!).acks.map((a: { qitemId: string }) => a.qitemId)])).toEqual(
      expect.arrayContaining([
        ["vm-a", "rig queue staged-ack --for laptop-host --json", ["qa"]],
        ["vm-b", "rig queue staged-ack --for laptop-on-b --json", ["qb"]],
      ]));
  });

  it("exits 1 when an entry fails, and still reports the others", async () => {
    const { deps } = pullDeps({
      "vm-a": () => ({ ok: false, failedStep: "ssh-unreachable", sshStderr: "ssh: connect to host vm-a.lan: No route to host" }),
      "vm-b": (argv) => (argv[2] === "staged" ? listing("host-b", [{ qitemId: "qb", digest: "db" }]) : acked(["qb"])),
    });

    await rig(deps, ["pull", "--json"]);

    expect(process.exitCode).toBe(1);
    const report = JSON.parse(stdout.join("\n")) as { ok: boolean; entries: Array<{ entry: string; outcome: string }> };
    expect(report.ok).toBe(false);
    expect(report.entries.map((e) => [e.entry, e.outcome])).toEqual([["vm-a", "unreachable"], ["vm-b", "pulled"]]);
  });

  it("without --json prints the text report", async () => {
    const { deps } = pullDeps({
      "vm-a": (argv) => (argv[2] === "staged" ? listing("host-a", []) : acked([])),
      "vm-b": () => ({ ok: false, failedStep: "remote-command-failed", stdout: "", stderr: "error: unknown command 'staged'", remoteExitCode: 1 }),
    });

    await rig(deps, ["pull"]);

    expect(process.exitCode).toBe(1);
    expect(stdout.join("\n").split("\n")).toEqual([
      "vm-a: listed 0, accepted 0, already here 0, acknowledged 0",
      "vm-b: unsupported (the sender's OpenRig does not support pull staging; nothing there was cleared)",
    ]);
  });

  it("--host naming an entry that isn't opted in: a JSON error and exit 1, with no connection", async () => {
    const { deps, remote, calls } = pullDeps({});

    await rig(deps, ["pull", "--host", "vm-a", "--host", "vm-z", "--json"]);

    expect(process.exitCode).toBe(1);
    expect(JSON.parse(stdout.join("\n"))).toEqual({ ok: false, error: "not an ssh entry with queue_pull: true: vm-z. Opt an entry in with: rig host edit <id> --queue-pull" });
    expect(remote).toEqual([]);
    expect(calls.filter((c) => c.method === "POST")).toEqual([]);
  });

  it("--host is repeatable and limits the pull to the named entries", async () => {
    const { deps, remote } = pullDeps({
      "vm-b": (argv) => (argv[2] === "staged" ? listing("host-b", []) : acked([])),
    });

    await rig(deps, ["pull", "--host", "vm-b", "--json"]);

    expect(process.exitCode).toBeUndefined();
    expect(remote.map((r) => r.host)).toEqual(["vm-b"]);
  });
});

describe("rig queue staged", () => {
  it("asks this host's daemon for the rows staged for the receiver and prints them as JSON", async () => {
    const body = { protocol: QUEUE_PULL_PROTOCOL, senderHostId: "host-a", receiver: "laptop", items: [{ qitemId: "q1", digest: "d1" }] };
    const { deps, calls } = makeDeps({ get: () => ({ status: 200, data: body }) });

    await rig(deps, ["staged", "--for", "laptop", "--json"]);

    expect(calls).toEqual([{ method: "GET", path: "/api/queue/pull/staged?for=laptop&limit=200" }]);
    expect(JSON.parse(stdout.join("\n"))).toEqual(body);
    expect(process.exitCode).toBeUndefined();
  });

  it("a plain 404 (a daemon from before #3269) reads as pull_staging_unsupported, exit 1", async () => {
    const { deps } = makeDeps({ get: () => ({ status: 404, data: { error: "Not Found" } }) });

    await rig(deps, ["staged", "--for", "laptop", "--json"]);

    expect(JSON.parse(stdout.join("\n"))).toEqual({ error: "pull_staging_unsupported", message: "This host's daemon does not support pull staging (it predates #3269)." });
    expect(process.exitCode).toBe(1);
  });

  it("a 404 for an unknown receiver keeps the daemon's own error", async () => {
    const refusal = { error: "pull_receiver_unknown", message: "No host in this host's registry named 'nobody' receives queue rows by pull (queue_delivery: pull)." };
    const { deps } = makeDeps({ get: () => ({ status: 404, data: refusal }) });

    await rig(deps, ["staged", "--for", "nobody", "--json"]);

    expect(JSON.parse(stdout.join("\n"))).toEqual(refusal);
    expect(process.exitCode).toBe(1);
  });

  it("without --json prints one line per row, or that nothing is staged", async () => {
    const { deps } = makeDeps({ get: () => ({ status: 200, data: { protocol: QUEUE_PULL_PROTOCOL, items: [
      { qitemId: "q1", receiver: "laptop", destinationSession: "dev@rig", state: "awaiting-pull", stagedAt: "2026-11-30T10:00:00.000Z", summary: "fix it" },
      { qitemId: "q2", receiver: "laptop", destinationSession: "dev@rig", state: "accepted", stagedAt: "2026-11-30T09:00:00.000Z", acceptedLocalQitemId: "ql2" },
    ] } }) });

    await rig(deps, ["staged", "--state", "all"]);

    expect(stdout).toEqual([
      "q1  dev@rig@laptop  awaiting pull by laptop since 2026-11-30T10:00:00.000Z  fix it",
      "q2  dev@rig@laptop  accepted as ql2",
    ]);

    stdout.length = 0;
    const empty = makeDeps({ get: () => ({ status: 200, data: { items: [] } }) });
    await rig(empty.deps, ["staged"]);
    expect(stdout).toEqual(["Nothing staged."]);
  });
});

describe("rig queue staged-ack", () => {
  it("reads the acks from stdin and posts them with the receiver", async () => {
    const acks = [{ qitemId: "q1", digest: "d1", localQitemId: "ql1" }];
    const answer = { protocol: QUEUE_PULL_PROTOCOL, receiver: "laptop", results: [{ qitemId: "q1", outcome: "accepted" }] };
    const { deps, calls } = makeDeps({ post: () => ({ status: 200, data: answer }) }, { readStdin: async () => JSON.stringify({ acks }) });

    await rig(deps, ["staged-ack", "--for", "laptop", "--json"]);

    expect(calls).toEqual([{ method: "POST", path: "/api/queue/pull/ack", body: { for: "laptop", acks } }]);
    expect(JSON.parse(stdout.join("\n"))).toEqual(answer);
    expect(process.exitCode).toBeUndefined();
  });

  it.each([
    ["text that isn't JSON", "not json"],
    ["an empty stdin", ""],
    ["JSON without acks", JSON.stringify({ qitemId: "q1" })],
    ["acks that aren't a list", JSON.stringify({ acks: { qitemId: "q1" } })],
    ["a JSON null", "null"],
  ])("refuses %s before calling the daemon, exit 1", async (_label, input) => {
    const { deps, calls } = makeDeps({}, { readStdin: async () => input });

    await rig(deps, ["staged-ack", "--for", "laptop", "--json"]);

    expect(JSON.parse(stdout.join("\n"))).toEqual({ error: "stdin must be JSON {\"acks\": [{\"qitemId\", \"digest\", \"localQitemId\"}]}" });
    expect(process.exitCode).toBe(1);
    expect(calls).toEqual([]);
  });

  it("a plain 404 (a daemon from before #3269) reads as pull_staging_unsupported", async () => {
    const { deps } = makeDeps({ post: () => ({ status: 404, data: { error: "Not Found" } }) }, { readStdin: async () => JSON.stringify({ acks: [] }) });

    await rig(deps, ["staged-ack", "--for", "laptop", "--json"]);

    expect(JSON.parse(stdout.join("\n"))).toMatchObject({ error: "pull_staging_unsupported" });
    expect(process.exitCode).toBe(1);
  });
});

describe("rig queue create answered with a staged row", () => {
  const staged = { qitemId: "qitem-staged-1", staged: true, delivery: "pull", receiver: "laptop", state: "awaiting-pull" };

  it("prints the Staged for pull line, and --verify waits for no delivery", async () => {
    const sleep = vi.fn(async () => {});
    const { deps, calls } = makeDeps({ post: (path) => (path === "/api/queue/create" ? { status: 202, data: staged } : { status: 404, data: {} }) },
      { deliveryVerify: { timeoutMs: 5_000, intervalMs: 10, sleep } });

    await rig(deps, ["create", "--source", "orch@rig-a", "--destination", "dev@rig-b", "--host", "laptop", "--body", "do it", "--verify", "--no-nudge", "--json"]);

    expect(stderr).toContain(
      "Staged for pull: qitem-staged-1 waits on this host, awaiting laptop. It is not delivered until that host runs 'rig queue pull' " +
      "and accepts it; 'rig queue staged' lists what is waiting. --verify has no delivery to wait for yet.");
    expect(sleep).not.toHaveBeenCalled();
    // No read of the row or its delivery after the create.
    expect(calls.filter((c) => c.method === "GET" && c.path.startsWith("/api/queue/"))).toEqual([]);
    const out = JSON.parse(stdout[stdout.length - 1]) as Record<string, unknown>;
    // The daemon's own staged answer, not a --verify delivery result: that path adds persisted: true and replaces
    // `delivery` with its outcome object.
    expect(out).toMatchObject({ qitemId: "qitem-staged-1", staged: true, delivery: "pull", state: "awaiting-pull" });
    expect(out).not.toHaveProperty("persisted");
    expect(process.exitCode).toBeUndefined();
  });

  it("without --verify the line has no --verify sentence", async () => {
    const { deps } = makeDeps({ post: (path) => (path === "/api/queue/create" ? { status: 202, data: staged } : { status: 404, data: {} }) });

    await rig(deps, ["create", "--source", "orch@rig-a", "--destination", "dev@rig-b", "--host", "laptop", "--body", "do it", "--json"]);

    const line = stderr.find((l) => l.startsWith("Staged for pull:"));
    expect(line).toBe("Staged for pull: qitem-staged-1 waits on this host, awaiting laptop. It is not delivered until that host runs 'rig queue pull' " +
      "and accepts it; 'rig queue staged' lists what is waiting.");
    expect(process.exitCode).toBeUndefined();
  });
});
