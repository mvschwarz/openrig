import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createServer, type RequestListener, type Server } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { afterEach, expect, it, vi } from "vitest";
import {
  barePath, closeHttpServer, closeWebSocketServer, createDaemonShutdown, SHUTDOWN_PENDING_REQUESTS_LISTED, trackHttpServerResponses,
  type DaemonShutdownReceipt,
} from "../src/daemon-shutdown.js";

// A timed-out shutdown's receipt says where the budget went (phase timing) and which close operation was still
// pending (each HTTP listener and the managed WebSocket close), without changing how the shutdown stops.

const dirs: string[] = [];
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) { try { cleanup(); } catch { /* gone */ } }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture(phases: Array<[string, () => unknown]>, timeoutMs: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shutdown-diag-")); dirs.push(dir);
  const receiptPath = path.join(dir, "daemon-shutdown.json");
  const markClean = vi.fn(); const log = vi.fn();
  let exited: (code: number) => void = () => {};
  const exitCode = new Promise<number>((resolve) => { exited = resolve; });
  const shutdown = createDaemonShutdown({ phases, markClean, exit: (code) => exited(code), log, receiptPath, timeoutMs });
  return { shutdown, markClean, log, exitCode, receipt: () => JSON.parse(fs.readFileSync(receiptPath, "utf8")) as DaemonShutdownReceipt };
}

async function listening(handler: RequestListener): Promise<{ server: Server; port: number }> {
  const server = createServer(handler);
  trackHttpServerResponses(server);
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, port: (server.address() as net.AddressInfo).port };
}

