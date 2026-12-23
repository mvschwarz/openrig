import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";

// #3895 (cause 2): the context monitor persists every seat's reading every 30 s. A reading identical to the stored
// one must not write, so an idle seat's poll appends nothing to the WAL from the event loop.

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "context-usage-unchanged-"));
  const db = createDb(path.join(dir, "openrig.sqlite"));
  migrate(db, ALL_MIGRATIONS);
  const rigRepo = new RigRepository(db);
  const node = rigRepo.addNode(rigRepo.createRig("test-rig").id, "dev.impl", { runtime: "claude-code" });
  new SessionRegistry(db).registerSession(node.id, "dev-impl@test-rig", "initial", "fixture-generation");
  const store = new ContextUsageStore(db, { stateDir: dir });
  // Keep every frame in the WAL so the test can count what each persist appended.
  db.pragma("wal_autocheckpoint = 0");
  cleanups.push(() => { if (db.open) db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { db, store, nodeId: node.id };
}

/** Frames in the WAL. NOOP reads the counts and does no work. */
function walFrames(db: ReturnType<typeof createDb>): number {
  const [wal] = db.pragma("wal_checkpoint(NOOP)") as Array<{ log: number }>;
  return wal!.log;
}

const SIDECAR = {
  context_window: {
    context_window_size: 200000, used_percentage: 67, remaining_percentage: 33,
    total_input_tokens: 120000, total_output_tokens: 14000, current_usage: "67% used",
  },
  session_id: "sess-123",
  occupant_generation: "fixture-generation",
  session_name: "dev-impl@test-rig",
  transcript_path: "/tmp/transcripts/test.log",
  sampled_at: "2026-04-24T12:00:00.000Z",
};

describe("ContextUsageStore.persist with an unchanged reading (#3895)", () => {
  it("appends nothing to the WAL and leaves the row as it was", () => {
    const { db, store, nodeId } = setup();
    store.persist(nodeId, store.normalizeSample(SIDECAR));
    const row = () => db.prepare("SELECT * FROM context_usage WHERE node_id = ?").get(nodeId);
    const before = row();
    db.prepare("UPDATE context_usage SET updated_at = '2000-01-01 00:00:00' WHERE node_id = ?").run(nodeId);
    const frames = walFrames(db);
    store.persist(nodeId, store.normalizeSample(SIDECAR));
    store.persist(nodeId, store.normalizeSample(SIDECAR));
    expect(walFrames(db)).toBe(frames);
    expect(row()).toEqual({ ...(before as object), updated_at: "2000-01-01 00:00:00" });
  });

  it("still writes a reading that changed, in any column", () => {
    const { db, store, nodeId } = setup();
    store.persist(nodeId, store.normalizeSample(SIDECAR));
    const changed = [
      { ...SIDECAR, sampled_at: "2026-04-24T12:00:30.000Z" },
      { ...SIDECAR, context_window: { ...SIDECAR.context_window, total_input_tokens: 120001 } },
      { ...SIDECAR, session_id: "sess-456" },
      { ...SIDECAR, transcript_path: "/tmp/transcripts/other.log" },
    ];
    for (const sidecar of changed) {
      // Each variant against the same baseline, so it differs from the stored row only in its own field and passes
      // only if that field's comparison is there.
      store.persist(nodeId, store.normalizeSample(SIDECAR));
      const frames = walFrames(db);
      store.persist(nodeId, store.normalizeSample(sidecar));
      expect(walFrames(db)).toBeGreaterThan(frames);
      const stored = db.prepare("SELECT sampled_at, session_id, total_input_tokens, transcript_path FROM context_usage WHERE node_id = ?").get(nodeId) as Record<string, unknown>;
      const want = store.normalizeSample(sidecar);
      expect(stored).toEqual({ sampled_at: want.sampledAt, session_id: want.sessionId, total_input_tokens: want.totalInputTokens, transcript_path: want.transcriptPath });
    }
  });

  it("a change between a value and null is a change", () => {
    const { db, store, nodeId } = setup();
    store.persist(nodeId, store.normalizeSample(SIDECAR));
    const frames = walFrames(db);
    store.persist(nodeId, store.normalizeSample({ ...SIDECAR, transcript_path: undefined } as never));
    expect(walFrames(db)).toBeGreaterThan(frames);
    const after = walFrames(db);
    store.persist(nodeId, store.normalizeSample(SIDECAR));
    expect(walFrames(db)).toBeGreaterThan(after);
  });
});
