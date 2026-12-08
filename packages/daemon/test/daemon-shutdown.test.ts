import fs from "node:fs";
import { createServer, get as httpGet, type RequestListener, type Server } from "node:http";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { closeHttpServer, createDaemonShutdown, DAEMON_SHUTDOWN_TIMEOUT_MS, daemonStopping, trackHttpServerResponses } from "../src/daemon-shutdown.js";
import { KeepAliveSupervisor } from "../src/domain/keep-alive-supervisor.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { createFullTestDb } from "./helpers/test-app.js";

const dirs: string[] = [];
// Servers are registered when created: teardown drops their connections and closes them, whatever the test reached.
const servers: Server[] = [];
function serverFor(handler: RequestListener) { const server = createServer(handler); servers.push(server); return server; }
afterEach(() => {
  vi.useRealTimers();
  for (const server of servers.splice(0)) { server.closeAllConnections(); server.close(); }
  for (const p of dirs.splice(0)) fs.rmSync(p, { recursive: true, force: true });
});
function fixture(phases: Array<[string, () => unknown]>, timeoutMs?: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shutdown-unit-")); dirs.push(dir);
  const receiptPath = path.join(dir, "result.json");
  const markClean = vi.fn(); const exit = vi.fn(); const log = vi.fn();
  const shutdown = createDaemonShutdown({ phases, markClean, exit, log, receiptPath, timeoutMs });
  return { shutdown, exit, markClean, log, receipt: () => JSON.parse(fs.readFileSync(receiptPath, "utf8")) };
}
it.each(["object", "array", "reason", "cached"])("closes active event streams with %s headers after a short grace period", async (headers) => {
  const server = serverFor((_request, response) => {
    if (headers === "array") response.writeHead(200, ["Content-Type", "text/event-stream"]);
    else if (headers === "reason") response.writeHead(200, "OK", { "Content-Type": "text/event-stream" });
    else if (headers === "cached") { response.setHeader("Content-Type", "text/event-stream"); response.writeHead(200); }
    else response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write("data: connected\n\n");
  });
  trackHttpServerResponses(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected an ephemeral TCP address");

  let responseClosed: Promise<unknown> | undefined;
  const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    const request = httpGet(`http://127.0.0.1:${address.port}/events`);
    request.once("error", reject);
    request.once("response", (response) => {
      response.on("error", () => {});
      response.resume();
      responseClosed = new Promise<void>((resolve) => response.once("close", resolve));
      resolve(response);
    });
  });

  await closeHttpServer(server, 20);
  await responseClosed;
  expect(response.complete).toBe(true);
  expect(server.listening).toBe(false);
});

it("ends an SSE response whose headers arrive after the shutdown grace period", async () => {
  let releaseHeaders!: () => void;
  let accepted!: () => void;
  const acceptedRequest = new Promise<void>((resolve) => { accepted = resolve; });
  const server = serverFor((_request, response) => {
    releaseHeaders = () => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write("data: delayed\n\n");
    };
    accepted();
  });
  trackHttpServerResponses(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected an ephemeral TCP address");
  const request = httpGet(`http://127.0.0.1:${address.port}/events`);
  request.on("error", () => {});
  const responseDone = new Promise<import("node:http").IncomingMessage>((resolve) => request.once("response", (response) => {
    response.on("error", () => {}); response.resume(); response.once("end", () => resolve(response));
  }));
  await acceptedRequest;
  const f = fixture([["connections", () => closeHttpServer(server, 20)]], 500);
  try {
    f.shutdown("SIGTERM");
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    expect(f.markClean).not.toHaveBeenCalled();
    releaseHeaders();
    await vi.waitFor(() => expect(f.exit).toHaveBeenCalledWith(0));
    expect((await responseDone).complete).toBe(true);
    expect(f.receipt().outcome).toBe("clean");
  } finally { request.destroy(); server.closeAllConnections(); server.close(); }
});

