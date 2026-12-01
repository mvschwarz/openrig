import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { PsProjectionService } from "../src/domain/ps-projection.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { physicalSessionName, resolveCurrentSessionAddress, withEachAddressResolvedOnce } from "../src/domain/session-registry.js";

// `rig ps` on a busy, CPU-limited daemon: one projection asked for each seat's address two or three times (its hooks,
// its provider-failure record, its queue rows), and each ask ran the current-address lookup again. These pin that a
// pass resolves each address once, that nothing it learned outlives it, and that the answers are the same.
const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) if (db.open) db.close(); });

function team(seats = 4, status = "exited") {
  const db = createFullTestDb(); databases.push(db);
  db.exec("INSERT INTO rigs(id, name) VALUES ('r', 'team')");
  for (let i = 0; i < seats; i++) {
    db.prepare("INSERT INTO nodes(id, rig_id, logical_id, runtime) VALUES (?, 'r', ?, 'claude-code')").run(`n${i}`, `dev.worker${i}`);
    db.prepare("INSERT INTO sessions(id, node_id, session_name, status, created_at) VALUES (?, ?, ?, ?, '2026-11-29 06:00:00')")
      .run(`s${i}`, `n${i}`, `dev-worker${i}@team`, status);
    db.prepare("INSERT INTO bindings(id, node_id, tmux_session, attachment_type) VALUES (?, ?, ?, 'tmux')").run(`b${i}`, `n${i}`, `dev-worker${i}@team`);
    db.prepare(`INSERT INTO queue_items(qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body)
      VALUES (?, '2026-11-29T06:00:00Z', '2026-11-29T06:00:00Z', 'lead@team', ?, 'pending', 'routine', 'work')`).run(`q${i}`, `dev-worker${i}@team`);
  }
  return db;
}

/** Counts each run of the exact-address lookup, by the address it was asked for. */
function countLookups(db: Database.Database): Map<string, number> {
  const runs = new Map<string, number>(); const prepare = db.prepare;
  db.prepare = function (text: string) {
    const statement = prepare.call(this, text);
    if (text.includes("AS senderAddress") && text.includes("b.tmux_session=?")) {
      const all = statement.all;
      statement.all = function (...args: unknown[]) { runs.set(String(args[0]), (runs.get(String(args[0])) ?? 0) + 1); return all.apply(this, args); } as typeof all;
    }
    return statement;
  } as typeof db.prepare;
  return runs;
}

describe("rig ps resolves each seat's address once per read", () => {
  it("looks each address up once in one projection, however many times the pass asks", () => {
    const db = team();
    const ps = new PsProjectionService({ db, agentActivity: new AgentActivityStore({ db }) });
    const runs = countLookups(db);
    const entries = ps.getEntries({});
    expect(entries).toHaveLength(1);
    expect(entries[0]!.nodeCount).toBe(4);
    expect([...runs.keys()].sort()).toEqual(["dev-worker0@team", "dev-worker1@team", "dev-worker2@team", "dev-worker3@team"]);
    expect([...runs.values()]).toEqual([1, 1, 1, 1]);
  });

  it("forgets every answer when the pass ends, so the next read sees a rebind", () => {
    const db = team(1, "running");
    expect(withEachAddressResolvedOnce(db, () => {
      const first = physicalSessionName(db, "dev-worker0@team");
      db.prepare("UPDATE bindings SET tmux_session = 'native-0@team' WHERE node_id = 'n0'").run();
      db.prepare("UPDATE sessions SET session_name = 'native-0@team' WHERE id = 's0'").run();
      return [first, physicalSessionName(db, "dev-worker0@team")];
    })).toEqual(["dev-worker0@team", "dev-worker0@team"]);
    // Outside a pass, and in the next one, the rebind is seen.
    expect(physicalSessionName(db, "dev-worker0@team")).toBe("native-0@team");
    expect(withEachAddressResolvedOnce(db, () => physicalSessionName(db, "dev-worker0@team"))).toBe("native-0@team");
    // A pass that throws still ends.
    expect(() => withEachAddressResolvedOnce(db, () => { physicalSessionName(db, "dev-worker0@team"); throw new Error("read failed"); })).toThrow("read failed");
    db.prepare("UPDATE bindings SET tmux_session = 'dev-worker0@team' WHERE node_id = 'n0'").run();
    db.prepare("UPDATE sessions SET session_name = 'dev-worker0@team' WHERE id = 's0'").run();
    expect(physicalSessionName(db, "dev-worker0@team")).toBe("dev-worker0@team");
  });

  it("answers as before: an exact name, a derived name, an inactive seat, an archived rig, and the same inside a transaction", () => {
    const db = team(2, "running");
    db.prepare("UPDATE bindings SET tmux_session = 'native-1@team' WHERE node_id = 'n1'").run();
    db.prepare("UPDATE sessions SET session_name = 'native-1@team' WHERE id = 's1'").run();
    const read = () => [
      resolveCurrentSessionAddress(db, "dev-worker0@team")?.nodeId,
      resolveCurrentSessionAddress(db, "dev-worker1@team")?.sessionName,
      physicalSessionName(db, "dev-worker1@team"),
      resolveCurrentSessionAddress(db, "nobody@team"),
    ];
    expect(read()).toEqual(["n0", "native-1@team", "native-1@team", null]);
    expect(db.transaction(read)()).toEqual(["n0", "native-1@team", "native-1@team", null]);
    db.prepare("UPDATE sessions SET status = 'exited' WHERE id = 's0'").run();
    expect(resolveCurrentSessionAddress(db, "dev-worker0@team")).toBeNull();
    expect(physicalSessionName(db, "dev-worker0@team")).toBe("dev-worker0@team");
    db.prepare("UPDATE rigs SET archived_at = '2026-11-29 06:30:00' WHERE id = 'r'").run();
    expect(resolveCurrentSessionAddress(db, "native-1@team")).toBeNull();
  });

  // The wake ladder reads a destination's state while it streams that destination's choice runs, and better-sqlite3
  // refuses to begin a transaction while a cursor is open. Some readers also pass a read model that offers only prepare.
  it("answers the same inside a caller's open cursor and on a read model that offers only prepare", () => {
    const db = team(2, "running");
    db.prepare("UPDATE bindings SET tmux_session = 'native-1@team' WHERE node_id = 'n1'").run();
    db.prepare("UPDATE sessions SET session_name = 'native-1@team' WHERE id = 's1'").run();
    // dev-worker1@team has no exact match, so it takes the alias read too.
    const read = (from: Database.Database) => [resolveCurrentSessionAddress(from, "dev-worker0@team")?.nodeId,
      resolveCurrentSessionAddress(from, "dev-worker1@team")?.sessionName, physicalSessionName(from, "dev-worker1@team")];
    const expected = ["n0", "native-1@team", "native-1@team"];
    const inCursor: unknown[] = [];
    for (const _row of db.prepare("SELECT qitem_id FROM queue_items ORDER BY qitem_id").iterate()) inCursor.push(read(db));
    expect(inCursor).toEqual([expected, expected]);
    const prepareOnly = { prepare: (text: string) => db.prepare(text) } as unknown as Database.Database;
    expect(read(prepareOnly)).toEqual(expected);
  });
});
