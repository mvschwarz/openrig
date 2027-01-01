import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DaemonClient, DaemonConnectionError, DaemonTimeoutError } from "../src/client.js";
import { runProgram } from "../src/cli-error.js";

const url = "http://127.0.0.1:9999";
const refused = () => Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
const reply = () => Response.json({ ok: true });
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "openrig-client-retry-"));
  vi.stubEnv("OPENRIG_HOME", home);
  vi.stubEnv("OPENRIG_URL", "");
  vi.stubEnv("RIGGED_URL", "");
  vi.stubEnv("OPENRIG_TRANSPORT_LOCAL_USER_GUARD", "false");
  vi.spyOn(Math, "random").mockReturnValue(0.5);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function configure(transport: Record<string, unknown>) {
  writeFileSync(join(home, "config.json"), JSON.stringify({ transport }));
}

it("retries a refused read and reports waits only on stderr while CLI JSON parses", async () => {
  configure({ retryBaseMs: 2 });
  const fetchImpl = vi.fn<typeof fetch>().mockRejectedValueOnce(refused()).mockImplementation(async () => reply());
  const client = new DaemonClient(url, { fetchImpl });
  const program = new Command().option("--json");
  program.command("read").action(async () => { console.log(JSON.stringify((await client.get("/read")).data)); });
  const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

  const exit = await runProgram(program, ["node", "rig", "read", "--json"], { exit: () => {} });

  expect(exit).toBe(0);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  expect(stdout).toHaveBeenCalledExactlyOnceWith('{"ok":true}');
  expect(stderr).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/attempt 2\/6, waiting 1ms/));
});

it("retries a refused write with the same destination, body and identity", async () => {
  configure({ retryBaseMs: 2 });
  const fetchImpl = vi.fn<typeof fetch>().mockRejectedValueOnce(refused()).mockImplementation(async () => reply());
  const client = new DaemonClient(url, { fetchImpl, sessionName: "writer@sample" });

  await expect(client.post("/write", { id: "one" })).resolves.toMatchObject({ status: 200 });

  expect(fetchImpl.mock.calls.map(([input, init]) => [input, init?.method, init?.body, new Headers(init?.headers).get("X-OpenRig-Session")]))
    .toEqual(Array.from({ length: 2 }, () => [`${url}/write`, "POST", '{"id":"one"}', "writer@sample"]));
});

it("ends the retry wait when the caller aborts, preserving the connection error type", async () => {
  const caller = new AbortController();
  const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(refused());
  const client = new DaemonClient(url, { fetchImpl });
  const waiting = Promise.withResolvers<void>();
  vi.spyOn(process.stderr, "write").mockImplementation(() => { waiting.resolve(); return true; });

  const result = client.get("/read", { signal: caller.signal }).catch((err: unknown) => err);
  await Promise.race([waiting.promise, result]);
  caller.abort();

  expect(await result).toBeInstanceOf(DaemonConnectionError);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(process.stderr.write).toHaveBeenCalledOnce();
});

