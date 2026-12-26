// A push's note on the sending host: written before the push is sent, under the id without surrounding spaces, and kept
// with every push's outcome. Each push counts on the id's one note until its outcome is kept. A refusal removes the note
// only when no other push of the id is out, none had an unknown outcome and none was confirmed; an unknown outcome keeps
// it; a confirmation names the first host that answered with its row and the id it gave that row. A database without the
// table notes nothing and finds nothing.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { hostForwardAdvisory, hostForwardOf, hostForwardRefusal, noteHostForward, settleHostForward } from "../src/domain/queue-host-forwards.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

describe("a push's note", () => {
  let db: Database.Database;
  beforeEach(() => { db = cloneAllMigrationsTestDb(); });
  afterEach(() => { db.close(); });

  it("is one per id, without surrounding spaces, and counts each push of the id as out until it settles", () => {
    expect(noteHostForward(db, "  req-1  ", "box")).toEqual({ qitemId: "req-1", host: "box" });
    expect(noteHostForward(db, "req-1", "box")).toEqual({ qitemId: "req-1", host: "box" });
    expect(hostForwardOf(db, " req-1")).toMatchObject({ qitemId: "req-1", host: "box", outstanding: 2, unknownOutcome: false, deliveredAt: null, remoteQitemId: null });
    // Any other value meets the receiving host's own id check: nothing is noted for it.
    expect(noteHostForward(db, 42, "box")).toBeNull();
    expect(noteHostForward(db, "   ", "box")).toBeNull();
    expect(hostForwardOf(db, 42)).toBeNull();
  });

  it("a refusal of the only push removes its note, so the id is free again", () => {
    const note = noteHostForward(db, "req-refused", "box")!;
    settleHostForward(db, note, { outcome: "refused" });
    expect(hostForwardOf(db, "req-refused")).toBeNull();
  });

  // Two pushes of one id out at once: the first is refused while the second is still out. Red before: the first push had
  // made the note, so its refusal removed it, and a network retry in that gap found nothing.
  it("a refusal while another push of the id is out keeps the note, and that push's outcome settles it", () => {
    const first = noteHostForward(db, "req-overlap", "box")!;
    const second = noteHostForward(db, "req-overlap", "box")!;
    settleHostForward(db, first, { outcome: "refused" });
    expect(hostForwardOf(db, "req-overlap")).toMatchObject({ host: "box", outstanding: 1, unknownOutcome: false, deliveredAt: null });
    settleHostForward(db, second, { outcome: "refused" });
    expect(hostForwardOf(db, "req-overlap")).toBeNull();
  });

  it("a refusal leaves a note whose earlier push had an unknown outcome, and never removes a confirmed one", () => {
    settleHostForward(db, noteHostForward(db, "req-earlier", "box")!, { outcome: "unknown" });
    settleHostForward(db, noteHostForward(db, "req-earlier", "box")!, { outcome: "refused" });
    expect(hostForwardOf(db, "req-earlier")).toMatchObject({ host: "box", outstanding: 0, unknownOutcome: true, deliveredAt: null });

    const first = noteHostForward(db, "req-confirmed", "box")!;
    const second = noteHostForward(db, "req-confirmed", "box")!;
    settleHostForward(db, second, { outcome: "delivered", remoteQitemId: "qitem-box-7" }, new Date("2026-12-01T00:00:00.000Z"));
    settleHostForward(db, first, { outcome: "refused" });
    expect(hostForwardOf(db, "req-confirmed")).toMatchObject({ host: "box", outstanding: 0, deliveredAt: "2026-12-01T00:00:00.000Z", remoteQitemId: "qitem-box-7" });
  });

  // A note a crash left between the note and the settle keeps counting its push as out: it reads as an unknown outcome.
  it("a push noted and never settled stays out, and a later push's refusal doesn't remove the note", () => {
    noteHostForward(db, "req-crash", "box");
    settleHostForward(db, noteHostForward(db, "req-crash", "box")!, { outcome: "refused" });
    expect(hostForwardOf(db, "req-crash")).toMatchObject({ host: "box", outstanding: 1, unknownOutcome: false, deliveredAt: null });
  });

  it("an unknown outcome keeps the note, and makes it again if it's gone", () => {
    settleHostForward(db, { qitemId: "req-unknown", host: "box" }, { outcome: "unknown" });
    expect(hostForwardOf(db, "req-unknown")).toMatchObject({ host: "box", outstanding: 0, unknownOutcome: true, deliveredAt: null });
  });

  it("a confirmation keeps the first host that answered with its row and the id it gave it; a later one replaces neither", () => {
    settleHostForward(db, noteHostForward(db, "req-moved", "box")!, { outcome: "unknown" });
    settleHostForward(db, noteHostForward(db, "req-moved", "box2")!, { outcome: "delivered", remoteQitemId: "qitem-box2-1" }, new Date("2026-12-01T00:00:00.000Z"));
    settleHostForward(db, noteHostForward(db, "req-moved", "box3")!, { outcome: "delivered", remoteQitemId: "qitem-box3-1" }, new Date("2026-12-02T00:00:00.000Z"));
    settleHostForward(db, noteHostForward(db, "req-moved", "box2")!, { outcome: "delivered", remoteQitemId: "req-moved" }, new Date("2026-12-03T00:00:00.000Z"));
    expect(hostForwardOf(db, "req-moved")).toMatchObject({ host: "box2", outstanding: 0, deliveredAt: "2026-12-01T00:00:00.000Z", remoteQitemId: "qitem-box2-1" });
  });

  it("a refusal names the row the host returned, and says when that host isn't registered here", () => {
    settleHostForward(db, noteHostForward(db, "req one", "box")!, { outcome: "delivered", remoteQitemId: "qitem-box-7" });
    const forward = hostForwardOf(db, "req one")!;
    expect(hostForwardRefusal(forward, true)).toBe("qitem req one was already sent from here to host 'box', which answered with its row (it holds it as qitem-box-7), "
      + "so it isn't also sent through the network. Nothing was sent. Read it there with rig queue show qitem-box-7 --host box. For new work, use a new id.");
    expect(hostForwardRefusal(forward, false)).toContain("Host 'box' isn't registered here now, so it can't be read from here; "
      + "rig queue show qitem-box-7 --host box reads it once that host is registered here again.");
    // A registry that can't be read decides nothing: the command is offered as when the host is registered.
    expect(hostForwardRefusal(forward, null)).toContain("Read it there with rig queue show qitem-box-7 --host box.");
    // A command word is quoted only where the shell needs it.
    settleHostForward(db, noteHostForward(db, "req two", "box")!, { outcome: "delivered", remoteQitemId: "req two" });
    expect(hostForwardRefusal(hostForwardOf(db, "req two")!, true)).toContain("which answered with its row, so it isn't also sent through the network. "
      + "Nothing was sent. Read it there with rig queue show 'req two' --host box.");
  });

  it("an advisory says a push with an unknown outcome may be duplicated, and a confirmed one may be held twice", () => {
    settleHostForward(db, noteHostForward(db, "req-maybe", "box")!, { outcome: "unknown" });
    expect(hostForwardAdvisory(hostForwardOf(db, "req-maybe")!, false)).toBe("qitem req-maybe was pushed from here to host 'box' earlier, and whether that push "
      + "arrived there isn't known, so this request may be a second delivery of the same work. Host 'box' isn't registered here now.");
    settleHostForward(db, noteHostForward(db, "req-held", "box")!, { outcome: "delivered", remoteQitemId: "qitem-box-8" });
    expect(hostForwardAdvisory(hostForwardOf(db, "req-held")!, true)).toBe("qitem req-held was also pushed from here to host 'box', which answered with its row "
      + "(it holds it as qitem-box-8), so the same work may be held both there and through the network. Read it there with rig queue show qitem-box-8 --host box.");
  });
});

describe("a database without the table (an older fixture)", () => {
  it("notes nothing, finds nothing, and settles without failing", () => {
    const bare = createDb();
    try {
      expect(noteHostForward(bare, "req-1", "box")).toBeNull();
      expect(hostForwardOf(bare, "req-1")).toBeNull();
      for (const settled of [{ outcome: "delivered", remoteQitemId: "qitem-box-1" }, { outcome: "unknown" }, { outcome: "refused" }] as const) {
        expect(() => settleHostForward(bare, { qitemId: "req-1", host: "box" }, settled)).not.toThrow();
      }
    } finally {
      bare.close();
    }
  });
});
