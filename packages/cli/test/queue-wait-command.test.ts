import { execFileSync } from "node:child_process";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import type { AddressInfo } from "node:net";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { queueCommand, type QueueDeps } from "../src/commands/queue.js";
import { DaemonClient } from "../src/client.js";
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
    expect(result.output).toMatch(/rig queue claim <qitemId>\. Next wait: rig queue wait --since \d+/);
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
    expect(found.output).toMatch(/Next wait: rig queue wait --seat review@team --since \d+/);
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

  it("carries the cursor from one daemon wait to the next and never asks for more than 45 seconds at a time", async () => {
    const calls: string[] = [];
    const answers = [
      { status: 200, data: { items: [], cursor: 7, outcome: "timeout" } },
      { status: 200, data: { items: [{ qitemId: "qitem-1", sourceSession: "lead@team", summary: "later" }], cursor: 9, outcome: "work" } },
    ];
    const client = { get: async (path: string) => { calls.push(path); return answers.shift(); } };
    const result = await run(["--json"], client);
    expect(result.code).toBe(0);
    expect(calls).toHaveLength(2);
    const [firstCall, secondCall] = calls.map((path) => new URL(path, "http://x").searchParams);
    expect(firstCall.get("since")).toBeNull();
    expect(secondCall.get("since")).toBe("7");
    expect(Number(firstCall.get("waitSeconds"))).toBe(45);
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
