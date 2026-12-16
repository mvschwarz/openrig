import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { RigEvent } from "../src/domain/types.js";
import { createLastConversationMessageAt } from "../src/domain/live-conversation-signal.js";

// #4839: the live-conversation delay reads who last reached a seat's current occupant: the outbox's delivered rows bound
// to that occupant, and the written sends' delivery evidence for that occupant as the bus delivers it. Only a message
// attributed to a person or the operator agent counts.
describe("createLastConversationMessageAt", () => {
  const SEAT = "dev@rig";
  const OCCUPANT = "occupant-1";
  const T0 = Date.parse("2026-12-13T03:00:00.000Z");
  let db: Database.Database;
  let bus: EventBus;
  let read: ReturnType<typeof createLastConversationMessageAt>;
  let n = 0;
  let clock = T0 + 5 * 60_000;

  /** An outbox row; a delivered one is bound to `occupant` (its guard_binding), or to none when `occupant` is null. */
  const row = (sender: string, deliveredAtMs: number | null, destination = SEAT, state?: string, occupant: string | null = OCCUPANT) => {
    const id = `outbox-${++n}`;
    db.prepare(`INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, ts_dispatched, delivery_state, delivered_at, guard_binding)
      VALUES (?, ?, ?, 'hi', ?, ?, ?, ?)`).run(id, sender, destination, new Date(T0).toISOString(),
      state ?? (deliveredAtMs === null ? "pending" : "delivered"), deliveredAtMs === null ? null : new Date(deliveredAtMs).toISOString(),
      occupant === null ? null : JSON.stringify({ nodeId: "node-1", session: destination, occupant, pane: "%1" }));
    return id;
  };
  const prompt = (atMs: number, sessionName = SEAT) => bus.emit({ type: "transport.prompt_observation", sessionName, occupantGeneration: OCCUPANT,
    source: "UserPromptSubmit", promptSha256: "typed", promptBytes: 3, observedAt: new Date(atMs).toISOString() } as RigEvent);
  const wire = (atMs: number | null, sessionName = SEAT, admitted: unknown = "none", occupant: string | null = OCCUPANT) => bus.emit({
    type: "transport.delivery_evidence", sessionName, occupantGeneration: occupant, admitted, wireSha256: "written", wireBytes: 3,
    writtenAt: atMs === null ? null : new Date(atMs).toISOString() } as RigEvent);
  /** A send whose text reached the seat's input but whose rendering wasn't confirmed: the row stays indeterminate, with no
   *  delivered_at, and the send's delivery evidence names it. Most pasted sends end this way. */
  const uncertainSend = (sender: string, writtenAtMs: number | null, sessionName = SEAT, occupant: string | null = OCCUPANT) =>
    wire(writtenAtMs, sessionName, { outboxIds: [row(sender, null, sessionName, "indeterminate", null)] }, occupant);
  const at = (activity: { at: number } | null) => activity?.at ?? null;

  beforeEach(() => {
    clock = T0 + 5 * 60_000;
    db = createDb();
    migrate(db, [eventsSchema, outboxEntriesSchema]);
    db.exec("ALTER TABLE outbox_entries ADD COLUMN guard_binding TEXT");
    bus = new EventBus(db);
    read = createLastConversationMessageAt(db, bus, {
      isPerson: (address) => address === "alice@external" || address === "human@host",
      operatorSession: () => "operator-agent@kernel",
      now: () => clock,
    });
  });
  afterEach(() => db.close());

  it("returns the newest delivery from a person or the operator agent, with its sender and route", () => {
    row("alice@external", T0 + 10_000);
    row("operator-agent@kernel", T0 + 20_000);
    row("human@host", T0 + 5_000);
    expect(read(SEAT, T0, OCCUPANT)).toEqual({ at: T0 + 20_000, sender: "operator-agent@kernel", route: "outbox_delivery" });
  });

  it("ignores other agents, OpenRig itself, undelivered rows and other seats", () => {
    row("peer@rig", T0 + 30_000);
    row("daemon@kernel", T0 + 30_000);
    row("alice@external", null);
    row("alice@external", T0 + 30_000, "other@rig");
    expect(read(SEAT, T0, OCCUPANT)).toBeNull();
  });

  it("reads only deliveries at or after sinceMs", () => {
    row("alice@external", T0 - 1);
    expect(read(SEAT, T0, OCCUPANT)).toBeNull();
    row("alice@external", T0);
    expect(at(read(SEAT, T0, OCCUPANT))).toBe(T0);
  });

  it("doesn't count a prompt the seat's hook reported with no delivery near it: who typed it isn't known", () => {
    prompt(T0 + 30_000);
    prompt(T0 + 60_000);
    expect(read(SEAT, T0, OCCUPANT)).toBeNull();
  });

  it("reads only the current occupant's evidence: a replaced session at the same address doesn't count", () => {
    row("alice@external", T0 + 10_000, SEAT, undefined, "occupant-0");
    uncertainSend("alice@external", T0 + 20_000, SEAT, "occupant-0");
    expect(read(SEAT, T0, OCCUPANT)).toBeNull();
    expect(at(read(SEAT, T0, "occupant-0"))).toBe(T0 + 20_000);
    row("alice@external", T0 + 30_000);
    expect(at(read(SEAT, T0, OCCUPANT))).toBe(T0 + 30_000);
  });

  it("ignores evidence bound to no occupant, and reads nothing for an occupant that is unknown", () => {
    row("alice@external", T0 + 10_000, SEAT, undefined, null);
    uncertainSend("alice@external", T0 + 20_000, SEAT, null);
    expect(read(SEAT, T0, OCCUPANT)).toBeNull();
    row("alice@external", T0 + 30_000);
    expect(read(SEAT, T0, null)).toBeNull();
  });

  it("drops a seat with nothing heard in the last 15 minutes, by the daemon's clock", () => {
    wire(T0, "gone@rig");
    wire(T0 + 60_000);
    expect(read.seatsKept()).toBe(2);
    clock = T0 + 15 * 60_000 + 1;
    uncertainSend("alice@external", T0 + 15 * 60_000 + 1);
    expect(read.seatsKept()).toBe(1);
    expect(at(read(SEAT, T0, OCCUPANT))).toBe(T0 + 15 * 60_000 + 1);
  });

  it("uses the configured operator session, read on each call", () => {
    row("my-operator@ops", T0 + 1_000);
    let operator: string | null = null;
    const readAs = createLastConversationMessageAt(db, bus, { isPerson: () => false, operatorSession: () => operator, now: () => clock });
    expect(readAs(SEAT, T0, OCCUPANT)).toBeNull();
    operator = "my-operator@ops";
    expect(at(readAs(SEAT, T0, OCCUPANT))).toBe(T0 + 1_000);
  });

  it("recognizes the operator agent under each of its current addresses", () => {
    const readOps = createLastConversationMessageAt(db, bus, {
      isPerson: () => false, operatorSession: () => "operator-agent@kernel", now: () => clock,
      addresses: (name) => (name === "operator-agent@kernel" ? [name, "ops-tmux"] : [name]),
    });
    row("ops-tmux", T0 + 1_000);
    expect(readOps(SEAT, T0, OCCUPANT)).toEqual({ at: T0 + 1_000, sender: "ops-tmux", route: "outbox_delivery" });
    uncertainSend("ops-tmux", T0 + 2_000);
    expect(readOps(SEAT, T0, OCCUPANT)).toEqual({ at: T0 + 2_000, sender: "ops-tmux", route: "written_send" });
  });

  it("counts a person's send whose text was written but whose rendering wasn't confirmed (indeterminate)", () => {
    uncertainSend("alice@external", T0 + 29_500);
    expect(read(SEAT, T0, OCCUPANT)).toEqual({ at: T0 + 29_500, sender: "alice@external", route: "written_send" });
  });

  it("counts the operator agent's indeterminate send, and not another agent's, a send never written or one before sinceMs", () => {
    uncertainSend("peer@rig", T0 + 40_000);
    uncertainSend("alice@external", null);
    uncertainSend("alice@external", T0 - 1);
    uncertainSend("alice@external", T0 + 50_000, "other@rig");
    expect(read(SEAT, T0, OCCUPANT)).toBeNull();
    uncertainSend("operator-agent@kernel", T0 + 45_000);
    expect(at(read(SEAT, T0, OCCUPANT))).toBe(T0 + 45_000);
  });

  it("ignores delivery evidence whose admission is none or unknown", () => {
    row("alice@external", null, SEAT, "indeterminate");
    wire(T0 + 30_000, SEAT, "none");
    wire(T0 + 31_000, SEAT, "unknown");
    expect(read(SEAT, T0, OCCUPANT)).toBeNull();
  });

  it("takes a written time ahead of the daemon's clock as the daemon's now, so it can't hold a seat or clear others", () => {
    wire(T0 + 60_000, "kept@rig");
    clock = T0 + 2 * 60_000;
    uncertainSend("alice@external", T0 + 60 * 60_000);
    expect(read.seatsKept()).toBe(2);
    expect(at(read(SEAT, T0, OCCUPANT))).toBe(T0 + 2 * 60_000);
    clock = T0 + 10 * 60_000;
    expect(read(SEAT, T0 + 5 * 60_000, OCCUPANT)).toBeNull();
  });

  it("keeps reading when the person check fails for one sender", () => {
    const readSafe = createLastConversationMessageAt(db, bus, {
      isPerson: (address) => { if (address === "broken@external") throw new Error("registry unreadable"); return address === "alice@external"; },
      operatorSession: () => null, now: () => clock,
    });
    row("broken@external", T0 + 30_000);
    row("alice@external", T0 + 10_000);
    expect(at(readSafe(SEAT, T0, OCCUPANT))).toBe(T0 + 10_000);
  });

  it("counts a combined wake by the members it wrote, not a person's member it dropped before writing", () => {
    const dropped = row("alice@external", null, SEAT, "pending");
    wire(T0 + 30_000, SEAT, { outboxIds: [row("peer@rig", null, SEAT, "indeterminate"), dropped] });
    expect(read(SEAT, T0, OCCUPANT)).toBeNull();
    wire(T0 + 40_000, SEAT, { outboxIds: ["outbox-missing", row("alice@external", null, SEAT, "indeterminate")] });
    expect(at(read(SEAT, T0, OCCUPANT))).toBe(T0 + 40_000);
  });

  it("reads a seat under each of its current addresses: its logical address and its physical session name", () => {
    const readBoth = createLastConversationMessageAt(db, bus, {
      isPerson: (address) => address === "alice@external", operatorSession: () => null, now: () => clock,
      addresses: (name) => (name === "dev-tmux" || name === SEAT ? [SEAT, "dev-tmux"] : [name]),
    });
    row("alice@external", T0 + 10_000);
    expect(at(readBoth("dev-tmux", T0, OCCUPANT))).toBe(T0 + 10_000);
    uncertainSend("alice@external", T0 + 20_000, "dev-tmux");
    expect(at(readBoth(SEAT, T0, OCCUPANT))).toBe(T0 + 20_000);
    expect(at(read(SEAT, T0, OCCUPANT))).toBe(T0 + 10_000);
  });

  it("never returns a time ahead of the daemon's clock", () => {
    row("alice@external", T0 + 10 * 60_000);
    expect(at(read(SEAT, T0, OCCUPANT))).toBe(clock);
  });
});
