// The provider read model lists every active rig's seats, and the wake ladder reads it each tick. It reads the rigs'
// inventory in one batched pass, so the fleet-wide lookups behind an inventory run once per read, not once per rig.
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { getNodeInventory } from "../src/domain/node-inventory.js";
import { ProviderServiceImpl } from "../src/domain/provider/provider-service-impl.js";

const dbs: Database.Database[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

function fleet(rigs: number) {
  const db = cloneAllMigrationsTestDb(); dbs.push(db);
  for (let r = 0; r < rigs; r++) {
    db.prepare("INSERT INTO rigs(id,name) VALUES(?,?)").run(`r${r}`, `team${r}`);
    for (let s = 0; s < 3; s++) {
      const id = `n${r}-${s}`, name = `pod-m${s}@team${r}`;
      db.prepare("INSERT INTO nodes(id,rig_id,logical_id,runtime) VALUES(?,?,?,?)").run(id, `r${r}`, `pod.m${s}`, s % 2 ? "codex" : "claude-code");
      db.prepare("INSERT INTO sessions(id,node_id,session_name,status,created_at) VALUES(?,?,?,'running','2026-01-01')").run(`${id}-s`, id, name);
      db.prepare("INSERT INTO bindings(id,node_id,tmux_session,attachment_type) VALUES(?,?,?,'tmux')").run(`b${id}`, id, name);
    }
  }
  db.prepare("INSERT INTO rigs(id,name,archived_at) VALUES('gone','old','2026-01-01')").run();
  const listRigs = () => db.prepare("SELECT id FROM rigs WHERE archived_at IS NULL ORDER BY created_at, id").all() as { id: string }[];
  return { db, listRigs, service: new ProviderServiceImpl({ db, listRigs } as never) };
}

describe("provider read model seat inventory", () => {
  it("lists the same seats, in the same order, as each rig's own inventory", async () => {
    const { db, listRigs, service } = fleet(3);
    const expected = listRigs().flatMap(({ id }) => getNodeInventory(db, id))
      .filter((entry) => entry.canonicalSessionName).map((entry) => entry.canonicalSessionName);
    const model = await service.getReadModel();
    expect(expected).toHaveLength(9);
    expect(JSON.stringify(model)).toContain(expected[8]);
    const seats = (service as unknown as { listSeats(): Array<{ seatSession: string }> }).listSeats().map((seat) => seat.seatSession);
    expect(seats).toEqual(expected);
  });

  it("runs the fleet-wide inventory lookups once per read, however many rigs there are", async () => {
    const fleetWide = async (rigs: number) => {
      const { db, service } = fleet(rigs);
      const prepare = db.prepare;
      let count = 0;
      db.prepare = function (sql: string) {
        if (sql.includes("FROM node_permission_selections")) count++;
        return prepare.call(this, sql);
      } as typeof db.prepare;
      try { await service.getReadModel(); } finally { db.prepare = prepare; }
      return count;
    };
    expect(await fleetWide(1)).toBe(await fleetWide(6));
  });
});