it.each([false, true])("does not report clean shutdown before an ordinary request completes (budget expires: %s)", async (budgetExpires) => {
  let ordinaryResponse: import("node:http").ServerResponse | undefined;
  const server = serverFor((request, response) => {
    response.writeHead(200, { "Content-Type": request.url === "/events" ? "text/event-stream; charset=utf-8" : "text/plain" });
    response.write(request.url === "/events" ? "data: connected\n\n" : "pending");
    if (request.url !== "/events") ordinaryResponse = response;
  });
  trackHttpServerResponses(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected an ephemeral TCP address");
  const openResponse = (route: string) => new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    const request = httpGet(`http://127.0.0.1:${address.port}${route}`);
    request.once("error", reject);
    request.once("response", response => { response.on("error", () => {}); response.resume(); resolve(response); });
  });
  const eventStream = await openResponse("/events");
  const ordinary = await openResponse("/write");
  const eventsClosed = new Promise<void>(resolve => eventStream.once("close", resolve));
  const ordinaryClosed = new Promise<void>(resolve => ordinary.once("close", resolve));
  const f = fixture([["connections", () => closeHttpServer(server, 20)]], budgetExpires ? 100 : undefined);
  try {
    f.shutdown("SIGTERM");
    await eventsClosed;
    expect(f.markClean).not.toHaveBeenCalled();
    expect(f.exit).not.toHaveBeenCalled();
    expect(ordinary.destroyed).toBe(false);
    if (budgetExpires) {
      await vi.waitFor(() => expect(f.exit).toHaveBeenCalledWith(1));
      expect(f.markClean).not.toHaveBeenCalled();
      expect(f.receipt()).toMatchObject({ outcome: "timed-out", phase: "connections" });
      return;
    }
    ordinaryResponse!.end(" saved");
    await ordinaryClosed;
    await vi.waitFor(() => expect(f.exit).toHaveBeenCalledWith(0));
    expect(ordinary.complete).toBe(true);
    expect(f.markClean).toHaveBeenCalledOnce();
    expect(f.receipt().outcome).toBe("clean");
  } finally {
    ordinaryResponse?.end();
    server.closeAllConnections();
    server.close();
  }
});

