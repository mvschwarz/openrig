import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { CoreAppJob } from "../src/domain/core-app-job.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { CoreAppAccess } from "../src/domain/core-app-access.js";
import { ExecRunEvents } from "../src/domain/exec-run-events.js";
import { eraseQueue } from "../src/domain/queue-erasure.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SeatMoveWorkService } from "../src/domain/seat-move-work.js";
import { coreAppRoutes } from "../src/routes/core-app.js";
import { execRunRoutes } from "../src/routes/exec-runs.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

/** #4903: an app reads a run's events through its app credential, with a stored run-read grant scoped to rigs. */
const closes: Array<() => void> = [];
afterEach(() => { for (const close of closes.splice(0)) close(); });

const PERSON = "human-test@external", SEAT = "builder@test", OTHER_RIG_SEAT = "builder@elsewhere", NOW = "2026-12-14T18:00:00.000Z";
const registry = { ok: true as const, entities: [PERSON].map(address => ({ entityId: address.split("@")[0]!, class: "human" as const,
  displayName: address, address, connectorBindings: [], prefs: { deliveryClass: "A" as const } })) };

function fixture() {
  const db = cloneAllMigrationsTestDb(); closes.push(() => db.close());
  const bus = new EventBus(db);
  const repo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => registry,
    transport: { send: async () => ({ ok: true, verified: true, sent: true }) } });
  const access = new CoreAppAccess(db, repo);
  const runEvents = new ExecRunEvents(db, repo, {}, bus);
  // A working human-answer job, so a human-answer read is shown to work, not only to be not refused.
  const log = new MissionControlActionLog(db), writes = new MissionControlWriteContract({ db, eventBus: bus, queueRepo: repo, actionLog: log });
  const job = new CoreAppJob(access, repo, bus, writes, log);
  const app = new Hono();
  app.route("/api/apps", coreAppRoutes({ access, operatorToken: "operator", runEvents, job }));
  app.route("/api/exec", execRunRoutes({ events: runEvents }));
  const send = (path: string, body?: unknown, token: string | null = "operator", method = body === undefined ? "GET" : "POST", signal?: AbortSignal) =>
    app.request(`/api/apps${path}`, { method, signal, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }, { incoming: { socket: { remoteAddress: "127.0.0.1" } } });
  const issue = async (grant: Record<string, unknown>) => {
    const response = await send("/v1/credentials", { appId: "test", actors: [PERSON], attribution: "app-attributed", ...grant });
    return { status: response.status, body: await response.json() };
  };
  /** A claimed row for `seat` and a run reporting on it. */
  const run = async (runId: string, qitemId: string, seat = SEAT) => {
    await repo.create({ qitemId, sourceSession: "reviewer@test", destinationSession: seat, body: "Synthetic run row", nudge: false });
    repo.claim({ qitemId, destinationSession: seat });
    const posted = await app.request(`/api/exec/runs/${runId}/events`, { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": seat },
      body: JSON.stringify({ qitemId, claimedAt: repo.getById(qitemId)!.claimedAt, events: [{ seq: 1, type: "run.state", at: NOW, data: { state: "started" } }] }) });
    expect(posted.status).toBe(200);
  };
  const post = (runId: string, qitemId: string, seq: number, seat = SEAT) => app.request(`/api/exec/runs/${runId}/events`, { method: "POST",
    headers: { "Content-Type": "application/json", "X-OpenRig-Session": seat },
    body: JSON.stringify({ qitemId, claimedAt: repo.getById(qitemId)!.claimedAt, events: [{ seq, type: "session.update", at: NOW, data: { update: { n: seq } } }] }) });
  return { db, repo, access, app, send, issue, run, post };
}