it.each([404, 503])("returns HTTP %s without retrying", async (status) => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ message: "original" }, { status }));
  await expect(new DaemonClient(url, { fetchImpl }).get("/read")).resolves.toMatchObject({ status, data: { message: "original" } });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it("does not retry a read whose connection is reset after dispatch", async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(Object.assign(new Error("reset"), { code: "ECONNRESET" }));
  await expect(new DaemonClient(url, { fetchImpl }).get("/read")).rejects.toMatchObject({ causeCode: "ECONNRESET" });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it.each(["EHOSTUNREACH", "ENETUNREACH"])("does not replay a write on %s and keeps UNKNOWN guidance", async (code) => {
  const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(Object.assign(new Error("route lost"), { code }));
  const client = new DaemonClient(url, { fetchImpl });
  const program = new Command();
  program.command("write").action(async () => { await client.post("/write", {}); });
  const err = vi.fn();

  expect(await runProgram(program, ["node", "rig", "write"], { err, exit: () => {} })).toBe(1);

  expect(err.mock.calls.flat().join("\n")).toContain("outcome is UNKNOWN");
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it("does not replay a lost reply even if the original write commits late", async () => {
  let requests = 0;
  let effects = 0;
  const commit = Promise.withResolvers<void>();
  const server = createServer(async (req, res) => {
    req.resume();
    await finished(req);
    requests++;
    res.destroy();
    await commit.promise;
    effects++;
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("expected TCP address");
    const client = new DaemonClient(`http://127.0.0.1:${address.port}`);

    await expect(client.post("/write", { id: "one" })).rejects.toBeInstanceOf(DaemonConnectionError);
    expect(effects).toBe(0);
    commit.resolve();
    await commit.promise;

    expect(requests).toBe(1);
    expect(effects).toBe(1);
  } finally {
    commit.resolve();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("counts waits, repeated owner probes, and attempts inside the caller's deadline", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  vi.stubEnv("OPENRIG_TRANSPORT_LOCAL_USER_GUARD", "true");
  configure({ retryBaseMs: 20 });
  const ownerProbe = vi.fn(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    return { state: "unknown", reason: "test" } as const;
  });
  const fetchImpl = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    throw refused();
  }).mockImplementation(async (_input, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
  }));
  const client = new DaemonClient(url, { fetchImpl, ownerProbe });
  const result = client.get("/read", { timeoutMs: 50 }).catch((err: unknown) => err);

  await vi.advanceTimersByTimeAsync(50);

  expect(fetchImpl).toHaveBeenCalledTimes(2);
  expect(ownerProbe).toHaveBeenCalledTimes(2);
  expect(await result).toBeInstanceOf(DaemonTimeoutError);
});

it("turns retries off in the transport config", async () => {
  configure({ retryEnabled: false });
  const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(refused());
  await expect(new DaemonClient(url, { fetchImpl }).get("/read")).rejects.toBeInstanceOf(DaemonConnectionError);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it("caps the jitter window and total number of attempts", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  configure({ retryBaseMs: 20, retryCapMs: 25, retryAttempts: 3 });
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(refused());
  const result = new DaemonClient(url, { fetchImpl }).get("/read").catch((err: unknown) => err);

  await vi.advanceTimersByTimeAsync(22);

  expect(await result).toBeInstanceOf(DaemonConnectionError);
  expect(fetchImpl).toHaveBeenCalledTimes(3);
  expect(stderr.mock.calls.map(([line]) => line)).toEqual([
    expect.stringContaining("attempt 2/3, waiting 10ms"),
    expect.stringContaining("attempt 3/3, waiting 12ms"),
    expect.stringMatching(/\[openrig\] Gave up after 3 attempts over \d+(\.\d+)?s; the last error follows\./),
  ]);
});

it("retries a refused read inside the default deadline of a client built with no timeout", async () => {
  configure({ retryBaseMs: 2 });
  const fetchImpl = vi.fn<typeof fetch>().mockRejectedValueOnce(refused()).mockImplementation(async () => reply());

  await expect(new DaemonClient(url, { fetchImpl }).get("/read")).resolves.toMatchObject({ status: 200 });

  expect(fetchImpl).toHaveBeenCalledTimes(2);
});

it("retries a call that names a longer timeout inside that timeout", async () => {
  configure({ retryBaseMs: 2 });
  const fetchImpl = vi.fn<typeof fetch>().mockRejectedValueOnce(refused()).mockImplementation(async () => reply());

  await expect(new DaemonClient(url, { fetchImpl }).get("/read", { timeoutMs: 405_000 })).resolves.toMatchObject({ status: 200 });

  expect(fetchImpl).toHaveBeenCalledTimes(2);
});

it("ends a call that names no timeout at the client's default, with one closing line", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_input, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
  }));
  const result = new DaemonClient(url, { fetchImpl }).get("/read").catch((err: unknown) => err);

  await vi.advanceTimersByTimeAsync(4_999);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(2);

  expect(await result).toBeInstanceOf(DaemonTimeoutError);
  expect(stderr.mock.calls.map(([line]) => line)).toEqual(["[openrig] Gave up after 1 attempt over 5s; the last error follows.\n"]);
});

it("says so when the deadline ends during the wait before an announced attempt", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  configure({ retryBaseMs: 1000, retryCapMs: 1000, retryAttempts: 6 });
  vi.spyOn(Math, "random").mockReturnValue(0.99);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(refused());
  const result = new DaemonClient(url, { fetchImpl }).get("/read", { timeoutMs: 100 }).catch((err: unknown) => err);

  await vi.advanceTimersByTimeAsync(150);

  expect(await result).toBeInstanceOf(DaemonConnectionError);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(stderr.mock.calls.map(([line]) => line)).toEqual([
    expect.stringContaining("attempt 2/6, waiting"),
    expect.stringMatching(/^\[openrig\] Gave up after 1 attempt over \d+(\.\d+)?s: the deadline ended before attempt 2; the last error follows\.\n$/),
  ]);
});
