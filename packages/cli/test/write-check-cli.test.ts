// The CLI half of the daemon's optional write check (queue.write_check): the run marker goes from a checker's env into
// the X-OpenRig-Write-Check-Run header only on covered write routes, whole to the daemon that issued it and with the token
// dropped for any other daemon (a --host client); and a refusal or a failed-open advisory is printed, not left inside JSON.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { DaemonClient, isWriteCheckCoveredRequest, remoteDaemonClient, WRITE_CHECK_RUN_ENV, WRITE_CHECK_RUN_HEADER, writeCheckRunHeader } from "../src/client.js";
import { writeCheckAdvisoryLines, writeCheckRefusalLine } from "../src/write-check-output.js";
import { sendCommand, type SendDeps } from "../src/commands/send.js";
import { broadcastCommand, type BroadcastDeps } from "../src/commands/broadcast.js";
import { STATE_FILE, type DaemonState, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import type { QueueDeps } from "../src/commands/queue.js";
import { createProgram } from "../src/index.js";

vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return { ...actual, getDaemonStatus: vi.fn(async () => ({ state: "running", healthy: true, pid: 1234, port: 7433 })),
    getDaemonUrl: vi.fn(() => "http://localhost:7433") };
});

const TOKEN = "0123456789abcdef0123456789abcdef";
const LIVE = `host-a:${TOKEN}:0`;

function captured(): { headers: Array<Record<string, string>>; fetchImpl: typeof fetch } {
  const headers: Array<Record<string, string>> = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    headers.push(Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>)));
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
  return { headers, fetchImpl };
}

