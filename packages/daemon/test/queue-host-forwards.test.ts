// A push's note on the sending host: written before the push is sent, under the id without surrounding spaces, and kept
// with the push's outcome. A refusal removes only the note its own push made, and never one a host has confirmed; an
// unknown outcome keeps the note; a confirmation names the first host that answered with its row. A database without the
// table notes nothing and finds nothing.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { hostForwardOf, hostForwardRefusal, noteHostForward, settleHostForward } from "../src/domain/queue-host-forwards.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

describe("a push's note", () => {
  let db: Database.Database;
  beforeEach(() => { db = cloneAllMigrationsTestDb(); });
  afterEach(() => { db.close(); });

  it("is made once per id, without surrounding spaces, and a later push of the id finds it", () => {
    expect(noteHostForward(db, "  req-1  ", "box")).toEqual({ qitemId: "req-1", host: "box", created: true });
    expect(noteHostForward(db, "req-1", "box")).toEqual({ qitemId: "req-1", host: "box", created: false });
    expect(hostForwardOf(db, " req-1")).toMatchObject({ qitemId: "req-1", host: "box", deliveredAt: null });
    // Any other value meets the receiving host's own id check: nothing is noted for it.
    expect(noteHostForward(db, 42, "box")).toBeNull();
    expect(noteHostForward(db, "   ", "box")).toBeNull();
    expect(hostForwardOf(db, 42)).toBeNull();
  });

  it("a refusal removes the note its own push made, so the id is free again", () => {
    const note = noteHostForward(db, "req-refused", "box")!;
    settleHostForward(db, note, "refused");
    expect(hostForwardOf(db, "req-refused")).toBeNull();
  });

  it("a refusal leaves a note an earlier push made, which may have arrived, and never removes a confirmed one", () => {
    settleHostForward(db, noteHostForward(db, "req-earlier", "box")!, "unknown");
    settleHostForward(db, noteHostForward(db, "req-earlier", "box")!, "refused");
    expect(hostForwardOf(db, "req-earlier")).toMatchObject({ host: "box", deliveredAt: null });

    // Two pushes of one id out at once: the one that made the note is refused after the other was confirmed.
    const first = noteHostForward(db, "req-overlap", "box")!;
    const second = noteHostForward(db, "req-overlap", "box")!;
    settleHostForward(db, second, "delivered", new Date("2026-12-01T00:00:00.000Z"));
    settleHostForward(db, first, "refused");
    expect(hostForwardOf(db, "req-overlap")).toMatchObject({ host: "box", deliveredAt: "2026-12-01T00:00:00.000Z" });
  });

  it("an unknown outcome keeps the note, and makes it again if another push's refusal removed it", () => {
    const first = noteHostForward(db, "req-unknown", "box")!;
    const second = noteHostForward(db, "req-unknown", "box")!;
    settleHostForward(db, first, "refused");
    expect(hostForwardOf(db, "req-unknown")).toBeNull();
    settleHostForward(db, second, "unknown");
    expect(hostForwardOf(db, "req-unknown")).toMatchObject({ host: "box", deliveredAt: null });
  });

  it("a confirmation names the host that answered with its row, and a later one keeps the first", () => {
    settleHostForward(db, noteHostForward(db, "req-moved", "box")!, "unknown");
    settleHostForward(db, noteHostForward(db, "req-moved", "box2")!, "delivered", new Date("2026-12-01T00:00:00.000Z"));
    settleHostForward(db, noteHostForward(db, "req-moved", "box3")!, "delivered", new Date("2026-12-02T00:00:00.000Z"));
    expect(hostForwardOf(db, "req-moved")).toMatchObject({ host: "box2", deliveredAt: "2026-12-01T00:00:00.000Z" });
  });

  it("says what to do, with each command word quoted only where the shell needs it", () => {
    settleHostForward(db, noteHostForward(db, "req one", "box")!, "unknown");
    expect(hostForwardRefusal(hostForwardOf(db, "req one")!)).toContain("rig queue show 'req one' --host box, or send it to that host again with the same id (--host box --id 'req one')");
  });
});

describe("a database without the table (an older fixture)", () => {
  it("notes nothing, finds nothing, and settles without failing", () => {
    const bare = createDb();
    try {
      expect(noteHostForward(bare, "req-1", "box")).toBeNull();
      expect(hostForwardOf(bare, "req-1")).toBeNull();
      expect(() => settleHostForward(bare, { qitemId: "req-1", host: "box", created: true }, "delivered")).not.toThrow();
    } finally {
      bare.close();
    }
  });
});
