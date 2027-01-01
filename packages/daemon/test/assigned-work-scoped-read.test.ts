// A seat's or rig's assigned-work counts read only the work addressed to those seats. The whole-queue read resolved every
// distinct open destination on each seat status or rig node read, so open work left addressed to rigs that are gone made
// each of those reads cost more, however little of it was the seat's. Real SQLite (all migrations); rows are inserted directly.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import {
  assignedWorkKeysForEntry,
  attachTerminalActivityAndWork,
  countAssignedWorkForEntry,
  getNodeInventory,
  readAssignedWorkBySession,
  readAssignedWorkForSessions,
} from "../src/domain/node-inventory.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

describe("assigned work is read for the shown seats only", () => {
  let db: Database.Database;
  let rigId: string;
  let n = 0;

  const add = (destination: string, state: "pending" | "in-progress" | "blocked", opts: { id?: string; source?: string } = {}) => {
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body)
      VALUES (?, ?, ?, ?, ?, ?, 'routine', 'work')`).run(opts.id ?? `qitem-test-${++n}`, now, now, opts.source ?? "lead@r1", destination, state);
  };
  const stale = (destinations: number) => { for (let i = 0; i < destinations; i++) add(`pod-m@gone${i}`, "pending"); };

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    const rigRepo = new RigRepository(db);
    const sessions = new SessionRegistry(db);
    const rig = rigRepo.createRig("r1");
    rigId = rig.id;
    // Seat A runs in a tmux session whose name isn't its address, so its derived address is a second spelling.
    for (const [logicalId, tmux] of [["pod.a", "r01-alpha"], ["pod.b", "pod-b@r1"]] as const) {
      const node = rigRepo.addNode(rig.id, logicalId, { runtime: "claude-code" });
      const session = sessions.registerSession(node.id, tmux);
      sessions.updateStatus(session.id, "running");
      sessions.updateBinding(node.id, { tmuxSession: tmux, tmuxWindow: "0", tmuxPane: `%${n++}` });
    }
    add("r01-alpha", "pending");
    add("r01-alpha", "pending");
    add("r01-alpha", "blocked");
    add("pod-a@r1", "in-progress");
    add("pod-a@r1", "pending");
    // A roster-ready notice is information only and isn't counted as work.
    add("r01-alpha", "pending", { id: "qitem-roster-ready-0123456789abcdef0123", source: "daemon@kernel" });
    add("pod-b@r1", "pending");
    add("pod-b@r1", "pending");
  });
  afterEach(() => db.close());

  it("each seat's counts match the whole-queue read, including its derived address and a roster-ready notice", () => {
    stale(5);
    const entries = getNodeInventory(db, rigId);
    expect(entries).toHaveLength(2);
    const whole = readAssignedWorkBySession(db);
    for (const entry of entries) {
      expect(countAssignedWorkForEntry(entry, readAssignedWorkForSessions(db, assignedWorkKeysForEntry(entry))))
        .toEqual(countAssignedWorkForEntry(entry, whole));
    }
    const a = entries.find((entry) => entry.logicalId === "pod.a")!;
    expect(countAssignedWorkForEntry(a, readAssignedWorkForSessions(db, assignedWorkKeysForEntry(a))))
      .toEqual({ assignedWorkCount: 5, pendingWorkCount: 3, inProgressWorkCount: 1, blockedWorkCount: 1 });
    // The rig's projection reads the same with its default (scoped) read as with the whole-queue map.
    const now = new Date();
    expect(attachTerminalActivityAndWork(entries, { db, now })).toEqual(attachTerminalActivityAndWork(entries, { db, now, assignedByDest: whole }));
  });

  it("one seat's read resolves the same destinations with 3 or 159 open destinations at rigs that are gone", () => {
    let resolutions = 0;
    const prepare = db.prepare.bind(db);
    // The address resolver's statement (resolveCurrentSessionAddress), counted per execution.
    (db as unknown as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
      const statement = prepare(sql);
      if (!sql.includes("NOT EXISTS (SELECT 1 FROM exact)")) return statement;
      const all = statement.all.bind(statement);
      (statement as unknown as { all: typeof all }).all = ((...args: Parameters<typeof all>) => { resolutions++; return all(...args); }) as typeof all;
      return statement;
    }) as typeof db.prepare;
    const seatRead = () => {
      const a = getNodeInventory(db, rigId).find((entry) => entry.logicalId === "pod.a")!;
      resolutions = 0;
      attachTerminalActivityAndWork([a], { db });
      return resolutions;
    };
    stale(3);
    const at3 = seatRead();
    // The counter must see the resolver at all, or both reads would count 0 and agree.
    expect(at3).toBeGreaterThan(0);
    stale(156);
    expect(seatRead()).toBe(at3);
  });

  it("reads a seat's spellings and their work in one snapshot while another connection writes", () => {
    const dir = mkdtempSync(join(tmpdir(), "assigned-work-"));
    const file = join(dir, "queue.sqlite");
    writeFileSync(file, db.serialize());
    const reader = new Database(file);
    const writer = new Database(file);
    try {
      reader.pragma("journal_mode = WAL");
      const before = readAssignedWorkBySession(reader).get("r01-alpha");
      const prepare = reader.prepare.bind(reader);
      // Right after the alias read, another connection commits new work to the seat.
      (reader as unknown as { prepare: typeof reader.prepare }).prepare = ((sql: string) => {
        const statement = prepare(sql);
        if (!sql.includes("AS alias")) return statement;
        const all = statement.all.bind(statement);
        (statement as unknown as { all: typeof all }).all = ((...args: Parameters<typeof all>) => {
          const rows = all(...args);
          const now = new Date().toISOString();
          writer.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body)
            VALUES ('qitem-test-late', ?, ?, 'lead@r1', 'r01-alpha', 'pending', 'routine', 'work')`).run(now, now);
          return rows;
        }) as typeof all;
        return statement;
      }) as typeof reader.prepare;
      expect(readAssignedWorkForSessions(reader, ["r01-alpha"]).get("r01-alpha")).toEqual(before);
      expect(readAssignedWorkBySession(writer).get("r01-alpha")!.assignedWorkCount).toBe(before!.assignedWorkCount + 1);
    } finally {
      reader.close();
      writer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
