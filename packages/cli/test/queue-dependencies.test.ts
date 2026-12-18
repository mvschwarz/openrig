import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import { EventBus } from "../../daemon/src/domain/event-bus.js";
import { QueueRepository } from "../../daemon/src/domain/queue-repository.js";
import { queueRoutes } from "../../daemon/src/routes/queue.js";
import { createFullTestDb } from "../../daemon/test/helpers/test-app.js";
import { queueCommand } from "../src/commands/queue.js";
import { allowFetchTarget } from "./fetch-guard.js";

it("reports recorded wait chains over HTTP without changing the SQLite queue", async () => {
  const db = createFullTestDb();
  const bus = new EventBus(db);
  const repo = new QueueRepository(db, bus, { validateRig: () => true });
  const app = new Hono<{ Variables: { queueRepo: QueueRepository } }>();
  app.get("/healthz", c => c.json({ status: "ok" }));
  app.use("*", async (c, next) => { c.set("queueRepo", repo); await next(); });
  app.route("/api/queue", queueRoutes());
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback TCP address");
  const url = `http://127.0.0.1:${address.port}`;
  allowFetchTarget(url);
  vi.stubEnv("OPENRIG_URL", url);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const run = async (...flags: string[]) => {
    log.mockClear();
    await queueCommand().parseAsync(["node", "rig", "dependencies", ...flags]);
    return log.mock.calls.map(args => args.join(" ")).join("\n");
  };
  const add = db.prepare(`INSERT INTO queue_items
    (qitem_id, ts_created, ts_updated, source_session, destination_session, state, blocked_on, body)
    VALUES (?, '2026-01-01', '2026-01-01', 'ops@rig', ?, ?, ?, 'fixture')`);
  const snapshot = () => db.prepare("SELECT * FROM queue_items ORDER BY qitem_id").all();
  try {
    expect(JSON.parse(await run("--json"))).toMatchObject({ inspected: 0, partial: false, groups: [] });
    add.run("owner", "owner@rig", "pending", null);
    add.run("intermediate", "middle@rig", "blocked", "owner");
    add.run("left", "left@rig", "blocked", "intermediate");
    add.run("right", "right@other", "blocked", "intermediate");
    add.run("loop-a", "left@rig", "blocked", "loop-b");
    add.run("loop-b", "right@other", "blocked", "loop-a");
    add.run("loop-follower", "middle@rig", "blocked", "loop-b");
    add.run("gate", "left@rig", "blocked", "external:approval");
    add.run("missing", "right@other", "blocked", "qitem-absent");
    add.run("remote", "right@other", "blocked", "host:far/qitem-remote");
    add.run("named", "right@other", "blocked", "legacy-name");
    add.run("closed", "right@other", "done", null);
    add.run("closed-waiter", "right@other", "blocked", "closed");
    add.run("no-reference", "right@other", "blocked", null);
    const before = snapshot();
    const json = await run("--json");
    const report = JSON.parse(json);
    expect(report).toMatchObject({ scope: "this-daemon", partial: false, inspected: 12 });
    expect(report.groups[0]).toMatchObject({
      root: { kind: "queue-item", ref: "owner", destinationSession: "owner@rig" },
      affected: [
        { qitemId: "intermediate", chain: ["intermediate", "owner"] },
        { qitemId: "left", chain: ["left", "intermediate", "owner"] },
        { qitemId: "right", chain: ["right", "intermediate", "owner"], destinationSession: "right@other" },
      ],
    });
    expect(report.groups.map((g: { root: unknown }) => g.root)).toEqual([
      { kind: "queue-item", ref: "owner", state: "pending", destinationSession: "owner@rig" },
      { kind: "gate", ref: "external:approval" },
      { kind: "cycle", ref: "loop-a", cycle: ["loop-a", "loop-b"] },
      { kind: "closed-item", ref: "closed", state: "done", destinationSession: "right@other" },
      { kind: "missing-item", ref: "qitem-absent" },
      { kind: "remote-unknown", ref: "host:far/qitem-remote" },
      { kind: "unrecorded", ref: "no-reference" },
      { kind: "unresolved", ref: "legacy-name" },
    ]);
    expect(report.groups[2].affected).toHaveLength(3);
    expect(await run("--json")).toBe(json);
    const text = await run();
    expect(text).toContain("queue-item: owner (owner@rig, pending) · 3 waiting");
    expect(text).toContain("right@other: right -> intermediate -> owner");
    expect(text).toContain("cycle: loop-a [loop-a -> loop-b -> loop-a]");
    expect(snapshot()).toEqual(before);

    const chainId = (prefix: string, n: number) => `${prefix}-${String(n).padStart(3, "0")}`;
    for (let i = 0; i <= 32; i++) {
      add.run(chainId("edge", i), "left@rig", "blocked", i < 32 ? chainId("edge", i + 1) : null);
      add.run(chainId("deep", i), "left@rig", "blocked", i < 32 ? chainId("deep", i + 1) : "qitem-beyond");
    }
    const limited = JSON.parse(await run("--json"));
    const group = (kind: string, ref: string) =>
      limited.groups.find((g: { root: { kind: string; ref: string } }) => g.root.kind === kind && g.root.ref === ref);
    expect(limited).toMatchObject({ partial: true, partialReasons: ["hop-limit"] });
    expect(group("unrecorded", "edge-032").affected).toHaveLength(33);
    expect(group("hop-limit", "deep-032").affected).toEqual([{
      qitemId: "deep-000", destinationSession: "left@rig",
      chain: Array.from({ length: 33 }, (_, i) => chainId("deep", i)),
    }]);
    expect(group("missing-item", "qitem-beyond").affected).toHaveLength(32);

    for (let i = 0; i < 201; i++) {
      const id = (n: number) => `bound-${String(n).padStart(3, "0")}`;
      add.run(id(i), "left@rig", "blocked", id(i + 1));
    }
    expect(JSON.parse(await run("--json"))).toMatchObject({
      partial: true, inspected: 200, partialReasons: ["waiting-item-limit", "hop-limit"],
    });
  } finally {
    log.mockRestore();
    vi.unstubAllEnvs();
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
  }
});
