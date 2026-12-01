import { createRequire } from "node:module";
import type Database from "better-sqlite3";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Whether a send's sender is a conversation OpenRig issued an address to (its reply hint, #4141). Every issued address has
// one shape, alone or carried from another host with that host after it (`…@kernel@<host>`): a forwarded route keeps its
// basis on the receiver, and `rig send`'s SSH relay names its sender by that same origin there. A sender without that shape
// (a seat, nearly always) is answered without opening the database.
const { open } = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("../src/local-db.js", () => ({ openLocalDbReadonly: () => open() }));
const { isIssuedConversationSender } = await import("../src/commands/send.js");
const Sqlite = createRequire(import.meta.url)("better-sqlite3") as typeof Database;

const ISSUED = "conversation-3f2a9c1b7e44@kernel";
const FORWARDED = `${ISSUED}@host-a`;

let opened: Database.Database[] = [];
/** Each open gets a database whose queue records these return routes, as queue_items does. */
function recording(rows: Array<[route: string, basis: string]>): void {
  open.mockImplementation(() => {
    const db = new Sqlite(":memory:");
    db.exec("CREATE TABLE queue_items (return_route TEXT, return_route_basis TEXT)");
    const insert = db.prepare("INSERT INTO queue_items (return_route, return_route_basis) VALUES (?, ?)");
    for (const [route, basis] of rows) insert.run(route, basis);
    opened.push(db);
    return db;
  });
}

describe("whether a send's sender is an issued conversation", () => {
  beforeEach(() => { open.mockReset(); opened = []; });

  it("never opens the database for a sender that can't be an issued address", () => {
    for (const sender of [undefined, "", "dev-impl@my-rig", "dev-impl@my-rig@host-a", "human@host", "conversation-3f2a9c1b7e44@other-rig",
      "conversation-3F2A9C1B7E44@kernel", "conversation-3f2a9c1b7e4@kernel", `${ISSUED}@`, `${FORWARDED}@host-b`]) {
      expect(isIssuedConversationSender(sender), String(sender)).toBe(false);
    }
    expect(open).not.toHaveBeenCalled();
  });

  it("is true for an issued address a row records under either issued basis, alone or carried from another host", () => {
    for (const basis of ["issued", "issued-actor"]) {
      for (const route of [ISSUED, FORWARDED]) {
        recording([[route, basis]]);
        expect(isIssuedConversationSender(route), `${route} (${basis})`).toBe(true);
      }
    }
    expect(opened).toHaveLength(4);
    expect(opened.every((db) => !db.open)).toBe(true);
  });

  it("is false for an issued address's shape that no row records as issued, and closes the database each time", () => {
    recording([[ISSUED, "named"], [FORWARDED, "caller"], ["conversation-000000000000@kernel@host-a", "issued"]]);
    for (const sender of [ISSUED, FORWARDED, `${ISSUED}@host-b`, "conversation-000000000000@kernel"]) {
      expect(isIssuedConversationSender(sender), sender).toBe(false);
    }
    expect(opened).toHaveLength(4);
    expect(opened.every((db) => !db.open)).toBe(true);
  });

  it("is false when the database can't be opened, as before", () => {
    open.mockImplementation(() => { throw new Error("no database"); });
    expect(isIssuedConversationSender(ISSUED)).toBe(false);
    expect(isIssuedConversationSender(FORWARDED)).toBe(false);
  });
});