it("writes clean lifecycle evidence only after every phase has drained", async () => {
  vi.useFakeTimers(); let release!: () => void;
  const f = fixture([["connections", () => new Promise<void>(r => { release = r; })], ["recorder", () => {}]]);
  f.shutdown("SIGTERM"); await Promise.resolve();
  expect(f.markClean).not.toHaveBeenCalled(); expect(f.exit).not.toHaveBeenCalled();
  release(); await vi.runAllTimersAsync();
  expect(f.markClean).toHaveBeenCalledOnce(); expect(f.exit).toHaveBeenCalledWith(0);
  const receipt = f.receipt();
  expect(receipt).toMatchObject({ outcome: "clean", phase: "complete", failures: [] });
  // The begin and finish lines carry the receipt's own PID and times.
  expect(f.log).toHaveBeenNthCalledWith(1, `OpenRig daemon received SIGTERM; shutting down (budget ${DAEMON_SHUTDOWN_TIMEOUT_MS}ms); pid=${receipt.pid}; callback started ${receipt.startedAt}`);
  expect(f.log).toHaveBeenLastCalledWith(`[shutdown] clean; phase=complete; budget=${DAEMON_SHUTDOWN_TIMEOUT_MS}ms; exit=0; pid=${receipt.pid}; started=${receipt.startedAt}; completed=${receipt.completedAt}`);
});
it("keeps both shutdowns' timing in a shared log when the second replaces the receipt", async () => {
  vi.useFakeTimers({ now: new Date("2026-10-22T12:00:00.000Z") });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shutdown-unit-")); dirs.push(dir);
  const receiptPath = path.join(dir, "result.json"); const log = vi.fn();
  const run = async () => {
    createDaemonShutdown({ phases: [], markClean: vi.fn(), exit: vi.fn(), log, receiptPath })("SIGTERM");
    await vi.runAllTimersAsync();
    return JSON.parse(fs.readFileSync(receiptPath, "utf8"));
  };
  const first = await run();
  await vi.advanceTimersByTimeAsync(60_000);
  const second = await run();
  expect(JSON.parse(fs.readFileSync(receiptPath, "utf8"))).toEqual(second);
  expect(second.startedAt).not.toBe(first.startedAt);
  const lines = log.mock.calls.map(([line]) => line).join("\n");
  for (const r of [first, second]) {
    expect(lines).toContain(`callback started ${r.startedAt}`);
    expect(lines).toContain(`pid=${r.pid}; started=${r.startedAt}; completed=${r.completedAt}`);
  }
});
it.each(["health-diagnosis", "watchdog", "wake-ladder", "connections", "recorder"])("bounds an unresolved %s phase from the first await", async (phase) => {
  vi.useFakeTimers(); const f = fixture([[phase, () => new Promise(() => {})]]);
  f.shutdown("SIGTERM"); await vi.advanceTimersByTimeAsync(DAEMON_SHUTDOWN_TIMEOUT_MS - 1);
  expect(f.exit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(f.exit).toHaveBeenCalledExactlyOnceWith(1); expect(f.markClean).not.toHaveBeenCalled();
  const receipt = f.receipt();
  expect(receipt).toMatchObject({ outcome: "timed-out", phase });
  expect(Date.parse(receipt.completedAt) - Date.parse(receipt.startedAt)).toBe(DAEMON_SHUTDOWN_TIMEOUT_MS);
  expect(f.log).toHaveBeenLastCalledWith(`[shutdown] timed-out; phase=${phase}; budget=${DAEMON_SHUTDOWN_TIMEOUT_MS}ms; exit=1; pid=${receipt.pid}; started=${receipt.startedAt}; completed=${receipt.completedAt}`);
});
it.each([undefined, null, new Error("service failed")])("records even falsey rejections and still attempts subsequent drains: %s", async (error) => {
  vi.useFakeTimers(); const drain = vi.fn();
  const f = fixture([["watchdog", () => Promise.reject(error)], ["recorder", drain]]);
  f.shutdown("SIGTERM"); await vi.runAllTimersAsync();
  expect(drain).toHaveBeenCalledOnce(); expect(f.exit).toHaveBeenCalledWith(1);
  expect(f.markClean).not.toHaveBeenCalled();
  expect(f.receipt()).toMatchObject({ outcome: "failed", phase: "watchdog" });
});
it("repeat signals and late completion cannot write conflicting cleanup or clean evidence", async () => {
  vi.useFakeTimers(); let release!: () => void;
  const late = vi.fn(); const first = vi.fn(() => new Promise<void>(r => { release = r; }));
  const f = fixture([["watchdog", first], ["recorder", late]]);
  f.shutdown("SIGTERM"); f.shutdown("SIGINT"); f.shutdown("SIGTERM");
  await vi.runAllTimersAsync(); release(); await Promise.resolve(); await Promise.resolve();
  expect(first).toHaveBeenCalledOnce(); expect(late).not.toHaveBeenCalled();
  expect(f.exit).toHaveBeenCalledExactlyOnceWith(1); expect(f.markClean).not.toHaveBeenCalled();
  expect(f.receipt().outcome).toBe("timed-out");
});
it("a lifecycle stop-write failure cannot yield a clean receipt", async () => {
  vi.useFakeTimers(); const f = fixture([]);
  f.markClean.mockImplementation(() => { throw new Error("DB write failed"); });
  f.shutdown("SIGTERM"); await vi.runAllTimersAsync();
  expect(f.exit).toHaveBeenCalledWith(1);
  expect(f.receipt()).toMatchObject({ outcome: "failed", phase: "lifecycle-stop" });
});

it("enforces the whole-shutdown deadline with no other referenced handles", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shutdown-process-")); dirs.push(dir);
  const receiptPath = path.join(dir, "receipt.json");
  const moduleUrl = pathToFileURL(path.resolve(import.meta.dirname, "../src/daemon-shutdown.ts")).href;
  const source = `
    import { createDaemonShutdown } from ${JSON.stringify(moduleUrl)};
    createDaemonShutdown({
      phases: [["health-diagnosis", () => new Promise(() => {})]], timeoutMs: 150,
      markClean: () => { throw new Error("must not mark clean"); },
      receiptPath: ${JSON.stringify(receiptPath)},
    })("SIGTERM");
  `;
  const result = await promisify(execFile)(process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", source], {
      timeout: 5000,
      env: { PATH: process.env.PATH, HOME: dir, OPENRIG_HOME: dir, OPENRIG_DB: path.join(dir, "unused.sqlite"),
        CODEX_HOME: dir, CLAUDE_CONFIG_DIR: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, XDG_DATA_HOME: dir },
    }).catch(error => error);
  expect(result.code).toBe(1);
  expect(JSON.parse(fs.readFileSync(receiptPath, "utf8"))).toMatchObject({ outcome: "timed-out", phase: "health-diagnosis" });
}, 7000);

