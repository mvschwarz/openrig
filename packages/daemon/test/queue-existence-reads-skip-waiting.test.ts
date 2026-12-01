// Reads that only need a row's existence or state skip the waiting projection (getById's { waiting: false }), the
// per-row work a listing's face needs: the transitions route's existence check, the Slack notification-episode lookup,
// and the watchdog ladder's recoveryOwnsWake and appendNote pre-reads. What each answers is unchanged. Real SQLite with
// every migration and the real queue; only getById is observed.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import { Hono } from "hono";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { queueRoutes } from "../src/routes/queue.js";
import { makeQueuePorts } from "../src/domain/gateway/slack/queue-access.js";

const person = (id: string) => ({
  entityId: id, class: "human" as const, displayName: id, address: `${id}@external`,
  connectorBindings: [{ kind: "slack" as const, connectorRef: "primary", secretsRef: "env:SLACK_BOT_TOKEN", role: "primary" as const, handle: `U${id.toUpperCase()}` }],
  prefs: { deliveryClass: "C", availability: "available" },
});

describe("existence and state reads skip the waiting projection", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  const registry = () => ({ ok: true as const, entities: [person("human-founder")] });

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: registry as never });
  });
  afterEach(() => { db.close(); vi.restoreAllMocks(); });

  it("the transitions route checks the row exists without it, and answers as before", async () => {
    const row = await repo.create({ sourceSession: "asker@r", destinationSession: "worker@r", body: "work", nudge: false });
    repo.update({ qitemId: row.qitemId, actorSession: "worker@r", state: "in-progress", transitionNote: "claimed" });
    const expected = repo.listTransitions(row.qitemId);
    const getById = vi.spyOn(repo, "getById");
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("queueRepo" as never, repo); await next(); });
    app.route("/api/queue", queueRoutes());

    const found = await app.request(`/api/queue/${row.qitemId}/transitions`);
    expect(found.status).toBe(200);
    expect(await found.json()).toEqual(JSON.parse(JSON.stringify(expected)));
    const missing = await app.request("/api/queue/qitem-missing/transitions");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "qitem_not_found" });

    expect(getById.mock.calls).toEqual([[row.qitemId, { waiting: false }], ["qitem-missing", { waiting: false }]]);
  });

  it("the Slack notification-episode lookup reads each row without it, and projects the same alert", async () => {
    const row = await repo.create({ sourceSession: "asker@r", destinationSession: "orch-lead@r", body: "decide", nudge: false });
    repo.update({ qitemId: row.qitemId, actorSession: "orch-lead@r", state: "blocked", blockedOn: "human-founder@kernel",
      summary: "Choose", evidenceRef: "/proof/1.md", transitionNote: "parked" });
    const ports = makeQueuePorts(repo, { loadHumanRegistry: registry } as never);
    const getById = vi.spyOn(repo, "getById");

    const alerts = await ports.listHumanAlerts({ minimumLevel: "NOTICE" });
    const alert = alerts.find((a) => a.qitemId === row.qitemId);
    expect(alert, "the row is a human alert").toBeDefined();
    // Projected to the person it asks, as before.
    expect(alert).toMatchObject({ qitemId: row.qitemId, destinationSession: "human-founder@external", summary: "Choose" });
    const episodeReads = getById.mock.calls.filter(([qitemId]) => qitemId === row.qitemId);
    expect(episodeReads.length).toBeGreaterThan(0);
    expect(episodeReads.every(([, opts]) => opts?.waiting === false)).toBe(true);
  });

  // Static: these two closures are built inside createDaemon's watchdog wiring, which a unit test can't reach without
  // starting the daemon. Both read only the row's state and id (queueRecoveryOwnsWake, isBlockerLive).
  it("the watchdog ladder's recoveryOwnsWake and appendNote pre-reads ask for it in startup.ts", () => {
    const source = readFileSync(fileURLToPath(new URL("../src/startup.ts", import.meta.url)), "utf8");
    expect(source).toContain("recoveryOwnsWake: (qitemId) => queueRecoveryOwnsWake(db, queueRepoInstance.getById(qitemId, { waiting: false })),");
    const appendNote = source.slice(source.indexOf("appendNote: (qitemId: string, note: string) => {"));
    expect(appendNote.split("\n")[1]?.trim()).toBe("const row = queueRepoInstance.getById(qitemId, { waiting: false });");
  });
});
