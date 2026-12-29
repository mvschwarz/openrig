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
import { queueRecoveryCommand } from "../src/queue-recovery-command.js";
import type { CrossHostResult } from "../src/cross-host-executor.js";
import type { HostEntry } from "../src/host-registry.js";
import { PULL_MAX_PAGES, QUEUE_PULL_PROTOCOL, type PullCursor, type PullCursorStore } from "../src/queue-pull.js";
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

function makeDeps(answers: { get?: (path: string) => Answer; post?: (path: string, body: unknown) => Answer; localInstance?: boolean }, extra: Partial<QueueDeps> = {}) {
  const calls: Call[] = [];
  const deps: QueueDeps = {
    lifecycleDeps: {} as QueueDeps["lifecycleDeps"],
    clientFactory: (baseUrl: string) => ({
      baseUrl,
      isLocalInstance: vi.fn(async () => answers.localInstance ?? true),
      localInstanceId: vi.fn(async () => (answers.localInstance ?? true) ? "laptop-home" : undefined),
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
/** A cursor store in memory, so no pull here reads or writes this home's queue-pull-cursors.json. */
const memoryCursors = (): PullCursorStore => {
  const saved = new Map<string, PullCursor>();
  return { get: (entry) => saved.get(entry), set: (entry, _receiver, cursor) => { if (cursor === undefined) saved.delete(entry); else saved.set(entry, cursor); } };
};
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

  function pullDeps(answerFor: Record<string, (argv: readonly string[], stdin?: string) => CrossHostResult>, localInstance = true, cursorStore: PullCursorStore = memoryCursors()) {
    const remote: Array<{ host: string; argv: readonly string[]; stdin?: string }> = [];
    let n = 0;
    const made = makeDeps({
      post: (path) => (path === "/api/queue/pull/accept" ? { status: 200, data: { outcome: "accepted", localQitemId: `qitem-local-${++n}` } } : { status: 404, data: {} }),
      localInstance,
    }, {
      hostRegistryLoader: () => ({ ok: true, registry: { hosts, pullReceivers: [] } }),
      selfHostId: async () => "laptop-host",
      pullCursorStore: cursorStore,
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
        ["vm-a", "rig queue staged-ack --for laptop-host --sender host-a --json", ["qa"]],
        ["vm-b", "rig queue staged-ack --for laptop-on-b --sender host-b --json", ["qb"]],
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
    expect(JSON.parse(stdout.join("\n"))).toEqual({ ok: false, error: "not an ssh or http entry with queue_pull: true: vm-z. Opt an entry in with: rig host edit <id> --queue-pull" });
    expect(remote).toEqual([]);
    expect(calls.filter((c) => c.method === "POST")).toEqual([]);
  });

  it("a daemon that isn't this home's own: exit 1 with the reason, and no ssh call, accept or acknowledgement", async () => {
    const { deps, remote, calls } = pullDeps({
      "vm-a": (argv) => (argv[2] === "staged" ? listing("host-a", [{ qitemId: "qa", digest: "da" }]) : acked(["qa"])),
      "vm-b": (argv) => (argv[2] === "staged" ? listing("host-b", [{ qitemId: "qb", digest: "db" }]) : acked(["qb"])),
    }, false);

    await rig(deps, ["pull"]);

    expect(process.exitCode).toBe(1);
    expect(stderr).toContain("the daemon at http://localhost:7433 isn't confirmed as this home's own daemon: it answered as another instance, or didn't answer /healthz within 1 s. " +
      "A pull writes this host's queue, so it lists and clears nothing. Check OPENRIG_URL and this home's daemon, then run the pull again.");
    expect(stdout).toEqual([]);
    expect(remote).toEqual([]);
    expect(calls.filter((c) => c.method === "POST")).toEqual([]);
  });

  it("lists each sender in pages: --limit, then --after the last page's nextAfter", async () => {
    const page = (items: Array<{ qitemId: string; digest: string }>, nextAfter: string | null): CrossHostResult => {
      const base = listing("host-a", items);
      return { ...base, stdout: JSON.stringify({ ...JSON.parse((base as { stdout: string }).stdout), nextAfter }) };
    };
    const { deps, remote } = pullDeps({
      "vm-a": (argv, stdin) => {
        if (argv[2] === "staged-ack") return acked((JSON.parse(stdin!) as { acks: Array<{ qitemId: string }> }).acks.map((a) => a.qitemId));
        return argv.includes("--after") ? page([{ qitemId: "qa2", digest: "da2" }], null) : page([{ qitemId: "qa1", digest: "da1" }], "qa1");
      },
    });

    await rig(deps, ["pull", "--host", "vm-a", "--json"]);

    expect(process.exitCode).toBeUndefined();
    expect(remote.map((r) => r.argv.join(" "))).toEqual([
      "rig queue staged --for laptop-host --limit 200 --json",
      "rig queue staged-ack --for laptop-host --sender host-a --json",
      "rig queue staged --for laptop-host --limit 200 --after qa1 --json",
      "rig queue staged-ack --for laptop-host --sender host-a --json",
    ]);
    expect((JSON.parse(stdout.join("\n")) as { entries: Array<{ acked: number }> }).entries[0].acked).toBe(2);
  });

  it("--host is repeatable and limits the pull to the named entries", async () => {
    const { deps, remote } = pullDeps({
      "vm-b": (argv) => (argv[2] === "staged" ? listing("host-b", []) : acked([])),
    });

    await rig(deps, ["pull", "--host", "vm-b", "--json"]);

    expect(process.exitCode).toBeUndefined();
    expect(remote.map((r) => r.host)).toEqual(["vm-b"]);
  });

  // A note about where the last pull stopped, or about the page limit, is reported in the entry's cursorNote. The pull
  // went on and delivered, so it doesn't change the exit status; a failed entry, an item not accepted or not
  // acknowledged, and a possible duplicate still do.
  describe("a cursor note and the exit status", () => {
    const ackAll = (stdin: string | undefined): CrossHostResult => acked((JSON.parse(stdin!) as { acks: Array<{ qitemId: string }> }).acks.map((a) => a.qitemId));
    const unknownCursor: CrossHostResult = { ok: false, failedStep: "remote-command-failed", stdout: `${JSON.stringify({ error: "pull_cursor_unknown" })}\n`, stderr: "", remoteExitCode: 1 };
    const storeOf = (saved: PullCursor | undefined, failure?: "get" | "set"): PullCursorStore => ({
      get: () => { if (failure === "get") throw new Error("EACCES: permission denied"); return saved; },
      set: () => { if (failure === "set") throw new Error("EROFS: read-only file system"); },
    });
    const knownCursor: PullCursor = { after: "q-old", senderHostId: "host-a" };
    // vm-a lists one item, qa, for any cursor but q-gone, which it doesn't know.
    const onePage = (argv: readonly string[], stdin?: string): CrossHostResult => {
      if (argv[2] === "staged-ack") return ackAll(stdin);
      return argv.includes("q-gone") ? unknownCursor : listing("host-a", [{ qitemId: "qa", digest: "da" }]);
    };
    const pages = (argv: readonly string[], stdin?: string): CrossHostResult => {
      if (argv[2] === "staged-ack") return ackAll(stdin);
      const n = argv.includes("--after") ? Number(argv[argv.indexOf("--after") + 1].replace("qp-", "")) + 1 : 1;
      const base = listing("host-a", [{ qitemId: `qp-${n}`, digest: `dp-${n}` }]);
      return { ...base, stdout: JSON.stringify({ ...JSON.parse((base as { stdout: string }).stdout), nextAfter: `qp-${n}` }) };
    };

    it.each([
      ["a saved point the sender doesn't know", storeOf({ after: "q-gone", senderHostId: "host-a" }), onePage, /the sender doesn't know q-gone, where the last pull stopped/, 1],
      ["a saved point that can't be read", storeOf(undefined, "get"), onePage, /couldn't read where the last pull stopped \(EACCES/, 1],
      ["a saved point that can't be written", storeOf(knownCursor, "set"), onePage, /couldn't save where this pull stopped \(EROFS/, 1],
      ["a saved point from another sender", storeOf({ after: "q-old", senderHostId: "host-x" }), onePage, /the saved cursor belongs to a different sender/, 1],
      ["the page limit", storeOf(undefined), pages, new RegExp(`stopped after ${PULL_MAX_PAGES} pages`), PULL_MAX_PAGES],
    ])("%s: the pull exits 0 and reports the note", async (_name, store, answer, note, delivered) => {
      const { deps } = pullDeps({ "vm-a": answer }, true, store);

      await rig(deps, ["pull", "--host", "vm-a", "--json"]);

      expect(process.exitCode).toBeUndefined();
      const report = JSON.parse(stdout.join("\n")) as { ok: boolean; entries: Array<{ outcome: string; accepted: number; acked: number; cursorNote?: string; error?: string }> };
      expect(report.ok).toBe(true);
      expect(report.entries[0]).toMatchObject({ outcome: "pulled", accepted: delivered, acked: delivered });
      expect(report.entries[0].cursorNote).toMatch(note);
      expect(report.entries[0].error).toBeUndefined();
    });

    it("prints the note on its own line", async () => {
      const { deps } = pullDeps({ "vm-a": onePage }, true, storeOf({ after: "q-gone", senderHostId: "host-a" }));

      await rig(deps, ["pull", "--host", "vm-a"]);

      expect(process.exitCode).toBeUndefined();
      const lines = stdout.join("\n").split("\n");
      expect(lines[0]).toBe("vm-a: listed 1, accepted 1, already here 0, acknowledged 1");
      expect(lines).toContain("  cursor: the sender doesn't know q-gone, where the last pull stopped; listed from the first page");
    });

    it("a cursor note beside an item that was not acknowledged still exits 1", async () => {
      const { deps } = pullDeps({
        "vm-a": (argv) => {
          if (argv[2] === "staged-ack") return acked(["qa"]);
          return argv.includes("q-gone") ? unknownCursor : listing("host-a", [{ qitemId: "qa", digest: "da" }, { qitemId: "qb", digest: "db" }]);
        },
      }, true, storeOf({ after: "q-gone", senderHostId: "host-a" }));

      await rig(deps, ["pull", "--host", "vm-a", "--json"]);

      expect(process.exitCode).toBe(1);
      const report = JSON.parse(stdout.join("\n")) as { ok: boolean; entries: Array<{ acked: number; cursorNote?: string; error?: string }> };
      expect(report.ok).toBe(false);
      expect(report.entries[0]).toMatchObject({ acked: 1, error: "some items were not accepted or not acknowledged; they stay staged on the sender" });
      expect(report.entries[0].cursorNote).toMatch(/the sender doesn't know q-gone/);
    });

    it("a cursor note beside a failed entry still exits 1, and the failure keeps the note in its error", async () => {
      const { deps } = pullDeps({
        "vm-a": () => ({ ok: false, failedStep: "ssh-unreachable", sshStderr: "ssh: connect to host vm-a.lan: No route to host" }),
      }, true, storeOf(undefined, "get"));

      await rig(deps, ["pull", "--host", "vm-a", "--json"]);

      expect(process.exitCode).toBe(1);
      const report = JSON.parse(stdout.join("\n")) as { ok: boolean; entries: Array<{ outcome: string; error?: string }> };
      expect(report.ok).toBe(false);
      expect(report.entries[0].outcome).toBe("unreachable");
      expect(report.entries[0].error).toMatch(/No route to host.*couldn't read where the last pull stopped/);
    });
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

  it("--after passes the page cursor through; without --json a full page says how to read the next one", async () => {
    const { deps, calls } = makeDeps({ get: () => ({ status: 200, data: { protocol: QUEUE_PULL_PROTOCOL, nextAfter: "q2", items: [
      { qitemId: "q2", receiver: "laptop", destinationSession: "dev@rig", state: "awaiting-pull", stagedAt: "2026-11-30T10:00:00.000Z" },
    ] } }) });

    await rig(deps, ["staged", "--for", "laptop", "--limit", "1", "--after", "q1"]);

    expect(calls).toEqual([{ method: "GET", path: "/api/queue/pull/staged?for=laptop&limit=1&after=q1" }]);
    expect(stdout).toEqual([
      "q2  dev@rig@laptop  awaiting pull by laptop since 2026-11-30T10:00:00.000Z",
      "More rows may follow: add --after 'q2'",
    ]);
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
  it("posts the acks from stdin with the receiver and the --sender id to the sender-checked route", async () => {
    const acks = [{ qitemId: "q1", digest: "d1", localQitemId: "ql1" }];
    const answer = { protocol: QUEUE_PULL_PROTOCOL, receiver: "laptop", results: [{ qitemId: "q1", outcome: "accepted" }] };
    const { deps, calls } = makeDeps({ post: () => ({ status: 200, data: answer }) }, { readStdin: async () => JSON.stringify({ acks }) });

    await rig(deps, ["staged-ack", "--for", "laptop", "--sender", "host-a", "--json"]);

    expect(calls).toEqual([{ method: "POST", path: "/api/queue/pull/v2/ack", body: { for: "laptop", acks, expectedSenderHostId: "host-a" } }]);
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

    await rig(deps, ["staged-ack", "--for", "laptop", "--sender", "host-a", "--json"]);

    expect(JSON.parse(stdout.join("\n"))).toEqual({ error: "stdin must be JSON {\"acks\": [{\"qitemId\", \"digest\", \"localQitemId\"}]}" });
    expect(process.exitCode).toBe(1);
    expect(calls).toEqual([]);
  });

  it("refuses a run without --sender, or with a blank one, before calling the daemon", async () => {
    const { deps, calls } = makeDeps({}, { readStdin: async () => JSON.stringify({ acks: [] }) });

    await rig(deps, ["staged-ack", "--for", "laptop", "--sender", " ", "--json"]);
    expect(JSON.parse(stdout.join("\n"))).toEqual({ error: "--sender is the host id the listing reported" });
    // A missing required option ends the command (exit 1) before any request.
    await expect(rig(deps, ["staged-ack", "--for", "laptop", "--json"])).rejects.toThrow(/process.exit unexpectedly called with "1"/);
    expect(calls).toEqual([]);
  });

  it("a plain 404 (a daemon without the sender-checked route) reads as pull_staging_unsupported", async () => {
    const { deps } = makeDeps({ post: () => ({ status: 404, data: { error: "Not Found" } }) }, { readStdin: async () => JSON.stringify({ acks: [] }) });

    await rig(deps, ["staged-ack", "--for", "laptop", "--sender", "host-a", "--json"]);

    expect(JSON.parse(stdout.join("\n"))).toMatchObject({ error: "pull_staging_unsupported" });
    expect(process.exitCode).toBe(1);
  });
});

describe("rig queue create answered with a staged row", () => {
  const destinationRead = process.platform === "win32"
    ? queueRecoveryCommand("qitem-req-1", "<destination-daemon-url>")
    : "OPENRIG_URL='<destination-daemon-url>' rig queue show 'qitem-req-1' --full --json";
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

    expect(stderr.filter((line) => line.startsWith("Queue create request ID:") || line.startsWith("Staged for pull:"))).toEqual([
      expect.stringMatching(/^Queue create request ID: \S+ \(not proof of persistence\)\. Check the result before retrying with this ID\.$/),
      "Staged for pull: qitem-staged-1 waits on this host, awaiting laptop. It is not delivered until that host runs 'rig queue pull' " +
        "and accepts it; 'rig queue staged' lists what is waiting.",
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  it.each([false, true])("with output.compact on, a staged answer prints whole, never as a row on the receiver (json=%s)", async (json) => {
    vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "true");
    const { deps } = makeDeps({ post: (path) => (path === "/api/queue/create" ? { status: 202, data: staged } : { status: 404, data: {} }) });

    await rig(deps, ["create", "--source", "orch@rig-a", "--destination", "dev@rig-b", "--host", "laptop", "--body", "do it", ...(json ? ["--json"] : [])]);

    expect(JSON.parse(stdout.join("\n"))).toEqual(staged);
    expect(stdout.join("\n")).not.toContain("the row lives on that daemon");
    expect(stderr.some((l) => l.startsWith("Staged for pull: qitem-staged-1"))).toBe(true);
    expect(process.exitCode).toBeUndefined();
  });

  it("a same-id retry answered with an accepted stage says it was already accepted, not that it waits", async () => {
    const accepted = { ...staged, state: "accepted", acceptedLocalQitemId: "qitem-local-9" };
    const { deps } = makeDeps({ post: (path) => (path === "/api/queue/create" ? { status: 202, data: accepted } : { status: 404, data: {} }) });

    await rig(deps, ["create", "--id", "qitem-staged-1", "--source", "orch@rig-a", "--destination", "dev@rig-b", "--host", "laptop", "--body", "do it", "--json"]);

    expect(stderr).toContain("Already accepted: qitem-staged-1 was staged for pull, and laptop already accepted it as qitem-local-9. Nothing new was staged.");
    expect(stderr.some((l) => l.startsWith("Staged for pull:"))).toBe(false);
    expect(JSON.parse(stdout[stdout.length - 1])).toEqual(accepted);
    expect(process.exitCode).toBeUndefined();
  });

  it.each([
    // #3269: the daemon reached decides by its own registry, so both read paths are named; a long listing is followed.
    ["names the destination as a pull receiver: the hint points at this host's stage, and at the destination if that daemon pushes",
      () => ({ ok: true as const, registry: { hosts: [], pullReceivers: [{ id: "laptop", queue_delivery: "pull" as const }] } }),
      "This CLI's host registry says destination host 'laptop' receives by pull. If the daemon this command reached does too, this create " +
      "is staged there, not sent: at the same endpoint and OPENRIG_HOME, run rig queue staged --state all --json, and while 'qitem-req-1' " +
      "isn't listed and the answer names a nextAfter, run it again with --after <nextAfter>. If that daemon pushes to 'laptop' instead, " +
      `replace <destination-daemon-url> with its registered daemon URL and run: ${destinationRead}.`],
    ["can't be read: the hint keeps the destination daemon's read-back",
      () => ({ ok: false as const, error: "host registry not found at /fixture/hosts.yaml" }),
      "For destination host 'laptop', replace <destination-daemon-url> with its registered daemon URL and run: " +
      `${destinationRead}.`],
  ])("the request-ID recovery hint, when this CLI's registry %s", async (_label, hostRegistryLoader, reconcile) => {
    const { deps, calls } = makeDeps({
      post: () => ({ status: 502, data: { error: "destination_unconfirmed", outcome: "indeterminate" } }),
    }, { hostRegistryLoader });

    await rig(deps, ["create", "--id", "qitem-req-1", "--source", "orch@rig-a", "--destination", "dev@rig-b", "--host", "laptop", "--body", "do it", "--json"]);

    expect(JSON.parse(stdout.join("\n"))).toMatchObject({
      qitemId: "qitem-req-1",
      outcome: "indeterminate",
      recovery: `${reconcile} The receiving daemon may not be able to match a retry to this create, so a retry may deliver it again: ` +
        "check that host first, then retry with the same --id 'qitem-req-1' only if it isn't there. Keep the source, destination, body and options unchanged. " +
        "A missing row does not rule out a pending commit; retrying without this ID creates new work.",
    });
    expect(calls.filter((call) => call.path === "/api/queue/create")).toHaveLength(1);
    expect(process.exitCode).toBe(2);
  });

  it("shows recovery instructions for an unclassified server error and preserves its JSON", async () => {
    const error = { error: "internal_error" };
    const { deps, calls } = makeDeps({ post: () => ({ status: 500, data: error }) });

    await rig(deps, ["create", "--id", "qitem-req-1", "--source", "orch@rig-a", "--destination", "dev@rig-b", "--body", "do it", "--json"]);

    expect(stdout).toEqual([JSON.stringify(error)]);
    expect(stderr.join("\n")).toContain("At the same endpoint and OPENRIG_HOME, run: rig queue show 'qitem-req-1' --full --json.");
    expect(stderr.join("\n")).toContain("repeat the same create with --id 'qitem-req-1' and unchanged source, destination, body and options");
    expect(calls.filter((call) => call.path === "/api/queue/create")).toHaveLength(1);
    expect(process.exitCode).toBe(2);
  });
});

// #3269: the sender's protocol commands act for this account's own daemon only.
describe("rig queue staged and staged-ack refuse a daemon that isn't this home's own", () => {
  it("staged lists nothing: no request reaches the daemon, pull_sender_not_local, exit 1", async () => {
    const { deps, calls } = makeDeps({ localInstance: false, get: () => ({ status: 200, data: { protocol: QUEUE_PULL_PROTOCOL, items: [] } }) });

    await rig(deps, ["staged", "--for", "laptop", "--json"]);

    expect(calls).toEqual([]);
    expect(JSON.parse(stdout.join("\n"))).toMatchObject({ error: "pull_sender_not_local" });
    expect(process.exitCode).toBe(1);
  });

  it("staged-ack clears nothing: no request reaches the daemon, pull_sender_not_local, exit 1", async () => {
    const acks = [{ qitemId: "q1", digest: "d1", localQitemId: "ql1" }];
    const { deps, calls } = makeDeps({ localInstance: false }, { readStdin: async () => JSON.stringify({ acks }) });

    await rig(deps, ["staged-ack", "--for", "laptop", "--sender", "host-a", "--json"]);

    expect(calls).toEqual([]);
    expect(JSON.parse(stdout.join("\n"))).toMatchObject({ error: "pull_sender_not_local" });
    expect(process.exitCode).toBe(1);
  });

  it("the laptop reports such a sender as failed, not unsupported, and clears nothing", async () => {
    const { runQueuePull } = await import("../src/queue-pull.js");
    const report = await runQueuePull({
      localDaemonHostId: async () => "laptop-home",
      loadRegistry: () => ({ ok: true, registry: { hosts: [{ id: "team-a", transport: "ssh", target: "a", queue_pull: true, queue_pull_as: "laptop" }], pullReceivers: [] } }),
      crossHostRun: async () => ({ ok: false, failedStep: "remote-command-failed", remoteExitCode: 1, stderr: "",
        stdout: JSON.stringify({ error: "pull_sender_not_local", message: "x" }) }),
      selfHostId: async () => "laptop-host",
      accept: async () => { throw new Error("must not accept"); },
      cursorStore: memoryCursors(),
    });
    expect("entries" in report && report.entries[0]).toMatchObject({ entry: "team-a", outcome: "failed", acked: 0, listed: 0 });
  });
});

describe("rig queue staged --push: the report's retry advice follows whether the receiver can match a repeat", () => {
  it("a proven sender's unknown outcome is safe to send again; an unproven one says to check the receiver first", async () => {
    const { deps, calls } = makeDeps({ post: (path) => (path === "/api/queue/pull/staged/push" ? { status: 207, data: { receiver: "home", results: [
      { qitemId: "q-proven", outcome: "unknown", sameIdReconciles: true, detail: "the home didn't answer in time" },
      { qitemId: "q-unproven", outcome: "unknown", sameIdReconciles: false, detail: "the home didn't answer in time" },
      { qitemId: "q-delivered", outcome: "delivered", sameIdReconciles: false, remoteQitemId: "q-home" },
    ] } } : { status: 404, data: {} }) });
    await rig(deps, ["staged", "--push", "--for", "host-home"]);
    expect(calls).toContainEqual({ method: "POST", path: "/api/queue/pull/staged/push", body: { for: "host-home" } });
    expect(process.exitCode).toBe(1);
    const line = (id: string) => stdout.find((l) => l.startsWith(`${id} `)) ?? "";
    expect(line("q-proven")).toContain("still staged; run this again to send the same id, which home resolves to the row it made");
    expect(line("q-unproven")).toContain("still staged; its sender wasn't proven here, so home can't match a repeat of it, so check whether home already has it before running this again");
    expect(line("q-unproven")).not.toContain("run this again to send the same id");
    expect(line("q-delivered")).toContain("delivered to home as q-home (its sender wasn't proven here, so home can't match a repeat of it: if a pull already took it, home now has it twice)");
  });
});