// #2940: the keep-alive supervisor stops first, so no relaunch starts while the rest of the daemon goes down, and a
// shutdown never reads as a seat falling.
it("stops the keep-alive supervisor as the first phase, after it was started once the daemon listens", () => {
  const source = fs.readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  expect(source).toMatch(/phases: \[\s*(?:\/\/[^\n]*\n\s*)*\["keep-alive", \(\) => (?:deps\.keepAliveSupervisor\?\.stop\(\)|\{ deps\.queueRepo\?\.beginStoppingWakeWindows\(\); return deps\.keepAliveSupervisor\?\.stop\(\); \})\],/);
  expect(source).toMatch(/const srv = serve\([\s\S]*?if \(!monitorsStarted\) \{[\s\S]*?deps\.keepAliveSupervisor\?\.start\(\);[\s\S]*?\n {4}\}\);/);
});

// #4490: queue wake windows stop opening when shutdown starts, before the keep-alive phase waits; the wake-recovery
// phase still cancels the open ones and awaits a send under way.
it("stops queue wake windows from opening at the start of the keep-alive phase, before it waits", () => {
  const source = fs.readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  expect(source).toMatch(/phases: \[\s*(?:\/\/[^\n]*\n\s*)*\["keep-alive", \(\) => \{ deps\.queueRepo\?\.beginStoppingWakeWindows\(\); return deps\.keepAliveSupervisor\?\.stop\(\); \}\],/);
  expect(source).toContain('["wake-recovery", () => Promise.all([deps.queueRepo?.stopWakeWindows(), wakeRecovery.stop()])],');
});

it("stops the saved-settings health timer in a shutdown phase", () => {
  const source = fs.readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  expect(source).toContain('["saved-settings-health", () => deps.savedSettingsHealth?.stopPolling()],');
});

it("the keep-alive phase prevents any new attempt and waits for a tick in flight only a bounded time", async () => {
  vi.useFakeTimers();
  const db = createFullTestDb();
  try {
    const rigRepo = new RigRepository(db);
    const sessions = new SessionRegistry(db);
    const rig = rigRepo.createRig("r01");
    const node = rigRepo.addNode(rig.id, "dev.driver", { runtime: "terminal" });
    db.prepare("UPDATE nodes SET keep_alive = 1 WHERE id = ?").run(node.id);
    sessions.updateStatus(sessions.registerSession(node.id, "dev-driver@r01").id, "detached");
    // A tick whose reconcile never returns: shutdown must not wait for it past the supervisor's own bound.
    const launch = vi.fn();
    const supervisor = new KeepAliveSupervisor({ db, eventBus: new EventBus(db),
      reconciler: { reconcile: () => new Promise(() => {}) }, restoreOrchestrator: { launchSingleNode: launch } });
    supervisor.start();
    await vi.advanceTimersByTimeAsync(30_000);
    const order: string[] = [];
    const f = fixture([["keep-alive", async () => { await supervisor.stop(); order.push("keep-alive"); }],
      ["recorder", () => { order.push("recorder"); }]]);
    f.shutdown("SIGTERM");
    await vi.runAllTimersAsync();
    expect(order).toEqual(["keep-alive", "recorder"]);
    expect(f.exit).toHaveBeenCalledWith(0);
    expect(f.receipt()).toMatchObject({ outcome: "clean" });
    expect(Date.parse(f.receipt().completedAt) - Date.parse(f.receipt().startedAt)).toBeLessThan(DAEMON_SHUTDOWN_TIMEOUT_MS);
    expect(supervisor.isRunning()).toBe(false);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(launch).not.toHaveBeenCalled();
    expect(db.prepare("SELECT status, intentionally_stopped AS flag FROM sessions").get()).toEqual({ status: "detached", flag: 0 });
  } finally { db.close(); }
});

it("settles daemonStopping once a shutdown starts, so a request waiting for a change can answer", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shutdown-unit-")); dirs.push(dir);
  createDaemonShutdown({ phases: [], markClean: vi.fn(), exit: vi.fn(), log: vi.fn(), receiptPath: path.join(dir, "result.json") })("SIGTERM");
  const settled = await Promise.race([daemonStopping.then(() => "settled"), new Promise((resolve) => setTimeout(() => resolve("waiting"), 1_000))]);
  expect(settled).toBe("settled");
});

it("stops the home dialer in a shutdown phase, after it was started once the daemon listens", () => {
  const source = fs.readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  expect(source).toMatch(/deps\.homeDialer\?\.start\(\);/);
  expect(source).toContain('["home-dialer", () => deps.homeDialer?.stop()],');
  // Beside the other outbound connector, before the HTTP and WebSocket connections close.
  expect(source.indexOf('["home-dialer"')).toBeGreaterThan(source.indexOf('["network-connector"'));
  expect(source.indexOf('["home-dialer"')).toBeLessThan(source.indexOf('["connections"'));
});
