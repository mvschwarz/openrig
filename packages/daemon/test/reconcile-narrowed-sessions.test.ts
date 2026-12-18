import { describe, it, expect, vi } from "vitest";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { Reconciler } from "../src/domain/reconciler.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { createFullTestDb } from "./helpers/test-app.js";

function fixture() {
  const db = createFullTestDb();
  const rigs = new RigRepository(db), registry = new SessionRegistry(db);
  const rig = rigs.createRig("r1"), other = rigs.createRig("r2");
  const nodes = ["a", "b", "c"].map((name) => rigs.addNode(rig.id, `pod.${name}`, { role: "worker", runtime: "claude-code" }));
  const foreign = rigs.addNode(other.id, "pod.x", { role: "worker", runtime: "claude-code" });
  // Interleaved histories, with created_at ties across seats so the rowid tiebreak decides the order.
  const at = (minute: number) => `2026-12-01 00:${String(minute).padStart(2, "0")}:00`;
  let minute = 0;
  for (let round = 0; round < 4; round++) {
    for (const node of [...nodes, foreign]) {
      const session = registry.registerSession(node.id, `${node.logicalId}@r`);
      db.prepare("UPDATE sessions SET created_at = ?, status = ? WHERE id = ?").run(at(round % 2 ? minute : minute + 1), round === 3 ? "running" : "superseded", session.id);
    }
    minute += 2;
  }
  return { db, registry, rig, nodes, foreign };
}

describe("a reconcile narrowed to seats reads only those seats' sessions", () => {
  it("returns exactly the rig's rows for those seats, in the rig read's order", () => {
    const { db, registry, rig, nodes, foreign } = fixture();
    const whole = registry.getSessionsForRig(rig.id);
    for (const pick of [[nodes[0]!.id], [nodes[2]!.id, nodes[0]!.id], nodes.map((n) => n.id), [nodes[1]!.id, foreign.id], ["no-such-node"], []]) {
      const set = new Set(pick);
      expect(registry.getSessionsForNodes(rig.id, pick)).toEqual(whole.filter((s) => set.has(s.nodeId)));
    }
    db.close();
  });

  it("searches the per-seat index instead of the rig's whole history", () => {
    const { db } = fixture();
    const plan = (db.prepare(`EXPLAIN QUERY PLAN SELECT s.* FROM sessions s JOIN nodes n ON s.node_id = n.id
      WHERE n.rig_id = ? AND s.node_id IN (SELECT value FROM json_each(?)) ORDER BY s.created_at, s.rowid`).all("r", "[]") as Array<{ detail: string }>)
      .map((row) => row.detail);
    expect(plan.some((d) => /^SEARCH s USING INDEX idx_sessions_node/.test(d))).toBe(true);
    expect(plan.some((d) => /^SCAN s\b/.test(d))).toBe(false);
    db.close();
  });

  it("a narrowed reconcile asks for its seats; an unnarrowed one still reads the rig", async () => {
    const { db, registry, rig, nodes } = fixture();
    const tmux = { probeSession: async () => ({ state: "present" }), getPaneCommand: async () => "claude" } as unknown as TmuxAdapter;
    const reconciler = new Reconciler({ db, sessionRegistry: registry, eventBus: new EventBus(db), tmuxAdapter: tmux, readProcesses: async () => [] });
    const forRig = vi.spyOn(registry, "getSessionsForRig"), forNodes = vi.spyOn(registry, "getSessionsForNodes");
    const narrowed = await reconciler.reconcile(rig.id, { nodeIds: [nodes[1]!.id], absenceProof: "positive" });
    expect(forNodes).toHaveBeenCalledWith(rig.id, [nodes[1]!.id]);
    expect(forRig).not.toHaveBeenCalled();
    // Only that seat's sessions were considered: its three superseded rows read present and are reported undetermined.
    const own = new Set(registry.getSessionsForRig(rig.id).filter((s) => s.nodeId === nodes[1]!.id).map((s) => s.id));
    expect(narrowed.undetermined?.map((e) => e.sessionId).every((id) => own.has(id))).toBe(true);
    expect(narrowed.undetermined).toHaveLength(3);
    forRig.mockClear();
    await reconciler.reconcile(rig.id);
    expect(forRig).toHaveBeenCalledTimes(1);
    db.close();
  });
});
