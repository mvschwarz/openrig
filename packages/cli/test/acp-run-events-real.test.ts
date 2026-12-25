import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import { createFullTestDb } from "../../daemon/test/helpers/test-app.js";
import { EventBus } from "../../daemon/src/domain/event-bus.js";
import { QueueRepository } from "../../daemon/src/domain/queue-repository.js";
import { ExecRunEvents } from "../../daemon/src/domain/exec-run-events.js";
import { queueRoutes } from "../../daemon/src/routes/queue.js";
import { execRunRoutes } from "../../daemon/src/routes/exec-runs.js";
import { DaemonClient } from "../src/client.js";
import { daemonAcpQueue, daemonRunEvents } from "../src/commands/acp.js";
import { runAcpAssignment } from "../src/acp/connector.js";
import { runOutcome } from "../src/acp/run-events.js";

/** #4903 end to end: the real connector reports to a real daemon's routes, and the run's stream gives it back. */
const FAKE_AGENT = fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url));
const SEAT = "builder@studio";
let db: Database.Database;
let repo: QueueRepository;
let server: any;
let port = 0;
let dir = "";
/** The daemon answers no run report, as one that is restarting. */
let away = false;
let turnedAway = 0;
const url = () => `http://127.0.0.1:${port}`;

beforeAll(async () => {
  db = createFullTestDb();
  const bus = new EventBus(db);
  repo = new QueueRepository(db, bus, { validateRig: () => true });
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("eventBus" as never, bus); c.set("queueRepo" as never, repo); await next(); });
  app.use("/api/exec/*", async (c, next) => {
    if (!away) return next();
    turnedAway += 1;
    return c.json({ error: "away" }, 503);
  });
  app.route("/api/queue", queueRoutes());
  app.route("/api/exec", execRunRoutes({ events: new ExecRunEvents(db, repo) }));
  await new Promise<void>((resolve) => { server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, (info: { port: number }) => { port = info.port; resolve(); }); });
  dir = mkdtempSync(join(tmpdir(), "acp-run-events-real-"));
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The stream's frames, until `count` are in or a second passes. */
async function frames(response: Response, count: number): Promise<Array<{ id?: string; event: string; data: any }>> {
  const out: Array<{ id?: string; event: string; data: any }> = [];
  const reader = response.body!.getReader(); const decoder = new TextDecoder(); let buffer = "";
  const deadline = Date.now() + 1000;
  while (out.length < count && Date.now() < deadline) {
    const { value, done } = await Promise.race([reader.read(),
      new Promise<{ value: undefined; done: true }>((resolve) => setTimeout(() => resolve({ value: undefined, done: true }), Math.max(1, deadline - Date.now())))]);
    if (value) buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split("\n\n"); buffer = blocks.pop()!;
    for (const block of blocks) {
      const frame: { id?: string; event: string; data: any } = { event: "message", data: null };
      for (const line of block.split("\n")) {
        if (line.startsWith("id: ")) frame.id = line.slice(4);
        else if (line.startsWith("event: ")) frame.event = line.slice(7);
        else if (line.startsWith("data: ")) frame.data = JSON.parse(line.slice(6));
      }
      if (frame.data !== null) out.push(frame);
    }
    if (done) break;
  }
  await reader.cancel().catch(() => {});
  return out;
}

