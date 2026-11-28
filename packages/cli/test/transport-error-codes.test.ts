// #4101 part 2: a script reading `rig ps --json` got the same exit 1 and only prose (fact, consequence, action) whether
// the daemon was slow, unreachable or answered badly, so a monitor counted "no rigs" when the daemon simply didn't answer
// in time. The JSON error now carries a stable code and what is known about the outcome. The prose, the exit status and
// the human output describe the same outcome, and a timeout is never called a stopped daemon.
import { describe, expect, it, vi } from "vitest";
import { createProgram } from "../src/index.js";
import { runProgram, renderDaemonTransportError } from "../src/cli-error.js";
import { createServer } from "node:http";
import { DaemonClient, DaemonConnectionError, DaemonResponseError, DaemonTimeoutError } from "../src/client.js";
import { STATE_FILE, printStatusGuard, statusGuardCode, type DaemonStatus, type LifecycleDeps } from "../src/daemon-lifecycle.js";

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
async function ps(err: Error, json = true, deps: LifecycleDeps = lifecycleDeps()) {
  const fail = vi.fn(async () => { throw err; });
  const program = createProgram({ psDeps: { lifecycleDeps: deps,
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

  it("the JSON carries message, equal to its fact, as every other CLI error does", async () => {
    const { out } = await ps(new DaemonConnectionError("connect ECONNREFUSED 127.0.0.1:7433", "ECONNREFUSED"));
    const { error } = JSON.parse(out);
    expect(error.message).toBe("connect ECONNREFUSED 127.0.0.1:7433");
    expect(error.message).toBe(error.fact);
  });
});

describe("#4101: a daemon already known not to answer gives a --json caller the same coded shape", () => {
  const captured = () => {
    const logs: string[] = [];
    const errs: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { logs.push(args.join(" ")); });
    const error = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { errs.push(args.join(" ")); });
    const exitCode = process.exitCode;
    return { logs, errs, restore: () => { log.mockRestore(); error.mockRestore(); process.exitCode = exitCode; } };
  };

  it("rig ps --json against a stopped daemon prints the coded JSON on stdout, never an empty fleet", async () => {
    const stopped: LifecycleDeps = {
      ...lifecycleDeps(),
      readFile: vi.fn(() => null),
      exists: vi.fn(() => false),
      isProcessAlive: vi.fn(() => false),
      fetch: vi.fn(async () => { throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:7433"), { code: "ECONNREFUSED" }); }),
    };
    const io = captured();
    try {
      const { exitCode } = await ps(new Error("no request is made"), true, stopped);
      expect(exitCode).toBe(1);
      expect(io.logs).toHaveLength(1);
      const parsed = JSON.parse(io.logs[0]!);
      expect(parsed).toMatchObject({ ok: false, error: { code: "daemon_not_running", outcome: "not_delivered", message: "Daemon not running.", fact: "Daemon not running." } });
      expect(parsed).not.toHaveProperty("rigs");
    } finally { io.restore(); }
  });

  it.each([
    ["stopped", { state: "stopped" }, "daemon_not_running"],
    ["a stale record", { state: "stale" }, "daemon_not_running"],
    ["a blocked probe", { state: "unverified", probeErrorCode: "EPERM" }, "daemon_connection_blocked"],
    ["a pending start", { state: "unverified", probeErrorCode: "ECONNREFUSED", startPending: { pid: 9 } }, "daemon_starting"],
    ["an unseen pid", { state: "unverified", probeErrorCode: "ECONNREFUSED", pidUnseen: true }, "daemon_unreachable"],
    ["a live sibling home", { state: "unverified", siblingHint: { resolvedHome: "/a", siblingHome: "/b" } }, "daemon_unreachable"],
  ] as Array<[string, Partial<DaemonStatus>, string]>)("%s: the precheck's JSON says %s, not_delivered, with message", (_name, status, code) => {
    expect(statusGuardCode(status as DaemonStatus)).toBe(code);
    const io = captured();
    try {
      printStatusGuard(status as DaemonStatus, { json: true });
      const { ok, error } = JSON.parse(io.logs[0]!);
      expect(ok).toBe(false);
      expect(error).toMatchObject({ code, outcome: "not_delivered" });
      expect(error.message).toBe(error.fact);
    } finally { io.restore(); }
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

  it("a read that loses its connection keeps outcome unknown, but isn't told to reconcile a write it never made", async () => {
    const lost = new DaemonConnectionError("Request to http://127.0.0.1:7433/api/ps failed: socket hang up", "ECONNRESET");
    const { out } = await ps(lost);
    const { error } = JSON.parse(out);
    expect(error).toMatchObject({ code: "daemon_connection_lost", outcome: "unknown" });
    expect(error.action).not.toMatch(/recovery ID|write/i);
    expect(error.action).toContain("check the command's effect before repeating it");
    expect(error.consequence).toMatch(/outcome is UNKNOWN/);
    expect(error.consequence).not.toMatch(/write/i);
    // A write that annotated its outcome keeps the recovery-ID instruction.
    const write = new DaemonConnectionError("Request to http://127.0.0.1:7433/api/send failed: socket hang up", "ECONNRESET");
    write.writeOutcome = "unknown";
    const lines: string[] = [];
    renderDaemonTransportError(write, { out: (l) => lines.push(l), err: () => undefined, json: true });
    const annotated = JSON.parse(lines.join("")).error;
    expect(annotated).toMatchObject({ code: "daemon_connection_lost", outcome: "unknown" });
    expect(annotated.action).toContain("Reconcile using the recovery ID before any retry.");
    expect(annotated.consequence).toContain("whether the write was applied");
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