/** A raw client so a test controls exactly which requests travel on which socket. */
async function rawClient(port: number): Promise<net.Socket> {
  const socket = net.connect(port, "127.0.0.1");
  socket.on("error", () => {});
  cleanups.push(() => socket.destroy());
  await once(socket, "connect");
  return socket;
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const legacyFields = (r: DaemonShutdownReceipt) => ({ schema: r.schema, outcome: r.outcome, phase: r.phase, failures: r.failures });

it("records each phase's start and elapsed time on a clean shutdown, with no pending closes", async () => {
  const f = fixture([["first", () => sleep(40)], ["second", () => undefined], ["third", () => sleep(20)]], 2_000);
  f.shutdown("SIGTERM");
  expect(await f.exitCode).toBe(0);
  const receipt = f.receipt();
  expect(receipt.outcome).toBe("clean");
  expect(receipt.phase).toBe("complete");
  expect(f.markClean).toHaveBeenCalledOnce();
  expect(receipt.pendingCloses).toBeUndefined();
  expect(receipt.phases!.map((p) => [p.name, p.result])).toEqual([["first", "ok"], ["second", "ok"], ["third", "ok"]]);
  const [first, second, third] = receipt.phases!;
  expect(first!.elapsedMs).toBeGreaterThanOrEqual(35);
  expect(second!.startMs).toBeGreaterThanOrEqual(first!.startMs + first!.elapsedMs! - 1);
  expect(third!.elapsedMs).toBeGreaterThanOrEqual(15);
});

it("marks a failed phase and keeps the failed outcome unchanged", async () => {
  const f = fixture([["broken", () => { throw new Error("no"); }], ["after", () => undefined]], 2_000);
  f.shutdown("SIGTERM");
  expect(await f.exitCode).toBe(1);
  const receipt = f.receipt();
  expect(legacyFields(receipt)).toEqual({ schema: "openrig.daemon-shutdown/v1", outcome: "failed", phase: "broken", failures: [{ phase: "broken", error: "Error: no" }] });
  expect(receipt.phases!.map((p) => p.result)).toEqual(["failed", "ok"]);
  expect(f.markClean).not.toHaveBeenCalled();
});

it("control: the old receipt fields can't tell an earlier phase that spent the budget from a held connection close", async () => {
  // Case A: an earlier phase spends most of the budget; connections then has only the remainder.
  const a = fixture([["slow-earlier", () => sleep(250)], ["connections", () => new Promise(() => {})]], 300);
  a.shutdown("SIGTERM");
  expect(await a.exitCode).toBe(1);
  // Case B: connections is entered at once and holds the whole budget on an ordinary request.
  const { server, port } = await listening(() => { /* never answers */ });
  const client = await rawClient(port);
  client.write("GET /api/rigs/r1/nodes HTTP/1.1\r\nHost: x\r\n\r\n");
  await sleep(30);
  const b = fixture([["fast-earlier", () => undefined], ["connections", () => closeHttpServer(server)]], 300);
  b.shutdown("SIGTERM");
  expect(await b.exitCode).toBe(1);

  const [ra, rb] = [a.receipt(), b.receipt()];
  // What the receipt said before: identical.
  expect(legacyFields(ra)).toEqual(legacyFields(rb));
  expect(ra.phase).toBe("connections");
  // What it says now: where the budget went, and what was pending.
  expect(ra.phases![0]!.elapsedMs).toBeGreaterThanOrEqual(240);
  expect(ra.phases![1]).toMatchObject({ name: "connections", elapsedMs: null, result: "pending" });
  expect(ra.pendingCloses).toEqual([]);
  expect(rb.phases![0]!.elapsedMs).toBeLessThan(50);
  expect(rb.phases![1]!.startMs).toBeLessThan(50);
  expect(rb.pendingCloses).toEqual([expect.objectContaining({
    kind: "http", activeRequests: 1, admittedAfterCloseBegan: 0,
    requests: [expect.objectContaining({ method: "GET", path: "/api/rigs/r1/nodes", afterCloseBegan: false, eventStream: false })],
  })]);
});

it("names each pending close separately: two HTTP listeners (one settled) and the managed WebSocket close", async () => {
  const one = await listening(() => { /* holds */ });
  const two = await listening((_request, response) => { response.end("ok"); });
  const holder = await rawClient(one.port);
  holder.write("POST /api/transport/send HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n");
  // A WebSocket client that never completes the closing handshake: the managed close stays pending until terminate.
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  cleanups.push(() => wss.close());
  await once(wss, "listening");
  const wsPort = (wss.address() as net.AddressInfo).port;
  const client = new WebSocket(`ws://127.0.0.1:${wsPort}/terminal`);
  cleanups.push(() => client.terminate());
  await once(client, "open");
  let settleClose: () => void = () => {};
  // Settles only at teardown, so this close stays pending for the whole budget.
  const fakeServerClose = { clients: wss.clients, close: (callback: (error?: Error) => void) => { settleClose = () => callback(); } };
  cleanups.push(() => settleClose());
  await sleep(30);

  const f = fixture([["connections", () => Promise.all([closeHttpServer(one.server), closeHttpServer(two.server), closeWebSocketServer(fakeServerClose)])]], 400);
  f.shutdown("SIGTERM");
  expect(await f.exitCode).toBe(1);
  const receipt = f.receipt();
  expect(receipt.phase).toBe("connections");
  const pending = receipt.pendingCloses!;
  expect(pending).toHaveLength(2);
  const http = pending.find((p) => p.kind === "http") as Extract<NonNullable<DaemonShutdownReceipt["pendingCloses"]>[number], { kind: "http" }>;
  expect(http.listener).toBe(`127.0.0.1:${one.port}`);
  expect(http.activeRequests).toBe(1);
  expect(http.openSockets).toBe(1);
  expect(http.requests[0]).toMatchObject({ method: "POST", path: "/api/transport/send" });
  expect(http.requests[0]!.ageMs).toBeGreaterThanOrEqual(400);
  expect(http.closeAgeMs).toBeGreaterThanOrEqual(350);
  // The second listener settled; it is not listed.
  expect(pending.some((p) => p.kind === "http" && p.listener === `127.0.0.1:${two.port}`)).toBe(false);
  expect(pending.find((p) => p.kind === "websocket")).toMatchObject({ kind: "websocket", serverClosed: false, terminateSent: true });
});

it("counts requests admitted on an open socket after the close began, and lists them", async () => {
  const { server, port } = await listening(() => { /* holds */ });
  const socket = await rawClient(port);
  socket.write("GET /first HTTP/1.1\r\nHost: x\r\n\r\n");
  await sleep(30);
  const f = fixture([["connections", () => closeHttpServer(server)]], 300);
  f.shutdown("SIGTERM");
  await sleep(20);
  // Pipelined on the same, already-open socket after server.close(): Node still parses it.
  socket.write("GET /second?token=SECRET HTTP/1.1\r\nHost: x\r\n\r\n");
  expect(await f.exitCode).toBe(1);
  const [pending] = f.receipt().pendingCloses!;
  expect(pending).toMatchObject({ kind: "http" });
  const http = pending as Extract<typeof pending, { kind: "http" }>;
  // Node parses and admits the pipelined request though the server is closing; it is listed with its query stripped.
  expect(http.admittedAfterCloseBegan).toBe(1);
  expect(http.requests.find((r) => r.path === "/second")).toMatchObject({ method: "GET", afterCloseBegan: true });
  expect(http.requests.find((r) => r.path === "/first")!.afterCloseBegan).toBe(false);
});

it("counts a request admitted on a keep-alive socket after the close began", async () => {
  let answerFirst: () => void = () => {};
  const { server, port } = await listening((request, response) => {
    if (request.url === "/first") answerFirst = () => response.end("ok");
    // Any later request holds.
  });
  const socket = await rawClient(port);
  const firstReceived = once(server, "request");
  socket.write("GET /first HTTP/1.1\r\nHost: x\r\n\r\n");
  await firstReceived;
  // This fixture enters its first close phase synchronously. Keep the first response open until the server admits
  // the later request: a client write alone doesn't prevent an idle gap before those bytes arrive.
  const f = fixture([["connections", () => closeHttpServer(server, 10_000)]], 300);
  f.shutdown("SIGTERM");
  const laterReceived = once(server, "request");
  socket.write("GET /later HTTP/1.1\r\nHost: x\r\n\r\n");
  await laterReceived;
  answerFirst();
  expect(await f.exitCode).toBe(1);
  const http = f.receipt().pendingCloses![0] as Extract<NonNullable<DaemonShutdownReceipt["pendingCloses"]>[number], { kind: "http" }>;
  expect(http.admittedAfterCloseBegan).toBe(1);
  expect(http.requests).toEqual([expect.objectContaining({ path: "/later", afterCloseBegan: true })]);
});

it("keeps only method and bare path, and bounds the list", async () => {
  const { server, port } = await listening(() => { /* holds */ });
  const total = SHUTDOWN_PENDING_REQUESTS_LISTED + 5;
  for (let i = 0; i < total; i++) {
    const socket = await rawClient(port);
    socket.write(`GET /api/x/${i}${"y".repeat(300)}?token=SECRET-${i}#frag HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer SECRET-HEADER\r\nContent-Length: 11\r\n\r\nSECRET-BODY`);
  }
  await sleep(50);
  const f = fixture([["connections", () => closeHttpServer(server)]], 300);
  f.shutdown("SIGTERM");
  expect(await f.exitCode).toBe(1);
  const raw = fs.readFileSync(path.join(dirs.at(-1)!, "daemon-shutdown.json"), "utf8");
  expect(raw).not.toMatch(/SECRET|token=|frag|Bearer/);
  const http = JSON.parse(raw).pendingCloses[0];
  expect(http.activeRequests).toBe(total);
  expect(http.openSockets).toBe(total);
  expect(http.requests).toHaveLength(SHUTDOWN_PENDING_REQUESTS_LISTED);
  for (const r of http.requests) expect(r.path.length).toBeLessThanOrEqual(200);
});

it("leaves the timeout, its failure text and the exit code as they were", async () => {
  const f = fixture([["held", () => new Promise(() => {})]], 120);
  const started = Date.now();
  f.shutdown("SIGTERM");
  expect(await f.exitCode).toBe(1);
  expect(Date.now() - started).toBeGreaterThanOrEqual(110);
  const receipt = f.receipt();
  expect(legacyFields(receipt)).toEqual({ schema: "openrig.daemon-shutdown/v1", outcome: "timed-out", phase: "held",
    failures: [{ phase: "held", error: "whole-shutdown budget exhausted (120ms); pending effects are unverified" }] });
  expect(receipt.phases).toEqual([{ name: "held", startMs: expect.any(Number), elapsedMs: null, result: "pending" }]);
  expect(f.markClean).not.toHaveBeenCalled();
});

it("keeps only the path of an absolute-form target: no scheme, user info, host, query or fragment", async () => {
  const { server, port } = await listening(() => { /* holds */ });
  const targets = [
    "http://admin:SECRET-PASS@internal.example:8080/api/queue/q1?token=SECRET#f",
    "HTTPS://SECRET-USER@example/",
    "http://SECRET-HOST.example",
    "*",
  ];
  for (const target of targets) {
    const socket = await rawClient(port);
    socket.write(`${target === "*" ? "OPTIONS" : "GET"} ${target} HTTP/1.1\r\nHost: x\r\n\r\n`);
  }
  await sleep(50);
  const f = fixture([["connections", () => closeHttpServer(server)]], 300);
  f.shutdown("SIGTERM");
  expect(await f.exitCode).toBe(1);
  const raw = fs.readFileSync(path.join(dirs.at(-1)!, "daemon-shutdown.json"), "utf8");
  expect(raw).not.toMatch(/SECRET|admin|example|token|https?:/i);
  const http = JSON.parse(raw).pendingCloses[0];
  expect(http.requests.map((r: { path: string }) => r.path).sort()).toEqual(["*", "/", "/", "/api/queue/q1"]);
});

it.each([
  ["/a/b?x=1#y", "/a/b"], ["http://u:p@h:1/a?x", "/a"], ["ws://h", "/"], ["host.example:443", "(non-path target)"],
  ["*", "*"], ["", "(non-path target)"], ["/" + "p".repeat(400), "/" + "p".repeat(199)],
])("reduces the target %s to %s", (target, expected) => {
  expect(barePath(target)).toBe(expected);
});

it("reads the WebSocket client count without visiting the clients at timeout", async () => {
  const total = 20_000;
  let visits = 0;
  const members = Array.from({ length: total }, () => ({ close: () => {}, terminate: () => {} }));
  const clients = {
    size: total,
    *[Symbol.iterator]() { for (const member of members) { visits++; yield member; } },
  };
  const f = fixture([["connections", () => closeWebSocketServer({ clients, close: () => { /* never settles */ } }, 20)]], 200);
  f.shutdown("SIGTERM");
  expect(await f.exitCode).toBe(1);
  // The close itself visits every client twice, as before (going-away close, then terminate after the grace).
  expect(visits).toBe(2 * total);
  expect(f.receipt().pendingCloses).toEqual([expect.objectContaining({ kind: "websocket", openClients: total, terminateSent: true })]);
});
