import type { Migration } from "../migrate.js";

/** #3766: a Claude seat's launch fence, on its existing hook-bridge row. An in-place restart keeps the seat's occupant
 *  generation, so a surviving waiter or a delayed hook of the old process would still pass the generation check. The fence
 *  (`pending` from the restart's stop until its launch's process is published, then `required`) makes the bridge's waiters
 *  and the identity recorder prove they run under the seat's canonical process (`sessions.resume_launch_process`). It
 *  applies only while the occupant generation it was set for is the seat's current one.
 *
 *  The identity recorder is fenced even when the bridge is off, so the row now also exists for a seat that never opted
 *  in: its preference columns are NULL there, and a NULL `desired` reads as no preference. SQLite can't drop NOT NULL in
 *  place, so the table is rebuilt with every row kept. */
export const seatLaunchFenceSchema: Migration = {
  name: "205_seat_launch_fence.sql",
  sql: `
    CREATE TABLE seat_hook_bridge_v205 (
      node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
      desired INTEGER CHECK (desired IN (0, 1)),
      actor TEXT,
      reason TEXT,
      changed_at TEXT,
      armed_generation TEXT,
      armed_at TEXT,
      launch_fence TEXT CHECK (launch_fence IN ('pending', 'required')),
      launch_fence_generation TEXT
    );
    INSERT INTO seat_hook_bridge_v205 (node_id, desired, actor, reason, changed_at, armed_generation, armed_at)
      SELECT node_id, desired, actor, reason, changed_at, armed_generation, armed_at FROM seat_hook_bridge;
    DROP TABLE seat_hook_bridge;
    ALTER TABLE seat_hook_bridge_v205 RENAME TO seat_hook_bridge;
  `,
};
