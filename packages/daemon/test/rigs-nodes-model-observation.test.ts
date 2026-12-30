import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

// A model observation reads every tmux pane of the server (before and after) and each seat's own record. Made once per
// rig, a whole-fleet read paid that once per rig: seconds on a busy host with many rigs. GET /api/rigs/nodes makes one
// observation for every rig it returns, and each row still carries its own seat's observation.
describe("GET /api/rigs/nodes: one model observation for the whole read", () => {
  function fleet() {
    const db = createFullTestDb();
    databases.push(db);
    const calls: string[][] = [];
    const currentModelReader = {
      observeInventory: async (nodes: Array<{ nodeId: string }>) => {
        calls.push(nodes.map((n) => n.nodeId));
        return nodes.map((n) => ({ status: "observed", model: `model-of-${n.nodeId}`, source: "transcript", observedAt: "2026-12-27T00:00:00.000Z", generation: null, reason: null }));
      },
    };
    const { app, rigRepo } = createTestApp(db, { appDeps: { currentModelReader: currentModelReader as never } });
    const rigs = ["rig-a", "rig-b", "rig-c"].map((name) => rigRepo.createRig(name));
    const insert = db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, ?, 'claude-code')");
    rigs.forEach((rig, r) => { for (let n = 0; n < 2; n++) insert.run(`n-${r}-${n}`, rig.id, `dev.m${n}`); });
    rigRepo.createRig("rig-empty");
    return { app, rigs, calls };
  }

  it("observes every returned rig's seats in one call, and gives each row its own seat's observation", async () => {
    const { app, rigs, calls } = fleet();
    const res = await app.request("/api/rigs/nodes");
    expect(res.status).toBe(200);
    const body = await res.json() as { rigs: Record<string, Array<{ nodeId: string; modelObservation: { model: string } }>> };
    expect(calls).toHaveLength(1);
    expect([...calls[0]!].sort()).toEqual(["n-0-0", "n-0-1", "n-1-0", "n-1-1", "n-2-0", "n-2-1"]);
    for (const rig of rigs) {
      expect(body.rigs[rig.id]).toHaveLength(2);
      for (const row of body.rigs[rig.id]!) expect(row.modelObservation.model).toBe(`model-of-${row.nodeId}`);
    }
  });

  it("?model=false makes no observation, and one rig's own route still makes one", async () => {
    const { app, rigs, calls } = fleet();
    expect((await app.request("/api/rigs/nodes?model=false")).status).toBe(200);
    expect(calls).toHaveLength(0);
    const res = await app.request(`/api/rigs/${rigs[1]!.id}/nodes`);
    const rows = await res.json() as Array<{ nodeId: string; modelObservation: { model: string } }>;
    expect(calls).toEqual([["n-1-0", "n-1-1"]]);
    expect(rows.map((r) => r.modelObservation.model)).toEqual(rows.map((r) => `model-of-${r.nodeId}`));
  });
});
