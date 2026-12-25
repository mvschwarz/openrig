import { execFileSync } from "node:child_process";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import type { AddressInfo } from "node:net";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { queueCommand, type QueueDeps } from "../src/commands/queue.js";
import { DaemonClient, DaemonConnectionError } from "../src/client.js";
import { migrate } from "../../daemon/src/db/migrate.js";
import { ALL_MIGRATIONS } from "../../daemon/src/db/all-migrations.js";
import { EventBus } from "../../daemon/src/domain/event-bus.js";
import { QueueRepository } from "../../daemon/src/domain/queue-repository.js";
import { queueRoutes } from "../../daemon/src/routes/queue.js";
import { allowFetchTarget } from "./fetch-guard.js";

vi.mock("../src/daemon-lifecycle.js", async () => ({
  ...await vi.importActual("../src/daemon-lifecycle.js"),
  getDaemonStatus: vi.fn(async () => ({ state: "running", healthy: true, port: 0 })),
}));

// rig queue wait: waits for new work addressed to the seat, prints it and exits, so a background task's exit wakes the
// session that started it. It goes through the daemon's real wait route here, against an in-memory queue.
const SEAT = "dev-impl@team";
let db: Database.Database;
let bus: EventBus;
let repo: QueueRepository;
let server: ReturnType<typeof serve>;
let url: string;
let output: string[];

beforeAll(async () => {
  const app = new Hono<any>();
  app.use("*", async (c, next) => { c.set("queueRepo", repo); c.set("eventBus", bus); await next(); });
  app.route("/api/queue", queueRoutes());
  server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => { server.close(() => resolve()); });
});
beforeEach(() => {
  // Windows can assign this fixture a dynamic port below 32768.
  allowFetchTarget(url);
  db = new Database(":memory:");
  migrate(db, ALL_MIGRATIONS);
  bus = new EventBus(db);
  repo = new QueueRepository(db, bus, { validateRig: () => true });
  vi.stubEnv("OPENRIG_SESSION_NAME", SEAT);
  output = [];
  vi.spyOn(console, "log").mockImplementation((...v) => { output.push(v.join(" ")); });
  vi.spyOn(console, "error").mockImplementation((...v) => { output.push(v.join(" ")); });
  process.exitCode = undefined;
});
afterEach(() => { process.exitCode = undefined; vi.unstubAllEnvs(); vi.restoreAllMocks(); db.close(); });

const create = (summary: string, destinationSession = SEAT) =>
  repo.create({ sourceSession: "lead@team", destinationSession, body: `${summary}.`, summary, nudge: false });
const run = async (args: string[], client: unknown = new DaemonClient(url, { sessionName: SEAT })) => {
  const deps = { lifecycleDeps: {}, clientFactory: () => client } as unknown as QueueDeps;
  await queueCommand(deps).parseAsync(["node", "rig", "wait", ...args]);
  return { code: process.exitCode ?? 0, output: output.join("\n") };
};