beforeEach(() => {
  vi.stubEnv("OPENRIG_URL", "");
  vi.stubEnv("OPENRIG_SESSION_NAME", "");
  vi.stubEnv("TMUX_PANE", "");
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("which requests carry the marker", () => {
  it("covered POST write routes only", () => {
    for (const path of ["/api/queue/create", "/api/queue/pull/accept", "/api/queue/qitem-1/claim", "/api/queue/qitem-1/unclaim",
      "/api/queue/qitem-1/update?sender=host-b", "/api/queue/qitem-1/handoff", "/api/queue/qitem-1/handoff-and-complete",
      "/api/transport/send", "/api/transport/send-expected", "/api/transport/broadcast"]) {
      expect(isWriteCheckCoveredRequest("POST", path), path).toBe(true);
    }
    for (const [method, path] of [["GET", "/api/queue/qitem-1"], ["GET", "/api/queue/list"], ["POST", "/api/queue/erase"],
      ["POST", "/api/queue/qitem-1/relayed-answer"], ["POST", "/api/queue/pull/staged/push"], ["POST", "/api/transport/capture"],
      ["POST", "/api/mission-control/action"], ["GET", "/api/transport/send"]] as const) {
      expect(isWriteCheckCoveredRequest(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("the token goes only to the daemon that issued it; any other gets <hostId>:-:<depth>", () => {
    expect(writeCheckRunHeader({ [WRITE_CHECK_RUN_ENV]: LIVE }, true)).toEqual({ [WRITE_CHECK_RUN_HEADER]: LIVE });
    expect(writeCheckRunHeader({ [WRITE_CHECK_RUN_ENV]: LIVE }, false)).toEqual({ [WRITE_CHECK_RUN_HEADER]: "host-a:-:0" });
    expect(writeCheckRunHeader({ [WRITE_CHECK_RUN_ENV]: "host-a:-:2" }, true)).toEqual({ [WRITE_CHECK_RUN_HEADER]: "host-a:-:2" });
    expect(writeCheckRunHeader({}, true)).toEqual({});
    expect(writeCheckRunHeader({ [WRITE_CHECK_RUN_ENV]: "garbage" }, true)).toEqual({});
  });
});

describe("DaemonClient sends the marker (tests 15, 21; review condition 3)", () => {
  it("a local covered write from inside a run carries the whole marker", async () => {
    vi.stubEnv(WRITE_CHECK_RUN_ENV, LIVE);
    const { headers, fetchImpl } = captured();
    await new DaemonClient("http://127.0.0.1:7433", { fetchImpl }).post("/api/queue/create", { body: "x" });
    expect(headers.at(-1)![WRITE_CHECK_RUN_HEADER]).toBe(LIVE);
  });

  it("a read (queue show) and an unrelated write made while a run is live carry no marker", async () => {
    vi.stubEnv(WRITE_CHECK_RUN_ENV, LIVE);
    const { headers, fetchImpl } = captured();
    const client = new DaemonClient("http://127.0.0.1:7433", { fetchImpl });
    await client.get("/api/queue/qitem-1");
    await client.post("/api/queue/erase", {});
    await client.post("/api/queue/qitem-1/tags", {});
    for (const sent of headers) expect(sent).not.toHaveProperty(WRITE_CHECK_RUN_HEADER);
  });

  it("a --host client never sends the token", async () => {
    vi.stubEnv(WRITE_CHECK_RUN_ENV, LIVE);
    const { headers, fetchImpl } = captured();
    const remote = remoteDaemonClient((url) => new DaemonClient(url, { fetchImpl }), "http://host-b.example:7433", "host-a");
    await remote.post("/api/transport/send", { session: "gamma@example-rig", text: "x" });
    await remote.post("/api/queue/qitem-1/update", { transitionNote: "n" });
    for (const sent of headers) {
      expect(sent[WRITE_CHECK_RUN_HEADER]).toBe("host-a:-:0");
      expect(JSON.stringify(sent)).not.toContain(TOKEN);
    }
  });

  it("outside a run nothing is added", async () => {
    vi.stubEnv(WRITE_CHECK_RUN_ENV, "");
    const { headers, fetchImpl } = captured();
    await new DaemonClient("http://127.0.0.1:7433", { fetchImpl }).post("/api/queue/create", {});
    expect(headers.at(-1)).not.toHaveProperty(WRITE_CHECK_RUN_HEADER);
  });
});

describe("what is printed (test 10)", () => {
  it("a refusal names the daemon and the reason; the limit and the size refusal print their own words", () => {
    expect(writeCheckRefusalLine({ error: "write_check_refused", refusedBy: "host-b", reason: "not today" })).toBe("refused by the write check on host-b: not today");
    expect(writeCheckRefusalLine({ error: "write_check_recursion_limit", message: "write check recursion limit (3) reached; nothing was written" }))
      .toBe("write check recursion limit (3) reached; nothing was written");
    expect(writeCheckRefusalLine({ ok: false, remote: { error: "write_check_refused", refusedBy: "host-b", reason: "no" } })).toBe("refused by the write check on host-b: no");
    expect(writeCheckRefusalLine({ error: "qitem_state_changed" })).toBeNull();
  });

  it("advisories of a failed-open check, from each host", () => {
    expect(writeCheckAdvisoryLines({ advisories: [
      { code: "write_check_failed_open", host: "host-a", message: "write check failed open on host-a: exited 3" },
      { code: "destination_status", message: "unrelated" },
      { code: "write_check_failed_open", host: "host-b", message: "write check failed open on host-b: timed out after 2000 ms" },
    ] })).toEqual(["Advisory: write check failed open on host-a: exited 3", "Advisory: write check failed open on host-b: timed out after 2000 ms"]);
  });

  function lifecycle(): LifecycleDeps {
    return {
      spawn: vi.fn(() => ({ pid: 1, unref: vi.fn() }) as never), kill: vi.fn(() => true), writeFile: vi.fn(), removeFile: vi.fn(),
      mkdirp: vi.fn(), openForAppend: vi.fn(() => 3), isProcessAlive: vi.fn(() => true), fetch: vi.fn(async () => ({ ok: true })),
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => p === STATE_FILE ? JSON.stringify({ pid: 123, port: 7433, db: "test.sqlite", startedAt: "2026-12-01T00:00:00Z" } as DaemonState) : null),
    } as unknown as LifecycleDeps;
  }
  async function run(cmd: Command, args: string[]): Promise<{ stdout: string[]; stderr: string[]; exitCode: number | string | undefined }> {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...a) => { stdout.push(a.join(" ")); });
    const err = vi.spyOn(console, "error").mockImplementation((...a) => { stderr.push(a.join(" ")); });
    process.exitCode = undefined;
    try {
      const prog = new Command();
      prog.exitOverride();
      prog.addCommand(cmd);
      await prog.parseAsync(["node", "rig", ...args]);
    } finally { log.mockRestore(); err.mockRestore(); }
    const exitCode = process.exitCode;
    process.exitCode = undefined;
    return { stdout, stderr, exitCode };
  }
  const registry = () => ({ ok: true as const, registry: { hosts: [{ id: "host-b", transport: "http" as const, url: "http://host-b.example:7433" }] } });

  it("rig send: a refusal prints its line and exits non-zero; a failed-open advisory is printed", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "alpha@example-rig");
    const refusal = { ok: false, sent: false, error: "write_check_refused", refusedBy: "host-a", reason: "quiet hours", message: "refused by the write check on host-a: quiet hours" };
    let reply: { status: number; data: unknown } = { status: 409, data: refusal };
    const deps: SendDeps = { lifecycleDeps: lifecycle(), clientFactory: () => ({ post: vi.fn(async () => reply) }) as unknown as DaemonClient, hostRegistryLoader: registry };
    const refused = await run(sendCommand(deps), ["send", "gamma@example-rig", "hello"]);
    expect(refused.stderr.join("\n")).toContain("refused by the write check on host-a: quiet hours");
    expect(refused.exitCode).toBe(1);

    reply = { status: 200, data: { ok: true, sessionName: "gamma@example-rig", sent: true, verified: false,
      advisories: [{ code: "write_check_failed_open", host: "host-a", message: "write check failed open on host-a: exited 3: down" }] } };
    const advised = await run(sendCommand(deps), ["send", "gamma@example-rig", "hello"]);
    expect(advised.stdout.join("\n")).toContain("Advisory: write check failed open on host-a: exited 3: down");

    reply = { status: 409, data: { ...refusal, refusedBy: "host-b", reason: "remote policy" } };
    const remote = await run(sendCommand(deps), ["send", "gamma@example-rig", "hello", "--host", "host-b"]);
    expect(remote.stderr.join("\n")).toContain("refused by the write check on host-b: remote policy");
  });

  it("rig queue claim: a refusal prints its line and exits non-zero", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "beta@example-rig");
    const deps = { lifecycleDeps: {} as QueueDeps["lifecycleDeps"], clientFactory: () => ({
      senderIdentity: async () => ({ session: "beta@example-rig", originUnknown: false }),
      get: vi.fn(async () => ({ status: 200, data: {} })),
      post: vi.fn(async () => ({ status: 409, data: { error: "write_check_refused", refusedBy: "host-a", reason: "not today", op: "queue.claim",
        message: "refused by the write check on host-a: not today" } })),
    }) as unknown as DaemonClient } as QueueDeps;
    const stderr: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation((...a) => { stderr.push(a.join(" ")); });
    process.exitCode = undefined;
    try {
      const program = createProgram({ queueDeps: deps });
      program.exitOverride();
      await program.parseAsync(["node", "rig", "queue", "claim", "qitem-example-1"]);
    } finally { log.mockRestore(); err.mockRestore(); }
    expect(stderr).toContain("refused by the write check on host-a: not today");
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
  });

  it("rig broadcast: a refusal prints its line; both hosts' advisories are printed", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "alpha@example-rig");
    let reply: { status: number; data: unknown } = { status: 409, data: { ok: false, sent: false, error: "write_check_refused", refusedBy: "host-a", reason: "no fan-out" } };
    const deps: BroadcastDeps = { lifecycleDeps: lifecycle(), clientFactory: () => ({ post: vi.fn(async () => reply) }) as unknown as DaemonClient, hostRegistryLoader: registry };
    const refused = await run(broadcastCommand(deps), ["broadcast", "--rig", "example-rig", "hello all"]);
    expect(refused.stderr.join("\n")).toContain("refused by the write check on host-a: no fan-out");
    expect(refused.exitCode).toBe(1);

    reply = { status: 200, data: { sent: 1, total: 1, failed: 0, results: [{ sessionName: "gamma@example-rig", ok: true }], advisories: [
      { code: "write_check_failed_open", host: "host-a", message: "write check failed open on host-a: exited 3" },
      { code: "write_check_failed_open", host: "host-b", message: "write check failed open on host-b: exited 4" }] } };
    const advised = await run(broadcastCommand(deps), ["broadcast", "--rig", "example-rig", "hello all", "--host", "host-b"]);
    expect(advised.stdout.join("\n")).toContain("Advisory: write check failed open on host-a: exited 3");
    expect(advised.stdout.join("\n")).toContain("Advisory: write check failed open on host-b: exited 4");
  });
});
