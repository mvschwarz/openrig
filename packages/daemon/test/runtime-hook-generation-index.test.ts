import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { occupantRuntimeHookRecorded } from "../src/domain/agent-activity-store.js";

// The query occupantRuntimeHookRecorded() ran before migration 222: every distinct text generation of the node's
// runtime-hook activity rows, walked newest first.
const PREVIOUS = `SELECT DISTINCT json_extract(payload, '$.activity.generation') AS generation
  FROM events WHERE node_id = ? AND type = 'agent.activity'
    AND json_valid(payload) AND json_extract(payload, '$.activity.evidenceSource') = 'runtime_hook'
    AND json_type(payload, '$.activity.generation') = 'text'
  ORDER BY seq DESC`;

function db() {
  const d = createDb();
  migrate(d, ALL_MIGRATIONS);
  return d;
}

function event(d: ReturnType<typeof db>, nodeId: string | null, type: string, payload: string) {
  d.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES ('r', ?, ?, ?)").run(nodeId, type, payload);
}

const hook = (generation: unknown, evidenceSource = "runtime_hook") =>
  JSON.stringify({ sessionName: "s", activity: { evidenceSource, generation, state: "running" } });

describe("occupantRuntimeHookRecorded over idx_events_runtime_hook_generation", () => {
  it("offers exactly the generations the previous history walk found", () => {
    const d = db();
    // Rows the filter must keep and rows it must drop: other node, other type, other evidence source, a non-text
    // generation, no generation, invalid JSON, and the empty string (a text generation that sorts first).
    for (let i = 0; i < 400; i++) event(d, "n1", "agent.activity", hook(`g-${i % 5}`));
    event(d, "n1", "agent.activity", hook(""));
    event(d, "n1", "agent.activity", hook("pane-gen", "pane"));
    event(d, "n1", "agent.activity", hook(42));
    event(d, "n1", "agent.activity", JSON.stringify({ activity: { evidenceSource: "runtime_hook" } }));
    event(d, "n1", "agent.activity", "{not json");
    event(d, "n1", "queue.updated", hook("other-type"));
    event(d, "n2", "agent.activity", hook("other-node"));
    event(d, null, "agent.activity", hook("no-node"));

    for (const node of ["n1", "n2", "n-none"]) {
      const previous = (d.prepare(PREVIOUS).all(node) as Array<{ generation: string }>).map((r) => r.generation).sort();
      const offered: string[] = [];
      expect(occupantRuntimeHookRecorded(d, node, (g) => { offered.push(g); return false; })).toBe(false);
      expect(offered.sort()).toEqual(previous);
    }
    expect((d.prepare(PREVIOUS).all("n1") as unknown[]).length).toBe(6);

    // Acceptance stops the walk, whichever generation the callback accepts (current or continued by adoption).
    expect(occupantRuntimeHookRecorded(d, "n1", (g) => g === "g-3")).toBe(true);
    expect(occupantRuntimeHookRecorded(d, "n1", (g) => g === "")).toBe(true);
    expect(occupantRuntimeHookRecorded(d, "n1", (g) => g === "pane-gen" || g === "other-node")).toBe(false);
    d.close();
  });

  it("reads through the partial index, one seek per generation, not the node's activity history", () => {
    const d = db();
    const indexed = d.prepare("SELECT sql FROM sqlite_master WHERE name = 'idx_events_runtime_hook_generation'").get() as { sql: string } | undefined;
    expect(indexed?.sql).toContain("json_extract(payload, '$.activity.generation')");
    const steps = d.prepare(`EXPLAIN QUERY PLAN SELECT MIN(json_extract(payload, '$.activity.generation')) AS generation
      FROM events INDEXED BY idx_events_runtime_hook_generation
      WHERE node_id = ? AND type = 'agent.activity' AND json_valid(payload)
        AND json_extract(payload, '$.activity.evidenceSource') = 'runtime_hook'
        AND json_type(payload, '$.activity.generation') = 'text'
        AND json_extract(payload, '$.activity.generation') > ?`).all("n1", "") as Array<{ detail: string }>;
    expect(steps.map((s) => s.detail).join(" ")).toMatch(/SEARCH events USING INDEX idx_events_runtime_hook_generation \(node_id=\? AND <expr>>\?\)/);
    d.close();
  });
});