describe("rig queue wait", () => {
  it("prints work already waiting for this seat at once, with the cursor for the next wait", async () => {
    const row = await create("Fix the login page");
    await create("not mine", "someone-else@team");
    const result = await run(["--json"]);
    expect(result.code).toBe(0);
    const body = JSON.parse(result.output) as { seat: string; items: Array<{ qitemId: string }>; cursor: number; outcome: string };
    expect(body).toMatchObject({ seat: SEAT, outcome: "work" });
    expect(body.items.map((item) => item.qitemId)).toEqual([row.qitemId]);
    expect(body.cursor).toBeGreaterThan(0);
  });

  it("in plain text, names the work, how to claim it and the next wait", async () => {
    const row = await create("Fix the login page");
    const result = await run([]);
    expect(result.code).toBe(0);
    expect(result.output).toContain(`New work for ${SEAT}:`);
    expect(result.output).toContain(`${row.qitemId}  from lead@team  Fix the login page`);
    // The next wait watches the work it printed, so a task taken now and closed somewhere else ends it.
    expect(result.output).toMatch(new RegExp(`rig queue claim <qitemId>\\. Next wait: rig queue wait --claimed ${row.qitemId} --since \\d+`));
  });

  it("with --since, waits for work that arrives after it and exits when it lands", async () => {
    await create("already seen");
    const first = JSON.parse((await run(["--json"])).output) as { cursor: number };
    output = [];
    setTimeout(() => void create("arrived during the wait"), 100);
    const started = Date.now();
    const result = await run(["--since", String(first.cursor), "--timeout", "20", "--json"]);
    expect(Date.now() - started).toBeLessThan(10_000);
    const body = JSON.parse(result.output) as { items: Array<{ summary: string }>; cursor: number; outcome: string };
    expect(body.outcome).toBe("work");
    expect(body.items.map((item) => item.summary)).toEqual(["arrived during the wait"]);
    expect(body.cursor).toBeGreaterThan(first.cursor);
  });

  it("with --seat, both next-wait commands name that seat, not the one the environment names", async () => {
    const row = await create("Review the patch", "review@team");
    const found = await run(["--seat", "review@team"]);
    expect(found.output).toContain(`${row.qitemId}  from lead@team  Review the patch`);
    expect(found.output).toMatch(new RegExp(`Next wait: rig queue wait --seat review@team --claimed ${row.qitemId} --since \\d+`));
    // A claim takes its claimant from OPENRIG_SESSION_NAME, so the printed claim names the seat there.
    if (process.platform !== "win32") expect(found.output).toContain("Claim what you take: OPENRIG_SESSION_NAME=review@team rig queue claim <qitemId>.");
    output = [];
    const cursor = /--since (\d+)/.exec(found.output)![1]!;
    const none = await run(["--seat", "review@team", "--since", cursor, "--timeout", "0"]);
    expect(none.output).toMatch(/Nothing new for review@team\. Next wait: rig queue wait --seat review@team --since \d+/);
  });

  it.runIf(process.platform === "win32")("with --seat, prints a claim that Windows PowerShell runs as that seat", async () => {
    await create("Review the patch", "review@team");
    const found = await run(["--seat", "review@team"]);
    const claim = /Claim what you take: (.+)\. Next wait: /.exec(found.output)![1]!.replace("<qitemId>", "qitem-1");
    const script = [
      "function rig { ConvertTo-Json -Compress -InputObject (@($env:OPENRIG_SESSION_NAME) + $args) }",
      "$env:OPENRIG_SESSION_NAME = 'dev-impl@team'",
      claim,
      "$env:OPENRIG_SESSION_NAME",
    ].join("\n");
    const lines = execFileSync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"),
    ], { encoding: "utf8", timeout: 15000 }).trim().split(/\r?\n/);
    expect(JSON.parse(lines[0]!)).toEqual(["review@team", "queue", "claim", "qitem-1"]);
    expect(lines[1]).toBe("dev-impl@team");
  });

  it("at --timeout, says nothing new arrived and exits cleanly", async () => {
    const result = await run(["--timeout", "1"]);
    expect(result.code).toBe(0);
    expect(result.output).toMatch(new RegExp(`Nothing new for ${SEAT}\\. Next wait: rig queue wait --since \\d+`));
  });

  it("carries the cursor from one daemon wait to the next and never asks for more than 20 seconds at a time", async () => {
    const calls: string[] = [];
    const answers = [
      { status: 200, data: { items: [], cursor: 7, outcome: "timeout" } },
      { status: 200, data: { items: [{ qitemId: "qitem-1", sourceSession: "lead@team", summary: "later" }], cursor: 9, outcome: "work" } },
    ];
    // Between daemon waits it reads the tasks this seat took (none here).
    const client = { get: async (path: string) => {
      if (path.startsWith("/api/queue/list")) return { status: 200, data: [] };
      calls.push(path); return answers.shift();
    } };
    const result = await run(["--json"], client);
    expect(result.code).toBe(0);
    expect(calls).toHaveLength(2);
    const [firstCall, secondCall] = calls.map((path) => new URL(path, "http://x").searchParams);
    expect(firstCall.get("since")).toBeNull();
    expect(secondCall.get("since")).toBe("7");
    expect(Number(firstCall.get("waitSeconds"))).toBe(20);
    expect(JSON.parse(result.output)).toMatchObject({ cursor: 9, outcome: "work", items: [{ qitemId: "qitem-1" }] });
  });

  it.each([
    [["--since", "abc"], /--since takes the cursor/],
    [["--since", "-1"], /--since takes the cursor/],
    [["--timeout", "soon"], /--timeout takes a number of seconds/],
  ])("refuses a malformed option (%j) without calling the daemon", async (args, message) => {
    const get = vi.fn();
    const result = await run(args, { get });
    expect(result.code).toBe(1);
    expect(result.output).toMatch(message);
    expect(get).not.toHaveBeenCalled();
  });

  it("a daemon refusal is printed and fails the command", async () => {
    const result = await run(["--json"], { get: async () => ({ status: 400, data: { error: "seat_required", message: "seat is required" } }) });
    expect(result.code).toBe(1);
    expect(result.output).toContain("seat_required");
  });
});