describe("a run's events, from the real connector to the real daemon and back", () => {
  it("the connector reports each event numbered from 1, and the run's stream replays them all in order", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", SEAT);
    try {
      const task = "qitem-run-events-real";
      await repo.create({ qitemId: task, sourceSession: "reviewer@studio", destinationSession: SEAT, body: "scenario:reply PONG", nudge: false });
      const queue = daemonAcpQueue(new DaemonClient(url()));
      const runId = `acp-events-real-${process.pid}`;
      const events = queue.runEvents!(runId, task);
      events.emit("run.state", { state: "started" });
      const outcome = await runAcpAssignment(queue, { qitemId: task, agent: [process.execPath, FAKE_AGENT], cwd: dir, self: SEAT, runId,
        logPath: join(dir, "run.jsonl"), pollMs: 20, exitWaitMs: 2000, events });
      // As the callers do at the run record's end: run.state, then the terminal run.outcome.
      events.emit("run.state", { state: "finished" });
      events.emit("run.outcome", runOutcome(outcome));
      await events.close();
      expect(outcome.kind).toBe("completed");
      const replayed = await frames(await fetch(`${url()}/api/exec/runs/${runId}/events?replay=all`), 8);
      expect(replayed.map((f) => [f.id, f.event])).toEqual([
        ["1", "run.state"], ["2", "session.bound"], ["3", "prompt.started"], ["4", "session.update"], ["5", "session.update"], ["6", "session.update"],
        ["7", "run.state"], ["8", "run.outcome"],
      ]);
      // Each event's data is the issue's: runId and at in it, and run.state's qitemId.
      expect(replayed[0]!.data).toEqual({ runId, qitemId: task, state: "started", at: expect.any(String) });
      expect(replayed[2]!.data).toEqual({ runId, promptId: `${runId}:1`, at: expect.any(String) });
      expect(replayed[3]!.data).toMatchObject({ runId, sessionId: "fake-session-1", at: expect.any(String), update: expect.any(Object) });
      expect(replayed.every((f) => f.data.runId === runId)).toBe(true);
      expect(replayed[1]!.data).toEqual({ runId, sessionId: "fake-session-1", loaded: false, at: expect.any(String) });
      expect(replayed[6]!.data).toEqual({ runId, qitemId: task, state: "finished", at: expect.any(String) });
      expect(replayed[7]!.data).toMatchObject({ runId, outcome: "completed", stopReason: "end_turn", at: expect.any(String) });
    } finally { vi.unstubAllEnvs(); }
  });

  it("a loss while the daemon was away stays told once a long run is trimmed around it", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", SEAT);
    try {
      const task = "qitem-run-events-loss", runId = `acp-events-loss-${process.pid}`;
      await repo.create({ qitemId: task, sourceSession: "reviewer@studio", destinationSession: SEAT, body: "a long run", nudge: false });
      repo.claim({ qitemId: task, destinationSession: SEAT });
      const events = daemonRunEvents(new DaemonClient(url()), runId, task);
      const updates = (count: number) => { for (let i = 0; i < count; i++) events.emit("session.update", { sessionId: "s", update: { i } }); };
      const taken = (seq: number) => expect.poll(() => (db.prepare("SELECT last_seq FROM exec_runs WHERE run_id = ?").get(runId) as { last_seq: number } | undefined)?.last_seq,
        { timeout: 10_000 }).toBe(seq);
      const gaps = () => db.prepare("SELECT from_seq, to_seq, reason FROM exec_run_gaps WHERE run_id = ?").all(runId);
      events.ready(repo.getById(task)!.claimedAt);
      updates(50); await taken(50);
      // The connector keeps 1,000 while the daemon is away, so the oldest 200 of these are lost.
      away = true; updates(1_200);
      await expect.poll(() => turnedAway).toBe(1);
      away = false;
      await taken(1_250);
      expect(gaps()).toEqual([{ from_seq: 51, to_seq: 250, reason: "not-received" }]);
      // Past 5,000 kept events the oldest go, on both sides of the loss.
      for (let sent = 1_250; sent < 5_350; sent += 820) { updates(820); await taken(sent + 820); }
      events.emit("run.outcome", { outcome: "completed" });
      await events.close();
      const [first] = await frames(await fetch(`${url()}/api/exec/runs/${runId}/events`), 1);
      expect(first).toMatchObject({ event: "gap", data: { runId, fromSeq: 1, toSeq: 351, reason: "mixed" } });
    } finally { away = false; vi.unstubAllEnvs(); }
  }, 60_000);

  it("a run whose first report was held up past a release and a new claim by the same seat isn't taken as the new claim's", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", SEAT);
    try {
      const task = "qitem-run-events-reclaimed", runId = `acp-events-reclaimed-${process.pid}`;
      await repo.create({ qitemId: task, sourceSession: "reviewer@studio", destinationSession: SEAT, body: "a held report", nudge: false });
      const queue = daemonAcpQueue(new DaemonClient(url()));
      await queue.claim(task);
      const events = queue.runEvents!(runId, task);
      away = true;
      const before = turnedAway;
      events.ready((await queue.show(task)).claimedAt!);
      events.emit("run.state", { state: "started" });
      await expect.poll(() => turnedAway).toBeGreaterThan(before);
      repo.unclaim(task, SEAT, "test");
      repo.claim({ qitemId: task, destinationSession: SEAT });
      away = false;
      await events.close();
      expect((await fetch(`${url()}/api/exec/runs/${runId}/events`)).status).toBe(404);
    } finally { away = false; vi.unstubAllEnvs(); }
  });
});
