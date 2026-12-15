
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { queueCommand, type QueueDeps } from "../src/commands/queue.js";
import { DaemonClient } from "../src/client.js";
import { migrate } from "../../daemon/src/db/migrate.js";
import { ALL_MIGRATIONS } from "../../daemon/src/db/all-migrations.js";
import { EventBus } from "../../daemon/src/domain/event-bus.js";
import { OutboxHandler } from "../../daemon/src/domain/outbox-handler.js";
import { QueueRepository } from "../../daemon/src/domain/queue-repository.js";
import { WatchdogJobsRepository } from "../../daemon/src/domain/watchdog-jobs-repository.js";
import { queueRoutes } from "../../daemon/src/routes/queue.js";

// The listener takes an OS-assigned port so concurrent runs of this file cannot collide; the hoisted holder
// lets the lifecycle mock read that port once it is known.
const listener = vi.hoisted(() => ({ port: 0 }));
vi.mock("../src/daemon-lifecycle.js", async () => ({
  ...await vi.importActual("../src/daemon-lifecycle.js"),
  getDaemonStatus: vi.fn(async () => ({ state: "running", healthy: true, port: listener.port })),
  getDaemonUrl: vi.fn(() => `http://127.0.0.1:${listener.port}`),
}));
const OWNER = "timer-owner@fixture";
let activeRepo: QueueRepository;
let activeBus: EventBus;
let afterRead: (() => void) | undefined;
let server: ReturnType<typeof serve>;
// Keep one listener for the file: closing and reopening a listener between cases leaves fetch's
// keepalive pool pointing at the previous server. Every case still gets its own database and domain objects.
beforeAll(async () => {
  const app = new Hono<any>();
  app.use("*", async (c, next) => {
    c.set("queueRepo", activeRepo); c.set("eventBus", activeBus); await next();
    if (c.req.method === "GET" && c.req.path.startsWith("/api/queue/")) afterRead?.();
  });
  app.get("/healthz", c => c.json({ status: "ok", pid: process.pid }));
  app.route("/api/queue", queueRoutes());
  server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
  listener.port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => { server.close(() => resolve()); });
});
let output: string[];
beforeEach(() => {
  vi.stubEnv("OPENRIG_SESSION_NAME", OWNER);
  output = [];
  vi.spyOn(console, "log").mockImplementation((...v) => { output.push(v.join(" ")); });
  vi.spyOn(console, "error").mockImplementation((...v) => { output.push(v.join(" ")); });
  process.exitCode = undefined;
});
afterEach(() => { process.exitCode = undefined; vi.unstubAllEnvs(); vi.restoreAllMocks(); });
const command = async (id: string, client: unknown, json = true) => {
  const deps = { lifecycleDeps: {}, clientFactory: () => client } as unknown as QueueDeps;
  await queueCommand(deps).parseAsync(["node", "rig", "clear-timer", id, ...(json ? ["--json"] : [])]);
  return { code: process.exitCode ?? 0, output: output.join("\n") };
};

// The armed case also crosses the built executable and its real lifecycle read, against this isolated HTTP listener.
async function builtCommand(id: string): Promise<{ code: number; output: string }> {
  const home = await mkdtemp(join(tmpdir(), "clear-timer-cli-"));
  try {
    await writeFile(join(home, "daemon.json"), JSON.stringify({ pid: process.pid, host: "127.0.0.1", port: listener.port,
      db: join(home, "openrig.sqlite"), startedAt: new Date().toISOString() }));
    const env = { ...process.env, OPENRIG_HOME: home, OPENRIG_SESSION_NAME: OWNER };
    for (const name of ["TMUX", "TMUX_PANE", "OPENRIG_URL", "RIGGED_URL", "OPENRIG_DB", "RIGGED_DB", "OPENRIG_DAEMON_BEARER"]) delete env[name];
    const result = await promisify(execFile)(process.execPath,
      [fileURLToPath(new URL("../dist/bin-wrapper.js", import.meta.url)), "queue", "clear-timer", id, "--json"],
      { cwd: home, env });
    return { code: 0, output: result.stdout.trim() };
  } finally { await rm(home, { recursive: true, force: true }); }
}