// A question this seat took (claimed, so in progress) can be closed by someone else: a person can answer it in Studio. No
// pending task arrives then, so a wait for new work alone never ends on it. With --claimed, the wait also ends when
// someone else closes one of the named tasks, and says who.
describe("rig queue wait --claimed", () => {
  const taken = async (summary: string) => {
    const row = await create(summary);
    repo.claim({ qitemId: row.qitemId, destinationSession: SEAT });
    return row.qitemId;
  };
  const closeAs = (qitemId: string, actorSession: string) =>
    repo.update({ qitemId, actorSession, state: "done", closureReason: "no-follow-on", resolution: "B" } as never);
  const recording = () => {
    const client = new DaemonClient(url, { sessionName: SEAT });
    const paths: string[] = [];
    const get = client.get.bind(client);
    client.get = ((path: string, options?: unknown) => { paths.push(path); return get(path, options as never); }) as typeof client.get;
    return { client, paths };
  };

  it("a task someone else closed before the wait started ends it at once, naming who, before any wait for new work", async () => {
    const answered = await taken("Which font?");
    const open = await taken("Which color?");
    closeAs(answered, "owner@external");
    const { client, paths } = recording();
    const result = await run(["--claimed", open, answered, "--json"], client);
    expect(result.code).toBe(0);
    const body = JSON.parse(result.output) as { outcome: string; closed: Array<Record<string, unknown>>; claimed: string[]; items: unknown[] };
    expect(body).toMatchObject({ outcome: "closed", items: [], claimed: [open] });
    expect(body.closed).toEqual([{ qitemId: answered, state: "done", closedBy: "owner@external", closedAt: expect.any(String) }]);
    expect(paths.some((path) => path.startsWith("/api/queue/wait"))).toBe(false);
  });

  it("in plain text, says who closed it, to read it before saying anything, and the next wait without it", async () => {
    const answered = await taken("Which font?");
    const open = await taken("Which color?");
    closeAs(answered, "owner@external");
    const result = await run(["--claimed", answered, open]);
    expect(result.code).toBe(0);
    expect(result.output).toMatch(new RegExp(`^${answered} was closed \\(done\\) by owner@external at \\S+\\. Read it before you say `
      + `anything about it or ask again: rig queue show ${answered} --full$`, "m"));
    expect(result.output).toMatch(new RegExp(`^Next wait: rig queue wait --claimed ${open}$`, "m"));
  });

  it("work already pending at startup is printed at once, and the next wait watches it with the tasks named", async () => {
    const open = await taken("Which color?");
    const waiting = await create("A new question");
    const result = await run(["--claimed", open, "--json"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({ outcome: "work", items: [{ qitemId: waiting.qitemId }], claimed: [open, waiting.qitemId] });
  });

  it("new work arriving while tasks are watched ends the wait as work", async () => {
    const open = await taken("Which color?");
    const first = JSON.parse((await run(["--timeout", "0", "--json"])).output) as { cursor: number };
    output = [];
    setTimeout(() => void create("arrived during the wait"), 100);
    const started = Date.now();
    const result = await run(["--claimed", open, "--since", String(first.cursor), "--timeout", "20", "--json"]);
    expect(Date.now() - started).toBeLessThan(10_000);
    const body = JSON.parse(result.output) as { outcome: string; items: Array<{ summary: string; qitemId: string }>; claimed: string[] };
    expect(body.outcome).toBe("work");
    expect(body.items.map((item) => item.summary)).toEqual(["arrived during the wait"]);
    expect(body.claimed).toEqual([open, body.items[0]!.qitemId]);
  });

  it("a task this seat closed itself drops off without a wake, and a blocked task is still watched", async () => {
    const mine = await taken("Closed here");
    const parked = await taken("Waiting on a request");
    const request = await create("The request", "someone-else@team");
    closeAs(mine, SEAT);
    repo.update({ qitemId: parked, actorSession: SEAT, state: "blocked", blockedOn: request.qitemId } as never);
    const result = await run(["--claimed", mine, parked, "--timeout", "0", "--json"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({ outcome: "timeout", items: [], claimed: [parked] });
  });

  it("reads the tasks again after each wait for new work, which is at most 20 seconds while tasks are watched", async () => {
    const paths: string[] = [];
    const reads = [
      { status: 200, data: { qitemId: "qitem-1", state: "in-progress" } },
      { status: 200, data: { qitemId: "qitem-1", state: "done",
        closingTransition: { state: "done", actorSession: "owner@external", ts: "2026-01-01T12:00:00.000Z" } } },
    ];
    const client = { get: async (path: string) => {
      paths.push(path);
      if (path.startsWith("/api/queue/list")) return { status: 200, data: [] };
      return path.startsWith("/api/queue/wait") ? { status: 200, data: { items: [], cursor: 7, outcome: "timeout" } } : reads.shift();
    } };
    const result = await run(["--claimed", "qitem-1", "--json"], client);
    expect(result.code).toBe(0);
    expect(paths.map((path) => path.split("?")[0]).filter((path) => path !== "/api/queue/list"))
      .toEqual(["/api/queue/qitem-1", "/api/queue/wait", "/api/queue/qitem-1"]);
    expect(Number(new URL(paths.find((path) => path.startsWith("/api/queue/wait"))!, "http://x").searchParams.get("waitSeconds"))).toBe(20);
    expect(JSON.parse(result.output)).toMatchObject({ outcome: "closed", cursor: 7, claimed: [],
      closed: [{ qitemId: "qitem-1", state: "done", closedBy: "owner@external", closedAt: "2026-01-01T12:00:00.000Z" }] });
  });

  it.each([
    [500, { error: "internal" }, 2],
    [404, { error: "qitem_not_found" }, 1],
  ])("a failed read of a watched task (%i) ends the wait with the error, never as a close", async (status, data, code) => {
    const paths: string[] = [];
    const result = await run(["--claimed", "qitem-1"], { get: async (path: string) => {
      paths.push(path.split("?")[0]!);
      return path.startsWith("/api/queue/list") ? { status: 200, data: [] } : { status, data };
    } });
    expect(result.code).toBe(code);
    expect(result.output).toContain(data.error);
    expect(result.output).not.toMatch(/was closed|"closed"/);
    expect(paths).toEqual(["/api/queue/list", "/api/queue/list", "/api/queue/qitem-1"]);
  });

  it("a failed read of the address's tasks ends the wait with the error before any wait for new work", async () => {
    const paths: string[] = [];
    const result = await run([], { get: async (path: string) => { paths.push(path.split("?")[0]!); return { status: 500, data: { error: "internal" } }; } });
    expect(result.code).toBe(2);
    expect(result.output).toContain("internal");
    expect(paths).toEqual(["/api/queue/list"]);
  });

  // A request this seat sent is answered by the seat it went to closing it: the wait that names it ends on that close.
  it("a request this seat sent, closed by the seat it went to, ends the wait naming that seat", async () => {
    const sent = await repo.create({ sourceSession: SEAT, destinationSession: "advisor-lead@team", body: "Catch me up.", summary: "Catch me up", nudge: false });
    repo.claim({ qitemId: sent.qitemId, destinationSession: "advisor-lead@team" });
    closeAs(sent.qitemId, "advisor-lead@team");
    const body = JSON.parse((await run(["--claimed", sent.qitemId, "--json"])).output);
    expect(body).toMatchObject({ outcome: "closed", closed: [{ qitemId: sent.qitemId, state: "done", closedBy: "advisor-lead@team" }] });
  });

  // The documented flow: a wait runs, the openrig plugin's hooks bring a task the conversation claims, and the person answers it in
  // Studio while the wait still runs. The running wait, which never named it, ends on that answer.
  it("a task claimed while the wait runs and answered before it ends is reported, though the wait never named it", async () => {
    // Claimed before the wait's daemon read (as a hook-brought task can be), then answered during that daemon wait.
    const { client } = recording();
    const get = client.get.bind(client);
    let id: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    client.get = (async (path: string, options?: unknown) => {
      if (path.startsWith("/api/queue/wait") && !id) {
        id = await taken("Claimed while the wait runs");
        const qitemId = id;
        timer = setTimeout(() => closeAs(qitemId, "owner@external"), 200);
      }
      return get(path, options as never);
    }) as typeof client.get;
    const started = Date.now();
    const result = await run(["--timeout", "2", "--json"], client);
    if (timer) clearTimeout(timer);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(repo.getById(id!)?.state).toBe("done");
    expect(JSON.parse(result.output)).toMatchObject({ outcome: "closed", closed: [{ qitemId: id, closedBy: "owner@external" }] });
  });

  // A close the last wait reported (it ended on it) isn't reported again by the next wait, which wasn't told about it.
  it("a task closed by someone else before the wait started, and not named, isn't reported again", async () => {
    const answered = await taken("Answered before this wait");
    closeAs(answered, "owner@external");
    const waiting = await create("A new question");
    const body = JSON.parse((await run(["--json"])).output);
    expect(body).toMatchObject({ outcome: "work", items: [{ qitemId: waiting.qitemId }] });
    expect(body.closed).toBeUndefined();
  });

  it("a watched task's read that never reaches the daemon fails the command, never as a close", async () => {
    const client = { get: async () => { throw new DaemonConnectionError("connect ECONNREFUSED 127.0.0.1:7433", "ECONNREFUSED"); } };
    await expect(run(["--claimed", "qitem-1"], client)).rejects.toThrow(DaemonConnectionError);
    expect(output.join("\n")).toContain("queue transport failure");
    expect(output.join("\n")).not.toMatch(/was closed|"closed"/);
  });
});
