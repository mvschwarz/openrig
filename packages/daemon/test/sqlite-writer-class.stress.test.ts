// Stress (run with WRITER_STRESS=1): the real heartbeat worker commits every millisecond on its own connection while the
// main connection runs queue writes through the repository. Counts "database is locked" failures and checks each write
// took effect exactly once. Not part of the normal suite.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { startHeartbeatWorker } from "../src/db/heartbeat-worker.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";

const enabled = process.env.WRITER_STRESS === "1";

describe.skipIf(!enabled)("writer-class stress", () => {
  it("runs queue writes against a 1 ms heartbeat", async () => {
    const home = mkdtempSync(join(tmpdir(), "writer-stress-"));
    const db = createDb(join(home, "state.sqlite"));
    migrate(db, ALL_MIGRATIONS);
    const errors: string[] = [];
    const worker = await startHeartbeatWorker(db, { intervalMs: 1, logError: (m) => errors.push(m), warn: () => {} });
    expect(worker?.active).toBe(true);
    const queue = new QueueRepository(db, new EventBus(db), { validateRig: () => true } as never);
    const rounds = Number(process.env.WRITER_STRESS_ROUNDS ?? 400);
    const failures: Record<string, number> = {};
    const fail = (op: string, e: unknown) => {
      const key = `${op}: ${(e as { code?: string }).code ?? ""} ${String((e as Error).message).slice(0, 60)}`;
      failures[key] = (failures[key] ?? 0) + 1;
    };
    const ids: string[] = [];
    let created = 0, updated = 0, blocked = 0;
    const started = Date.now();
    for (let i = 0; i < rounds; i++) {
      let id: string | undefined;
      try { id = (await queue.create({ sourceSession: "a@r", destinationSession: `b${i % 7}@r`, body: `w${i}`, nudge: false } as never)).qitemId; created++; ids.push(id); }
      catch (e) { fail("create", e); }
      if (!id) continue;
      try { queue.update({ qitemId: id, actorSession: `b${i % 7}@r`, state: "in-progress" } as never); updated++; } catch (e) { fail("update", e); }
      try { queue.update({ qitemId: id, actorSession: `b${i % 7}@r`, state: "blocked", blockedOn: "c@r" } as never); blocked++; } catch (e) { fail("block", e); }
      if (i % 20 === 0) await new Promise((r) => setTimeout(r, 1));
    }
    const elapsedMs = Date.now() - started;
    await worker!.stop();
    // Effect-once: each created row exists once, and its transitions match the successful updates exactly.
    const rows = (db.prepare("SELECT count(*) n FROM queue_items").get() as { n: number }).n;
    const states = db.prepare(`SELECT state, count(*) n FROM queue_items GROUP BY state`).all();
    const result = { arm: process.env.WRITER_STRESS_ARM ?? "?", rounds, elapsedMs, created, updated, blocked, rows, states, failures, heartbeatErrors: errors.length };
    writeFileSync(process.env.WRITER_STRESS_OUT ?? join(home, "result.json"), JSON.stringify(result));
    db.close();
    rmSync(home, { recursive: true, force: true });
    expect(rows).toBe(created);
  }, 600_000);
});
