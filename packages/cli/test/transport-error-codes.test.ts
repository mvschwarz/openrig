// #4101 part 2: a script reading `rig ps --json` got the same exit 1 and only prose (fact, consequence, action) whether
// the daemon was slow, unreachable or answered badly, so a monitor counted "no rigs" when the daemon simply didn't answer
// in time. The JSON error now carries a stable code and what is known about the outcome. The prose, the exit status and
// the human output describe the same outcome, and a timeout is never called a stopped daemon.
import { describe, expect, it, vi } from "vitest";
import { createProgram } from "../src/index.js";
import { runProgram, renderDaemonTransportError } from "../src/cli-error.js";
import { createServer } from "node:http";
import { DaemonClient, DaemonConnectionError, DaemonResponseError, DaemonTimeoutError } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";

function lifecycleDeps(): LifecycleDeps {
  return {
    spawn: vi.fn(() => ({ pid: 1, unref: vi.fn() }) as never),
    fetch: vi.fn(async () => ({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn((p: string) => p === STATE_FILE ? JSON.stringify({ pid: 123, port: 7433, db: "t.sqlite", startedAt: "2026-11-28T00:00:00Z" }) : null),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn((p: string) => p === STATE_FILE),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
  };
}

/** `rig ps` against a daemon whose every read fails with `err`. */
async function ps(err: Error, json = true) {
  const fail = vi.fn(async () => { throw err; });
  const program = createProgram({ psDeps: { lifecycleDeps: lifecycleDeps(),
    clientFactory: () => ({ get: fail, post: fail, getText: fail, postText: fail, delete: fail, postExpectText: fail }) as never } });
  const out: string[] = [];
  const errs: string[] = [];
  const exitCode = await runProgram(program, ["node", "rig", "ps", ...(json ? ["--json"] : [])], {
    out: (l) => out.push(l), err: (l) => errs.push(l), exit: () => undefined,
  });
  return { out: out.join("\n"), err: errs.join("\n"), exitCode };
}

describe("#4101: a --json daemon transport failure says which kind it is", () => {
  it.each([
    ["a timeout", new DaemonTimeoutError("Request to http://127.0.0.1:7433/api/ps timed out"), "daemon_timeout", "unknown"],
    ["a refused connection", new DaemonConnectionError("connect ECONNREFUSED 127.0.0.1:7433", "ECONNREFUSED"), "daemon_unreachable", "not_delivered"],
    ["an unreadable answer", new DaemonResponseError(502, "<html>bad gateway"), "daemon_bad_response", "unknown"],
  ])("%s: rig ps --json exits 1 with ok false, a stable code and the outcome, never an empty fleet", async (_name, err, code, outcome) => {
    const { out, exitCode } = await ps(err);
    expect(exitCode).toBe(1);
    const parsed = JSON.parse(out);
    expect(parsed).toMatchObject({ ok: false, error: { code, outcome, fact: expect.any(String), consequence: expect.any(String), action: expect.any(String) } });
    expect(Array.isArray(parsed)).toBe(false);
    expect(parsed).not.toHaveProperty("rigs");
  });

  it("a timeout's JSON never says the daemon is stopped or unreachable, and the human output is unchanged", async () => {
    const timeout = new DaemonTimeoutError("Request to http://127.0.0.1:7433/api/ps timed out");
    const { out } = await ps(timeout);
    expect(out).not.toMatch(/unreachable|not running/i);
    const human = await ps(timeout, false);
    expect(human.exitCode).toBe(1);
    expect(human.out).toBe("");
    expect(human.err).toMatch(/the daemon did not answer in time/);
    expect(human.err).toMatch(/This is a slow response, not a stopped daemon\./);
    expect(human.err).not.toMatch(/daemon_timeout/);
  });
});

describe("transport outcomes when no response confirmed delivery", () => {
  it.each([
    ["ECONNRESET", "daemon_connection_lost"],
    ["UND_ERR_SOCKET", "daemon_connection_lost"],
    ["EHOSTUNREACH", "daemon_connection_lost"],
    [undefined, "daemon_connection_lost"],
    ["EPERM", "daemon_connection_blocked"],
  ])("%s preserves unknown without a write-specific annotation", async (causeCode, code) => {
    const result = await ps(new DaemonConnectionError("connection lost", causeCode));
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.out)).toMatchObject({ ok: false, error: { code, outcome: "unknown" } });
    expect(result.out).not.toContain("not delivered");
    const human = await ps(new DaemonConnectionError("connection lost", causeCode), false);
    expect(human.exitCode).toBe(1);
    expect(human.out).toBe("");
    expect(human.err).toContain("outcome is UNKNOWN");
    expect(human.err).not.toContain("not delivered");
  });

  it("does not call a POST not_delivered when the server consumed it then closed before headers", async () => {
    let applied = 0;
    const server = createServer((request) => {
      request.resume();
      request.on("end", () => { applied++; request.socket.destroy(); });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address() as { port: number };
      let failure: unknown;
      try { await new DaemonClient(`http://127.0.0.1:${address.port}`).post("/applied", { value: 1 }); }
      catch (error) { failure = error; }
      expect(applied).toBe(1);
      expect(failure).toBeInstanceOf(DaemonConnectionError);
      const lines: string[] = [];
      expect(renderDaemonTransportError(failure, { out: line => lines.push(line), err: () => undefined, json: true })).toBe(true);
      expect(JSON.parse(lines.join(""))).toMatchObject({ ok: false, error: { code: "daemon_connection_lost", outcome: "unknown" } });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
});