/** SSE frames until `count` are in or the stream ends. */
async function frames(response: Response, count: number, timeoutMs = 1000): Promise<Array<{ id?: string; event: string; data: any }>> {
  const out: Array<{ id?: string; event: string; data: any }> = [];
  const reader = response.body!.getReader(); const decoder = new TextDecoder(); let buffer = "";
  const deadline = Date.now() + timeoutMs;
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

describe("issuing a run-read grant", () => {
  it("issues run-read alone or with human-answer, scoped to rigs, and stores the grant", async () => {
    const f = fixture();
    const alone = await f.issue({ job: "run-read", runs: { rigs: ["test"] } });
    expect(alone.status).toBe(201);
    expect(alone.body.scope).toEqual({ job: "run-read", actors: [PERSON], runs: { rigs: ["test"] } });
    const both = await f.issue({ job: ["human-answer", "run-read"], runs: { rigs: ["test", "other"] } });
    expect(both.status).toBe(201);
    expect(both.body.scope).toEqual({ job: ["human-answer", "run-read"], actors: [PERSON], read: "instance-human-questions-and-linked-results", runs: { rigs: ["test", "other"] } });
    const stored = f.db.prepare("SELECT grants_json FROM core_app_credential_grants WHERE credential_id = ?").get(alone.body.credentialId) as { grants_json: string };
    expect(JSON.parse(stored.grants_json)).toEqual({ jobs: ["run-read"], runs: { rigs: ["test"] } });
  });

  it("leaves a human-answer credential exactly as it was", async () => {
    const f = fixture();
    const plain = await f.issue({ job: "human-answer" });
    expect(plain.status).toBe(201);
    expect(plain.body.scope).toEqual({ job: "human-answer", actors: [PERSON], read: "instance-human-questions-and-linked-results" });
    expect(f.db.prepare("SELECT grants_json FROM core_app_credential_grants WHERE credential_id = ?").get(plain.body.credentialId)).toBeUndefined();
  });

  it("refuses a run-read without rigs, rigs without run-read, and an unknown job", async () => {
    const f = fixture();
    expect((await f.issue({ job: "run-read" })).body).toEqual({ error: "invalid_runs" });
    expect((await f.issue({ job: "run-read", runs: { rigs: [] } })).body).toEqual({ error: "invalid_runs" });
    expect((await f.issue({ job: "run-read", runs: { rigs: ["Not A Rig!"] } })).body).toEqual({ error: "invalid_runs" });
    expect((await f.issue({ job: "human-answer", runs: { rigs: ["test"] } })).body).toEqual({ error: "invalid_runs" });
    expect((await f.issue({ job: "run-write", runs: { rigs: ["test"] } })).body).toEqual({ error: "unsupported_job" });
    expect((await f.issue({ job: ["run-read", "run-read"], runs: { rigs: ["test"] } })).body).toEqual({ error: "unsupported_job" });
  });
});

describe("what a credential may do", () => {
  it("a run-read credential reads no human questions; a human-answer credential still does", async () => {
    const f = fixture();
    const reader = (await f.issue({ job: "run-read", runs: { rigs: ["test"] } })).body.token;
    const answerer = (await f.issue({ job: "human-answer" })).body.token;
    const refused = await f.send(`/v1/needs-me?actor=${encodeURIComponent(PERSON)}`, undefined, reader);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: "job_outside_scope" });
    expect((await f.send(`/v1/events`, undefined, reader)).status).toBe(403);
    const answered = await f.send(`/v1/needs-me?actor=${encodeURIComponent(PERSON)}`, undefined, answerer);
    expect(answered.status).toBe(200);
    expect(await answered.json()).toMatchObject({ requests: expect.any(Array), cursor: expect.anything() });
  });

  it("capabilities list run-read for a credential that has it, with its rigs and the route", async () => {
    const f = fixture();
    const reader = (await f.issue({ job: "run-read", runs: { rigs: ["test"] } })).body.token;
    const capabilities = await (await f.send("/v1/capabilities", undefined, reader)).json();
    expect(capabilities.jobs).toEqual([{ id: "run-read", runs: { rigs: ["test"] }, events: "sse", replay: ["Last-Event-ID", "replay=all"], gaps: true }]);
    expect(capabilities.links).toMatchObject({ runEvents: "/api/apps/v1/runs/{runId}/events" });
  });
});

