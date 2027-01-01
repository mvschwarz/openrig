// A listing's row reads share one registry load, however many rows it covers. Each row's read used to load the registry
// again from its files, so the delivery digest's empty flush over thousands of open rows to a person held the daemon's
// thread for that many loads. Real SQLite (all migrations) and the real queue; the registry is counted.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type Database from "better-sqlite3";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { makeQueuePorts } from "../src/domain/gateway/slack/queue-access.js";
import { runDeliveryDigestFlush } from "../src/domain/policies/delivery-digest-flush.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const founder = {
  entityId: "human-founder", class: "human" as const, displayName: "human-founder", address: "human-founder@external",
  connectorBindings: [{ kind: "slack" as const, connectorRef: "primary", secretsRef: "env:SLACK_BOT_TOKEN", role: "primary" as const, handle: "UFOUNDER" }],
  prefs: { deliveryClass: "C", availability: "available" },
};

describe("a listing's row reads share one registry load, however many rows it covers", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let home: string;
  let loads: number;
  const registry = () => { loads++; return { ok: true as const, entities: [founder] }; };

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    loads = 0;
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: registry as never });
    home = mkdtempSync(join(tmpdir(), "alerts-registry-"));
  });
  afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

  async function openNotices(n: number): Promise<void> {
    for (let i = 0; i < n; i++) {
      await repo.create({ sourceSession: "agent@r", destinationSession: "human-founder@kernel", body: `note ${i}`,
        summary: `Notice ${i}`, evidenceRef: `/proof/${i}.md`, nudge: false });
    }
  }
  const ports = () => makeQueuePorts(repo, { loadHumanRegistry: registry } as never);
  async function loadsFor(read: () => Promise<unknown>): Promise<number> {
    loads = 0;
    await read();
    return loads;
  }

  it("listing alerts and open asks costs the same registry reads for 3 rows as for 12", async () => {
    await openNotices(3);
    expect(await ports().listHumanAlerts({ minimumLevel: "NOTICE" })).toHaveLength(3);
    const alertsAt3 = await loadsFor(() => ports().listHumanAlerts({ minimumLevel: "NOTICE" }));
    const asksAt3 = await loadsFor(() => ports().listOpenAsks({ minimumLevel: "NOTICE" }));
    await openNotices(9);
    expect(await ports().listHumanAlerts({ minimumLevel: "NOTICE" })).toHaveLength(12);
    expect(await loadsFor(() => ports().listHumanAlerts({ minimumLevel: "NOTICE" }))).toBe(alertsAt3);
    expect(await loadsFor(() => ports().listOpenAsks({ minimumLevel: "NOTICE" }))).toBe(asksAt3);
  });

  it("an empty digest flush over 12 open rows reads the registry no more often than over 3", async () => {
    const flush = () => runDeliveryDigestFlush({ queueRepo: repo, registry: { loadHumanRegistry: registry as never }, home,
      window: "4h", dispatch: () => ({ ok: true }) });
    await openNotices(3);
    loads = 0;
    expect(await flush()).toEqual({ dispatched: 0, members: 0, idleReason: "nothing to flush" });
    const at3 = loads;
    await openNotices(9);
    loads = 0;
    expect(await flush()).toEqual({ dispatched: 0, members: 0, idleReason: "nothing to flush" });
    expect(loads).toBe(at3);
  });
});
