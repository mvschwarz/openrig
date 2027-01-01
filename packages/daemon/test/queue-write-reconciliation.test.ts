import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { createServer } from "node:http";
import { once } from "node:events";
import { Hono } from "hono";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { queueRoutes } from "../src/routes/queue.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { DaemonClient } from "../../cli/src/client.js";
import { queueCommand } from "../../cli/src/commands/queue.js";
import { runProgram } from "../../cli/src/cli-error.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

vi.mock("../../cli/src/daemon-lifecycle.js", () => ({
  getDaemonStatus: async () => ({ state: "running", healthy: true, port: 12345 }),
  getDaemonUrl: () => "http://queue.invalid",
  daemonStatusGuard: vi.fn(),
}));

const BODY = "Complete assignment\n" + "東京 🧭 preserve every byte\n".repeat(150);
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

// Actual CLI/client deadline, Hono routes and SQLite transactions. Most controls
// substitute HTTP; pre-header-loss controls use private loopback sockets. Pane
// wake is substituted throughout; no native seats or disk DB.
function harness() {
  let endpoint: string | undefined;
  let networkFetch: typeof fetch | undefined;
  const db = createAllMigrationsTestDb();
  const bus = new EventBus(db);
  const repo = new QueueRepository(db, bus, { validateRig: () => true });
  repo.attachOutbox(new OutboxHandler(db));
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("queueRepo" as never, repo as never);
    c.set("eventBus" as never, bus as never);
    await next();
  });
  app.route("/api/queue", queueRoutes());
  // #3269: a daemon reports its host id, which the CLI names as a lost create's sender when it reads it back.
  app.get("/healthz", (c) => c.json({ healthy: true, selfHostId: FIXTURE_HOST }));
  const requests: Array<{ path: string; body: Record<string, unknown>; stderr: string[] }> = [];
  const pending: Promise<Response>[] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...args) => stdout.push(args.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...args) => stderr.push(args.join(" ")));
  let beforeNextRequest: Promise<void> | undefined;
  let corruptNextResponse = false;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const gate = beforeNextRequest;
    beforeNextRequest = undefined;
    const corrupt = corruptNextResponse;
    corruptNextResponse = false;
    requests.push({ path: new URL(url).pathname, body: init?.body ? JSON.parse(String(init.body)) : {}, stderr: [...stderr] });
    const server = (async () => {
      if (gate) await gate;
      // A client abort does not undo an accepted server request. Deliberately
      // do not pass its signal to the server side of this simulated transport.
      // The CLI reaches its own daemon over loopback, as the daemon's node server reports it (#3269: a proven local
      // create records this host as its sender).
      const response = await app.request(url, { ...init, signal: undefined }, LOOPBACK_PEER);
      return corrupt ? new Response("{", { status: response.status }) : response;
    })();
    pending.push(server);
    return new Promise<Response>((resolve, reject) => {
      const aborted = () => reject(init?.signal?.reason);
      if (init?.signal?.aborted) { aborted(); return; }
      init?.signal?.addEventListener("abort", aborted, { once: true });
      server.then(resolve, reject).finally(() => init?.signal?.removeEventListener("abort", aborted));
    });
  };
  async function run(args: string[], json = true) {
    stdout.length = 0;
    stderr.length = 0;
    process.exitCode = undefined;
    const program = new Command();
    program.addCommand(queueCommand({
      lifecycleDeps: {} as never,
      deliveryVerify: { timeoutMs: 0 },
      clientFactory: () => new DaemonClient(endpoint ?? "http://queue.invalid", endpoint ? { fetchImpl: networkFetch, timeoutMs: 1500 } : { fetchImpl, timeoutMs: 40 }),
    }));
    const code = await runProgram(program, ["node", "rig", "queue", ...args, ...(json ? ["--json"] : [])], {
      out: (line) => stdout.push(line), err: (line) => stderr.push(line), exit: () => {},
    });
    if (json) expect(stdout).toHaveLength(1); // no pre-request receipt on machine stdout
    return { code: process.exitCode ?? code, data: json ? JSON.parse(stdout[0]!) : undefined, stdout: [...stdout], stderr: [...stderr] };
  }
  return {
    db, repo, requests, pending, run, app,
    networkEndpoint: (url: string, fetchImpl?: typeof fetch) => { endpoint = url; networkFetch = fetchImpl; },
    delayNext: (gate: Promise<void>) => { beforeNextRequest = gate; },
    corruptNext: () => { corruptNextResponse = true; },
    rows: () => db.prepare("SELECT qitem_id, state, body, handed_off_from FROM queue_items ORDER BY rowid").all() as Array<{ qitem_id: string; state: string; body: string; handed_off_from: string | null }>,
  };
}