describe("clear-timer command and HTTP contract", () => {
  it("forwards the arm identity along with the job, blocker and owner", async () => {
    const post = vi.fn(async () => ({ status: 200, data: { cleared: false, reason: "already_cleared" } }));
    await command("row", { get: async () => ({ status: 200, data: {
      blockedOn: "external:wait", destinationSession: OWNER, parkWake: { ref: "job", armedTransitionId: 41 },
    } }), post });
    expect(post).toHaveBeenCalledWith("/api/queue/row/clear-timer", {
      expectWakeRef: "job", expectArmTransitionId: 41, expectBlockedOn: "external:wait", expectDestination: OWNER,
    });
  });

  it.each([false, true])("a malformed successful response fails the command, json=%s", async (json) => {
    const result = await command("row", {
      get: async () => ({ status: 200, data: { state: "blocked", parkWake: null } }),
      post: async () => ({ status: 200, data: { message: "not a clear result" } }),
    }, json);
    expect(result.code).toBe(1);
    expect(result.output).toMatch(/unknown/);
  });

  it.each(["already_cleared", "no_timer", "not_generated_timer"])("a valid unchanged result remains successful: %s", async (reason) => {
    const result = await command("row", {
      get: async () => ({ status: 200, data: { state: "blocked", parkWake: null } }),
      post: async () => ({ status: 200, data: { cleared: false, reason } }),
    });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({ cleared: false, reason });
  });

  it.each(["armed", "fired", "stopped", "shared", "repark", "retirement-error"])("public command through real HTTP clears %s and leaves work held, without new delivery", async (phase) => {
    const db = new Database(":memory:");
    migrate(db, ALL_MIGRATIONS);
    const bus = new EventBus(db);
    const repo = new QueueRepository(db, bus);
    repo.attachOutbox(new OutboxHandler(db));
    const sent: unknown[] = [];
    repo.attachTransport({ async send(session, text) { sent.push({ session, text }); return { ok: true, verified: true }; } });
    const jobs = new WatchdogJobsRepository(db);
    const { qitemId } = await repo.create({ sourceSession: "requester@fixture", destinationSession: OWNER, body: "useful work", nudge: false } as never);
    const blocker = phase === "repark" ? (await repo.create({ sourceSession: "requester@fixture", destinationSession: OWNER, body: "dependency", nudge: false } as never)).qitemId : "external:window";
    repo.update({ qitemId, actorSession: OWNER, state: "blocked", blockedOn: blocker, wakeAfterSeconds: 600,
      ...(phase === "repark" ? { wakeMaxSeconds: 3600 } : {}),
      transitionNote: "continuation: keep the useful work" });
    const wake = repo.getParkWakeStatus(qitemId)!;
    let keeper: string | undefined;
    if (phase === "fired") repo.recordWatchdogWakeAttempt(wake.ref, "verified");
    if (phase === "stopped") jobs.stop(wake.ref);
    if (phase === "shared") {
      keeper = (await repo.create({ sourceSession: "requester@fixture", destinationSession: OWNER, body: "other work", nudge: false } as never)).qitemId;
      repo.update({ qitemId: keeper, actorSession: OWNER, state: "blocked", blockedOn: "external:other", wakeWatchdogId: wake.ref });
    }
    const events: unknown[] = []; bus.subscribe(e => { events.push(e); });
    const before = repo.getById(qitemId)!;
    const history = repo.listTransitions(qitemId);
    const outboxBefore = db.prepare("SELECT COUNT(*) AS n FROM outbox_entries").get();
    activeRepo = repo; activeBus = bus;
    let race = phase === "repark";
    afterRead = () => {
      if (!race) return;
      race = false;
      repo.update({ qitemId, actorSession: OWNER, state: "blocked", blockedOn: blocker,
        wakeAfterSeconds: 900, wakeMaxSeconds: 3600, transitionNote: "continuation: newer wait" });
    };
    try {
      const client = new DaemonClient(`http://127.0.0.1:${listener.port}`, { sessionName: OWNER });
      if (phase === "retirement-error") vi.spyOn(WatchdogJobsRepository.prototype, "markTerminal").mockImplementation(() => { throw new Error("injected retirement failure"); });
      const result = phase === "armed" ? await builtCommand(qitemId) : await command(qitemId, client);
      if (phase === "retirement-error") {
        expect(result.code).not.toBe(0);
        expect(JSON.parse(result.output)).toMatchObject({ error: "timer_retirement_failed" });
        expect(repo.getParkWakeStatus(qitemId)).toMatchObject({ ref: wake.ref, live: true });
        expect(repo.listTransitions(qitemId)).toEqual(history);
        expect(events).toEqual([]);
        expect(sent).toEqual([]);
        return;
      }
      if (phase === "repark") {
        expect(result.code).toBe(1);
        expect(JSON.parse(result.output)).toMatchObject({ error: "qitem_state_changed" });
        expect(repo.getParkWakeStatus(qitemId)).toMatchObject({ ref: wake.ref, live: true });
        expect(repo.getParkWakeStatus(qitemId)?.armedTransitionId).not.toBe(wake.armedTransitionId);
        expect(repo.currentParkContinuation(qitemId)).toBe("newer wait");
        expect(sent).toEqual([]);
        return;
      }
      expect(result.code).toBe(0);
      expect(JSON.parse(result.output)).toMatchObject({ cleared: true, jobEffect: phase === "shared" ? "detached" : phase === "armed" ? "stopped" : "already_ended" });
      const show = await client.get<any>("/api/queue/" + qitemId);
      expect(show.status).toBe(200);
      expect(show.data).toMatchObject({ state: "blocked", destinationSession: before.destinationSession, blockedOn: before.blockedOn, parkWake: null });
      expect(repo.listTransitions(qitemId).slice(0, history.length)).toEqual(history);
      expect(repo.currentParkContinuation(qitemId)).toBe("keep the useful work");
      expect(db.prepare("SELECT COUNT(*) AS n FROM outbox_entries").get()).toEqual(outboxBefore);
      expect(sent).toEqual([]);
      expect(events).toEqual([expect.objectContaining({ type: "queue.updated", fromState: "blocked", toState: "blocked" })]);
      const repeat = await command(qitemId, client);
      expect(repeat.code).toBe(0);
      expect(output.at(-1)).toContain('"cleared":false');
      expect(events).toHaveLength(1);
      if (keeper) expect(repo.getParkWakeStatus(keeper)).toMatchObject({ ref: wake.ref, live: true });
    } finally {
      afterRead = undefined;
      db.close();
    }
  });
});