describe("reading a run's events with the app credential", () => {
  it("streams a run in the credential's rigs as the local route does", async () => {
    const f = fixture();
    await f.run("run-a", "qitem-a");
    const reader = (await f.issue({ job: "run-read", runs: { rigs: ["test"] } })).body.token;
    const replayed = await frames(await f.send("/v1/runs/run-a/events", undefined, reader), 1);
    expect(replayed.map((e) => [e.id, e.event])).toEqual([["1", "run.state"]]);
    expect(replayed[0]!.data).toMatchObject({ runId: "run-a", qitemId: "qitem-a" });
  });

  it("answers 404, the same as for a run that never existed, without run-read, outside the rigs, or once erased; 401 without a credential", async () => {
    const f = fixture();
    await f.run("run-a", "qitem-a");
    await f.run("run-b", "qitem-b", OTHER_RIG_SEAT);
    const reader = (await f.issue({ job: "run-read", runs: { rigs: ["test"] } })).body.token;
    const answerer = (await f.issue({ job: "human-answer" })).body.token;
    const notFound = async (path: string, token: string) => {
      const response = await f.send(path, undefined, token);
      return { status: response.status, body: await response.text() };
    };
    // 404 with no content, as the issue has it for a run that never existed, whatever the reason.
    const never = await notFound("/v1/runs/run-nothing/events", reader);
    expect(never).toEqual({ status: 404, body: "" });
    expect(await notFound("/v1/runs/run-a/events", answerer)).toEqual(never);
    expect(await notFound("/v1/runs/run-b/events", reader)).toEqual(never);
    await eraseQueue(f.db, { scope: { kind: "ids", entries: [{ qitemId: "qitem-a", action: "scrub" }] }, apply: true, nowIso: NOW });
    expect(await notFound("/v1/runs/run-a/events", reader)).toEqual(never);
    expect((await f.send("/v1/runs/run-b/events", undefined, null)).status).toBe(401);
  });

  /** `rig seat move-work` from the run's seat to one in the other rig. */
  function moveWork(f: ReturnType<typeof fixture>) {
    const rigs = new RigRepository(f.db), sessions = new SessionRegistry(f.db), nodeOf = new Map<string, string>();
    for (const session of [SEAT, OTHER_RIG_SEAT]) {
      const node = rigs.addNode(rigs.createRig(session.split("@")[1]!).id, "builder", { runtime: "codex" });
      sessions.updateStatus(sessions.registerSession(node.id, session).id, "running");
      nodeOf.set(session, node.id);
    }
    const service = new SeatMoveWorkService({ db: f.db, queueRepo: f.repo, resolveSeat: (ref) => ({ ok: true,
      seat: { nodeId: nodeOf.get(ref)!, rigName: ref.split("@")[1]!, logicalId: "builder", canonicalSessionName: ref } }) });
    expect(service.run({ source: SEAT, destination: OTHER_RIG_SEAT, reason: "test", actor: "reviewer@test", moveId: "move-1" }).ok).toBe(true);
  }
  for (const [how, move] of [
    ["a fallback", (f: ReturnType<typeof fixture>) => { f.repo.routeToFallback("qitem-a", OTHER_RIG_SEAT, "the seat is gone"); }],
    ["rig seat move-work", moveWork],
  ] as const) {
    it(`a run stays readable by the rig it ran in, and only by it, once ${how} moves its row to another rig under the same id`, async () => {
      const f = fixture();
      await f.run("run-a", "qitem-a");
      const [own, other] = [(await f.issue({ job: "run-read", runs: { rigs: ["test"] } })).body.token, (await f.issue({ job: "run-read", runs: { rigs: ["elsewhere"] } })).body.token];
      const open = frames(await f.send("/v1/runs/run-a/events?replay=none", undefined, own), 10);
      await new Promise((resolve) => setTimeout(resolve, 20));
      move(f);
      expect(f.repo.getById("qitem-a")).toMatchObject({ destinationSession: OTHER_RIG_SEAT, state: "in-progress" });
      // Its own rig's reader hears its end, and can read it again; the row's new rig gets what a run that never existed gets.
      expect((await open).map((e) => e.event)).toEqual(["gap", "run.outcome"]);
      expect((await frames(await f.send("/v1/runs/run-a/events", undefined, own), 10)).map((e) => e.event)).toEqual(["run.state", "gap", "run.outcome"]);
      const refused = await f.send("/v1/runs/run-a/events", undefined, other);
      expect([refused.status, await refused.text()]).toEqual([404, ""]);
      // A run the new rig then starts on the row is that rig's.
      f.repo.unclaim("qitem-a", OTHER_RIG_SEAT, "test");
      f.repo.claim({ qitemId: "qitem-a", destinationSession: OTHER_RIG_SEAT });
      expect((await f.post("run-b", "qitem-a", 1, OTHER_RIG_SEAT)).status).toBe(200);
      expect((await frames(await f.send("/v1/runs/run-b/events", undefined, other), 1)).map((e) => e.event)).toEqual(["session.update"]);
      expect((await f.send("/v1/runs/run-b/events", undefined, own)).status).toBe(404);
    });
  }

  it("ends an open stream once its credential is revoked, within a second", async () => {
    const f = fixture();
    await f.run("run-a", "qitem-a");
    const issued = (await f.issue({ job: "run-read", runs: { rigs: ["test"] } })).body;
    const controller = new AbortController();
    const response = await f.send("/v1/runs/run-a/events?replay=none", undefined, issued.token, "GET", controller.signal);
    // Read until the server ends the stream (done) or this reader gives up: only the server's end counts.
    const reader = response.body!.getReader();
    const reading = (async () => {
      const chunks: string[] = []; const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const next = await Promise.race([reader.read(), new Promise<null>((resolve) => setTimeout(() => resolve(null), Math.max(1, deadline - Date.now())))]);
        if (next === null) return { closed: false, chunks };
        if (next.done) return { closed: true, chunks };
        chunks.push(new TextDecoder().decode(next.value));
      }
      return { closed: false, chunks };
    })();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await f.send(`/v1/credentials/${issued.credentialId}`, undefined, "operator", "DELETE")).status).toBe(200);
    // The credential is checked at most once a second as items go out: past that, the server ends the stream.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect((await f.post("run-a", "qitem-a", 2)).status).toBe(200);
    const read = await reading;
    expect(read.closed).toBe(true);
    expect(read.chunks.join("")).not.toContain("session.update");
    controller.abort();
  });
});