const createArgs = ["create", "--destination", "reader@fixture", "--body", BODY, "--summary", "Retain assignment"];

/** This fixture daemon's own host id. */
const FIXTURE_HOST = "host-fixture";
/** The env a request from a client on this machine carries through the daemon's node server. */
const LOOPBACK_PEER = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };

describe("queue unknown-write reconciliation", () => {
  let h: ReturnType<typeof harness>;
  beforeEach(() => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "writer@fixture");
    setSelfHostId(FIXTURE_HOST);
    h = harness();
  });
  afterEach(async () => {
    setSelfHostId(null);
    await Promise.all(h.pending);
    await new Promise<void>((resolve) => setImmediate(resolve));
    h.db.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.exitCode = undefined;
  });

  it("emits the create ID before sending; a negative read before late commit does not require a new ID", async () => {
    const gate = deferred();
    h.delayNext(gate.promise);
    try {
      const first = await h.run(createArgs);
      expect(first.code).not.toBe(0);
      expect(h.rows()).toEqual([]); // request accepted but not yet transacted
      const id = h.requests[0]!.body.qitemId;
      // Use the offered recovery ID, if any. The old CLI offered none, so an
      // ordinary retry after this negative read reproduces two owed rows.
      if (typeof id === "string") expect(h.repo.getById(id)).toBeNull();
      const retry = await h.run([...createArgs, ...(typeof id === "string" ? ["--id", id] : []), "--no-nudge"]);
      expect(retry.code).toBe(0);
      gate.resolve();
      await Promise.all(h.pending);
      expect(h.rows()).toHaveLength(1);
      expect(typeof id).toBe("string");
      expect(h.requests[0]!.stderr.join("\n")).toContain(String(id));
      expect(JSON.stringify(first.data)).toContain(String(id));
      expect(JSON.stringify(first.data)).toContain("--id");
      expect(h.rows()).toEqual([{ qitem_id: id, state: "pending", body: BODY, handed_off_from: null }]);
    } finally { gate.resolve(); }
  });

  it("returns the committed create while its wake is held; same-ID retry adds no wake", async () => {
    const wake = deferred();
    const send = vi.fn(async () => { await wake.promise; return { ok: true, verified: true }; });
    h.repo.attachTransport({ send });
    try {
      const first = await h.run([...createArgs, "--id", "qitem-explicit"]);
      expect(first.code).toBe(0);
      expect(h.rows()).toHaveLength(1); // receipt precedes wake completion
      expect(send).toHaveBeenCalledTimes(1);
      const retry = await h.run([...createArgs, "--id", "qitem-explicit"]);
      expect(retry.code).toBe(0);
      expect(retry.data.body).toBe(BODY);
      expect(retry.data.qitemId).toBe("qitem-explicit");
      expect(send).toHaveBeenCalledTimes(1); // PK absorb does not repeat delivery
    } finally { wake.resolve(); }
    await Promise.all(h.pending);
    expect(h.rows()).toHaveLength(1);
  });

  it.each(["create", "handoff", "handoff-and-complete"])("%s returns an HTTP persistence receipt while wake delivery is held", async (verb) => {
    if (verb !== "create") {
      await h.repo.create({ qitemId: "qitem-source", sourceSession: "origin@fixture", destinationSession: "writer@fixture", body: BODY, nudge: false });
      h.repo.claim({ qitemId: "qitem-source", destinationSession: "writer@fixture" });
    }
    const wake = deferred();
    let released = false;
    const send = vi.fn(async () => { await wake.promise; return { ok: true, verified: true }; });
    h.repo.attachTransport({ send });
    const requests: Promise<void>[] = [];
    const server = createServer((req, res) => {
      const request = (async () => {
        let body = "";
        for await (const chunk of req) body += chunk;
        const response = await h.app.request(`http://queue.invalid${req.url}`, {
          method: req.method, headers: req.headers as Record<string, string>, body,
        }, { incoming: req });
        res.writeHead(response.status, { "content-type": "application/json" });
        res.end(await response.text());
      })();
      requests.push(request);
      void request.catch((err) => res.destroy(err));
    });
    let recipientId: string | undefined;
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing fixture address");
      h.networkEndpoint(`http://127.0.0.1:${address.port}`);
      const receipt = await h.run(verb === "create" ? [...createArgs, "--id", "qitem-http"]
        : [verb, "qitem-source", "--to", "reader@fixture", "--summary", "Retain assignment"]);
      expect(receipt.code).toBe(0); // actual HTTP response, before the client's deadline
      expect(released).toBe(false);
      expect(send).toHaveBeenCalledTimes(1);
      const row = h.rows().find((r) => verb === "create" ? r.qitem_id === "qitem-http" : r.handed_off_from === "qitem-source")!;
      recipientId = row.qitem_id;
      expect(row).toMatchObject({ body: BODY, state: "pending" });
      expect(JSON.stringify(receipt.data)).toContain(recipientId);
      expect(h.repo.getById(recipientId)?.lastNudgeResult).toBeNull();
      expect(h.db.prepare("SELECT delivery_state, audit_pointer FROM outbox_entries WHERE outbox_id = ?").get(`wake-intent-${recipientId}`))
        .toEqual({ delivery_state: "sending", audit_pointer: recipientId });
      if (verb !== "create") expect(h.repo.getById("qitem-source")?.state).toBe(verb === "handoff" ? "handed-off" : "done");
    } finally {
      released = true;
      wake.resolve();
      await Promise.all(requests);
      // Delivery can finish after the response; keep the fixture DB open for it.
      const deliveredId = recipientId ?? h.rows().find((r) => r.qitem_id !== "qitem-source")?.qitem_id;
      if (deliveredId) await vi.waitFor(() => expect(h.repo.getById(deliveredId)?.lastNudgeResult).toBe("verified"));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("reads a create back by its ID when its response is unreadable, and reports the full stored body", async () => {
    h.corruptNext();
    const first = await h.run([...createArgs, "--no-nudge"]);
    expect(first.code).toBe(0);
    const id = h.rows()[0]!.qitem_id;
    expect(first.stderr.join("\n")).toContain(`An equal create from this sender is there: row ${id}`);
    expect(JSON.stringify(first.data)).toContain(id);
    expect(first.data.body).toBe(BODY);
    expect(h.rows()).toHaveLength(1);
    expect(h.requests.filter((r) => r.path === "/api/queue/create")).toHaveLength(1);
  });

  it("does not conflate intentional new creates with equal content; retry must reuse --id", async () => {
    const first = await h.run([...createArgs, "--no-nudge"]);
    const second = await h.run([...createArgs, "--no-nudge"]);
    expect(first.code).toBe(0);
    expect(second.code).toBe(0);
    expect(first.data.qitemId).not.toBe(second.data.qitemId);
    expect(h.rows()).toHaveLength(2);
  });

  it("keeps same-ID/same-body retries successful and unchanged, without another event or wake", async () => {
    const send = vi.fn(async () => ({ ok: true, verified: true }));
    h.repo.attachTransport({ send });
    const first = await h.run([...createArgs, "--id", "qitem-same-body"]);
    const transitions = h.db.prepare("SELECT * FROM queue_transitions").all();
    const events = h.db.prepare("SELECT * FROM events").all();
    const retry = await h.run([...createArgs, "--id", "qitem-same-body"]);
    expect(retry.code).toBe(0);
    expect(retry.data).toEqual({ ...first.data,
      lastNudgeAttempt: retry.data.lastNudgeAttempt, lastNudgeResult: retry.data.lastNudgeResult,
      lastNudgeWireResult: retry.data.lastNudgeWireResult,
    }); // delivery may settle between persistence receipts
    expect(retry.data.createWarning).toBeUndefined();
    expect(retry.stderr.join("\n")).not.toContain("not saved");
    expect(h.rows()).toHaveLength(1);
    expect(h.db.prepare("SELECT * FROM queue_transitions").all()).toEqual(transitions);
    expect(h.db.prepare("SELECT * FROM events").all()).toEqual(events);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    { json: true, verify: false }, { json: false, verify: false },
    { json: true, verify: true }, { json: false, verify: true },
  ])("warns that a changed body was not saved (json=$json, verify=$verify)", async ({ json, verify }) => {
    const send = vi.fn(async () => ({ ok: true, verified: true }));
    h.repo.attachTransport({ send });
    const first = await h.run([...createArgs, "--id", "qitem-body-conflict"]);
    const before = {
      rows: h.db.prepare("SELECT * FROM queue_items").all(),
      transitions: h.db.prepare("SELECT * FROM queue_transitions").all(),
      events: h.db.prepare("SELECT * FROM events").all(),
    };
    // Difference is beyond the preview, including a final newline. Compare the
    // full body, not a truncated or whitespace-normalized rendering.
    const retry = await h.run([
      "create", "--destination", "reader@fixture", "--body", BODY + "changed tail\n",
      "--summary", "Retain assignment", "--id", "qitem-body-conflict", ...(verify ? ["--verify"] : []),
    ], json);
    expect(retry.code).toBe(0); // additive warning; existing retry callers keep success
    const returned = json ? retry.data : JSON.parse(retry.stdout.join("\n"));
    expect(returned.qitemId).toBe(first.data.qitemId);
    expect(returned.body).toBe(BODY);
    expect(returned.createWarning?.code).toBe("qitem_body_not_saved");
    expect(returned.createWarning?.message).toContain("not saved");
    expect(retry.stderr.join("\n")).toContain("not saved");
    if (verify) {
      // These fields refer to the returned original row, never to the rejected body.
      // An agent destination reports the original row's wake result, not a human receipt.
      expect(returned.persisted).toBe(true);
      expect(returned.delivery).toMatchObject({ receiptSource: "terminal", destinationKind: "agent", outcome: "verified", wakeResult: "verified" });
      expect(returned.delivery).not.toHaveProperty("humanReadership");
    }
    expect(h.db.prepare("SELECT * FROM queue_items").all()).toEqual(before.rows);
    expect(h.db.prepare("SELECT * FROM queue_transitions").all()).toEqual(before.transitions);
    expect(h.db.prepare("SELECT * FROM events").all()).toEqual(before.events);
    expect(send).toHaveBeenCalledTimes(1);
    expect(h.repo.getById(first.data.qitemId)).not.toHaveProperty("createWarning");
  });

  // Review-R2's #410 pre-header-loss discriminator, retained as a real HTTP
  // control: the server commits the row, then closes without response headers.
  // The CLI reads the row back once by its ID: found, the create committed; a
  // read-back that's lost too leaves it unknown, with the --id retry.
  it.each([
    [true, "answers"], [false, "answers"], [true, "is lost too"], [false, "is lost too"],
  ] as const)("a committed create that loses headers is read back once (json=%s; the read-back %s)", async (json, readBack) => {
    let received = 0;
    // #3269: the read-back reads this daemon's host id, then this sender's item by its id, then (a local row whose
    // sender wasn't recorded) the row by its id. "Lost too" loses every read-back request before the retry.
    let retrying = false;
    const server = createServer(async (req, res) => {
      received++;
      let body = "";
      for await (const chunk of req) body += chunk;
      const response = await h.app.request(`http://queue.invalid${req.url}`, {
        method: req.method, headers: req.headers as Record<string, string>, ...(body ? { body } : {}),
      }, { incoming: req });
      if (received === 1 || (readBack === "is lost too" && !retrying)) res.destroy();
      else { res.writeHead(response.status, { "content-type": "application/json" }); res.end(await response.text()); }
    });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing fixture address");
      h.networkEndpoint(`http://127.0.0.1:${address.port}`);
      const first = await h.run([...createArgs, "--no-nudge"], json);
      // The create, then its read-back.
      expect(received).toBeGreaterThanOrEqual(2);
      expect(h.rows()).toHaveLength(1);
      const id = h.rows()[0]!.qitem_id;
      expect(h.rows()[0]!.body).toBe(BODY);
      expect(first.stderr.join("\n")).toContain(id);
      if (readBack === "answers") {
        expect(first.code).toBe(0);
        expect(first.stderr.join("\n")).toContain("An equal create from this sender is there");
        if (json) expect(JSON.stringify(first.data)).toContain(id);
        return;
      }
      expect(first.code).toBe(1);
      const rendered = json ? JSON.stringify(first.data) : first.stderr.join("\n");
      expect(rendered).toContain("--id");
      retrying = true;
      const beforeRetry = received;
      const retry = await h.run([...createArgs, "--id", id, "--no-nudge"]);
      expect(retry.code).toBe(0);
      expect(received).toBe(beforeRetry + 1);
      expect(h.rows()).toHaveLength(1);
      expect(rendered).not.toContain("The command was not delivered.");
      if (json) expect(first.data.error.consequence).toContain("UNKNOWN");
      else expect(first.stdout).toEqual([]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each([true, false])("keeps daemon-down create actionable and reconcilable (json=%s)", async (json) => {
    // Exercise the client's connection-refused mapping, independently of CI's network/event-loop latency.
    // The native closed-port attempt could reach the request deadline first and correctly report a slow daemon.
    const refused = new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
    h.networkEndpoint("http://127.0.0.1:12345", async () => { throw refused; });
    const first = await h.run([...createArgs, "--no-nudge"], json);
    expect(first.code).toBe(1);
    expect(h.rows()).toEqual([]);
    const rendered = json ? JSON.stringify(first.data) : first.stderr.join("\n");
    expect(rendered).toContain("Cannot connect");
    expect(rendered).toContain("--id");
    expect(rendered).toContain("UNKNOWN");
    const action = json ? first.data.error.action : rendered;
    expect(action).toContain("rig daemon status");
    expect(action).toContain("rig daemon start");
    expect(action).toContain("before any retry");
  });

  it.each(["handoff", "handoff-and-complete"])("%s preserves the source and exactly one successor through delayed wake and retry", async (verb) => {
    await h.repo.create({ qitemId: "qitem-source", sourceSession: "origin@fixture", destinationSession: "writer@fixture", body: BODY, nudge: false });
    await h.repo.claim({ qitemId: "qitem-source", destinationSession: "writer@fixture" });
    const wake = deferred();
    const send = vi.fn(async () => { await wake.promise; return { ok: true, verified: true }; });
    h.repo.attachTransport({ send });
    const args = [verb, "qitem-source", "--to", "reader@fixture", "--summary", "Retain assignment"];
    try {
      const first = await h.run(args);
      expect(first.code).toBe(0);
      expect(h.rows()).toHaveLength(2);
      const [source, successor] = h.rows();
      expect(source).toMatchObject({ qitem_id: "qitem-source", body: BODY, state: verb === "handoff" ? "handed-off" : "done" });
      expect(successor).toMatchObject({ body: BODY, state: "pending", handed_off_from: "qitem-source" });
      expect(h.db.prepare("SELECT COUNT(*) n FROM outbox_entries").get()).toEqual({ n: 1 });
      const retry = await h.run(args);
      expect(retry.code).not.toBe(0);
      expect(retry.data.error).toBe("qitem_already_terminal");
      expect(h.rows()).toHaveLength(2);
      expect(send).toHaveBeenCalledTimes(1);
    } finally { wake.resolve(); }
  });

  it.each(["handoff", "handoff-and-complete"])("%s leaves the source owned before a late commit and absorbs no second successor", async (verb) => {
    await h.repo.create({ qitemId: "qitem-source", sourceSession: "origin@fixture", destinationSession: "writer@fixture", body: BODY, nudge: false });
    await h.repo.claim({ qitemId: "qitem-source", destinationSession: "writer@fixture" });
    const gate = deferred();
    h.delayNext(gate.promise);
    const args = [verb, "qitem-source", "--to", "reader@fixture", "--summary", "Retain assignment", "--no-nudge"];
    try {
      expect((await h.run(args)).code).not.toBe(0);
      expect(h.rows()).toEqual([{ qitem_id: "qitem-source", state: "in-progress", body: BODY, handed_off_from: null }]);
      expect((await h.run(args)).code).toBe(0);
      gate.resolve();
      const [late] = await Promise.all(h.pending);
      expect(late!.status).toBe(409);
      expect(h.rows()).toHaveLength(2);
      expect(h.rows()[0]).toMatchObject({ body: BODY, state: verb === "handoff" ? "handed-off" : "done" });
      expect(h.rows()[1]).toMatchObject({ body: BODY, state: "pending", handed_off_from: "qitem-source" });
    } finally { gate.resolve(); }
  });
});
