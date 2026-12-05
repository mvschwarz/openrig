import { serve } from "@hono/node-server";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import { DaemonClient } from "../../cli/src/client.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { migrate } from "../src/db/migrate.js";
import { AppliedLaunchObservationStore } from "../src/domain/applied-launch-observation-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { archiveAgedTerminalTransitions } from "../src/domain/queue-retention.js";
import type { QueueTransition } from "../src/domain/queue-transition-log.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { queueRoutes } from "../src/routes/queue.js";
import { IDENTITY_PROVENANCE_HEADER, RELAY_HEADER } from "../src/routes/require-sender-identity.js";

it("records the managed CLI writer through a runtime switch, retirement and queue archiving", async () => {
  const db = new Database(":memory:");
  migrate(db, ALL_MIGRATIONS);
  const rigs = new RigRepository(db);
  const sessions = new SessionRegistry(db);
  const events = new EventBus(db);
  const repo = new QueueRepository(db, events);
  const rig = rigs.createRig("writer");
  const node = rigs.addNode(rig.id, "dev.impl", { runtime: "claude-code", cwd: "/fixture" });
  const seat = "dev-impl@writer";
  const registered = sessions.registerSession(node.id, seat);
  sessions.updateStatus(registered.id, "running");
  sessions.updateBinding(node.id, { tmuxSession: seat, tmuxPane: "%0" });
  const predecessor = sessions.currentOccupantTenure(node.id)!.generationUuid;
  const successor = "fixture-successor-generation";
  const launch = new AppliedLaunchObservationStore(db);
  expect(launch.recordGeneration(predecessor, { runtime: "claude-code", axis: "permission", state: "observed", value: "default" })).toBe(true);

  const app = new Hono();
  app.use("*", async (c, next) => {
    for (const [key, value] of Object.entries({ db, queueRepo: repo, eventBus: events, sessionRegistry: sessions })) {
      c.set(key as never, value as never);
    }
    await next();
  });
  app.get("/healthz", (c) => c.json({ selfHostId: "writer-host" }));
  app.route("/api/queue", queueRoutes());
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  try {
    await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture listener has no TCP address");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const client = (generation?: string) => {
      vi.stubEnv("OPENRIG_SESSION_NAME", seat);
      vi.stubEnv("OPENRIG_OCCUPANT_GENERATION", generation);
      const daemon = new DaemonClient(baseUrl);
      daemon.originSelfHostId = "writer-host";
      return daemon;
    };
    const create = async (daemon: DaemonClient, extra: object = {}) => {
      const result = await daemon.post<{ qitemId: string }>("/api/queue/create", {
        destinationSession: seat, body: "fixture", nudge: false, ...extra,
      });
      expect(result.status, JSON.stringify(result.data)).toBe(201);
      return result.data.qitemId;
    };
    const read = async (daemon: DaemonClient, id: string) => {
      const result = await daemon.get<QueueTransition[]>(`/api/queue/${id}/transitions`);
      expect(result.status).toBe(200);
      return result.data;
    };

    const original = client(predecessor);
    const id = await create(original, { sourceSession: "other@writer", writerRuntime: "terminal" });
    expect(await read(original, id)).toMatchObject([{ actorSession: seat, writerRuntime: "claude-code" }]);
    expect((await original.post(`/api/queue/${id}/claim`, {})).status).toBe(200);

    db.prepare(`INSERT INTO seat_runtime_switches
      (id, node_id, canonical_session, staging_session, predecessor_pane, predecessor_generation,
       successor_generation, from_runtime, to_runtime, phase, reason, plan_json, deadline_at)
      VALUES ('switch', ?, ?, 'staged', '%0', ?, ?, 'claude-code', 'codex', 'preparing', 'fixture', '{}', '2999-01-01')`)
      .run(node.id, seat, predecessor, successor);
    const incoming = client(successor);
    const staged = await incoming.post(`/api/queue/${id}/update`, { transitionNote: "too early" });
    expect(staged.data).toMatchObject({ code: "switch_not_committed" });
    expect((await original.post(`/api/queue/${id}/update`, { transitionNote: "during switch" })).status).toBe(200);

    // If the exact same generation has disagreeing sources, the write still goes ahead.
    expect(launch.recordGeneration(predecessor, { runtime: "codex", axis: "permission", state: "unknown", value: null })).toBe(true);
    const conflicted = await create(original);
    expect((await read(original, conflicted))[0]).not.toHaveProperty("writerRuntime");

    db.transaction(() => {
      db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(node.id);
      db.prepare("UPDATE seat_runtime_switches SET phase = 'finished', committed_at = '2026-01-01' WHERE id = 'switch'").run();
      launch.invalidateGeneration(predecessor);
    })();
    const late = await original.post(`/api/queue/${id}/update`, { transitionNote: "too late" });
    expect(late.data).toMatchObject({ code: "occupant_retired_by_switch" });
    expect((await incoming.post(`/api/queue/${id}/update`, { transitionNote: "after switch" })).status).toBe(200);

    const uncertain = client("unknown-generation");
    const uncertainId = await create(uncertain, { writerRuntime: "codex" });
    expect((await read(uncertain, uncertainId))[0]).not.toHaveProperty("writerRuntime");
    const unversioned = client();
    const unversionedId = await create(unversioned);
    expect((await read(unversioned, unversionedId))[0]).not.toHaveProperty("writerRuntime");
    const relay = await fetch(`${baseUrl}/api/queue/create`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-openrig-session": "original@remote@origin-host",
        [RELAY_HEADER]: "origin-host", [IDENTITY_PROVENANCE_HEADER]: "transport:v1", via: "origin-host",
        "x-openrig-occupant-generation": successor },
      body: JSON.stringify({ destinationSession: seat, body: "relayed", nudge: false, writerRuntime: "codex" }),
    });
    expect(relay.status).toBe(201);
    const relayed = await read(incoming, (await relay.json() as { qitemId: string }).qitemId);
    expect(relayed[0]).toMatchObject({ actorSession: "original@remote@origin-host", identityProvenance: "relay:v1" });
    expect(relayed[0]).not.toHaveProperty("writerRuntime");

    expect((await incoming.post(`/api/queue/${id}/update`, { state: "done", closureReason: "no-follow-on" })).status).toBe(200);
    sessions.updateStatus(registered.id, "exited");
    db.prepare("DELETE FROM seat_runtime_switches WHERE id = 'switch'").run();
    const beforeArchive = await read(incoming, id);
    expect(beforeArchive.map(t => t.writerRuntime)).toEqual(["claude-code", "claude-code", "claude-code", "codex", "codex"]);
    expect(beforeArchive.map(t => t.transitionNote)).not.toContain("too late");
    expect(archiveAgedTerminalTransitions(db, { nowIso: "2999-01-01T00:00:00Z" })).toEqual({ archivedQitems: 1, archivedRows: 5 });
    expect(await read(incoming, id)).toEqual(beforeArchive);
  } finally {
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  }
});
