import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { RigEvent } from "../src/domain/types.js";
import { createLastConversationMessageAt } from "../src/domain/live-conversation-signal.js";

// #4839: the live-conversation delay reads who last reached a seat from the outbox's delivered rows, and from the seat's
// prompt hook observations and the written sends' delivery evidence as the bus delivers them.
describe("createLastConversationMessageAt", () => {
  const SEAT = "dev@rig";
  const T0 = Date.parse("2026-12-13T03:00:00.000Z");
  const WINDOW = 10_000; // TYPED_PROMPT_DELIVERY_WINDOW_MS
  let db: Database.Database;
  let bus: EventBus;
  let read: ReturnType<typeof createLastConversationMessageAt>;
  let n = 0;
  let clock = T0 + 5 * 60_000;

  const row = (sender: string, deliveredAtMs: number | null, destination = SEAT, state?: string) => {
    const id = `outbox-${++n}`;
    db.prepare(`INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, ts_dispatched, delivery_state, delivered_at)
      VALUES (?, ?, ?, 'hi', ?, ?, ?)`).run(id, sender, destination, new Date(T0).toISOString(),
      state ?? (deliveredAtMs === null ? "pending" : "delivered"), deliveredAtMs === null ? null : new Date(deliveredAtMs).toISOString());
    return id;
  };
  const prompt = (atMs: number, sessionName = SEAT) => bus.emit({ type: "transport.prompt_observation", sessionName,
    source: "UserPromptSubmit", promptSha256: "typed", promptBytes: 3, observedAt: new Date(atMs).toISOString() } as RigEvent);
  const wire = (atMs: number | null, sessionName = SEAT, admitted: unknown = "none") => bus.emit({ type: "transport.delivery_evidence",
    sessionName, admitted, wireSha256: "written", wireBytes: 3, writtenAt: atMs === null ? null : new Date(atMs).toISOString() } as RigEvent);
  /** A send whose text reached the seat's input but whose rendering wasn't confirmed: the row stays indeterminate, with no
   *  delivered_at, and the send's delivery evidence names it. Most pasted sends end this way. */
  const uncertainSend = (sender: string, writtenAtMs: number | null, sessionName = SEAT) =>
    wire(writtenAtMs, sessionName, { outboxIds: [row(sender, null, sessionName, "indeterminate")] });
  const reader = () => read;

  beforeEach(() => {
    clock = T0 + 5 * 60_000;
    db = createDb();
    migrate(db, [eventsSchema, outboxEntriesSchema]);
    bus = new EventBus(db);
    read = createLastConversationMessageAt(db, bus, {
      isPerson: (address) => address === "alice@external" || address === "human@host",
      operatorSession: () => "operator-agent@kernel",
      now: () => clock,
    });
  });
  afterEach(() => db.close());

  it("returns the newest delivery from a person or the operator agent", () => {
    row("alice@external", T0 + 10_000);
    row("operator-agent@kernel", T0 + 20_000);
    row("human@host", T0 + 5_000);
    expect(reader()(SEAT, T0)).toBe(T0 + 20_000);
  });

  it("ignores other agents, OpenRig itself, undelivered rows and other seats", () => {
    row("peer@rig", T0 + 30_000);
    row("daemon@kernel", T0 + 30_000);
    row("alice@external", null);
    row("alice@external", T0 + 30_000, "other@rig");
    expect(reader()(SEAT, T0)).toBeNull();
  });

  it("reads only deliveries at or after sinceMs", () => {
    row("alice@external", T0 - 1);
    expect(reader()(SEAT, T0)).toBeNull();
    row("alice@external", T0);
    expect(reader()(SEAT, T0)).toBe(T0);
  });

  it("counts a prompt typed into the seat's terminal, with no OpenRig delivery near it", () => {
    prompt(T0 + 30_000);
    expect(reader()(SEAT, T0)).toBe(T0 + 30_000);
  });

  it("does not count a prompt that is OpenRig's own delivery: a routine's wake or a written send", () => {
    row("routine@rig", T0 + 30_000);
    prompt(T0 + 30_400);
    wire(T0 + 60_000);
    prompt(T0 + 60_300);
    row("routine@rig", T0 + 90_200);
    prompt(T0 + 90_000);
    expect(reader()(SEAT, T0)).toBeNull();
  });

  it("counts a prompt typed after a delivery's window, and returns the newest of both records", () => {
    row("routine@rig", T0 + 10_000);
    prompt(T0 + 10_000 + WINDOW);
    expect(reader()(SEAT, T0)).toBeNull();
    prompt(T0 + 10_000 + WINDOW + 1_000);
    expect(reader()(SEAT, T0)).toBe(T0 + 10_000 + WINDOW + 1_000);
    row("alice@external", T0 + 60_000);
    expect(reader()(SEAT, T0)).toBe(T0 + 60_000);
  });

  it("ignores prompts at other seats and before sinceMs", () => {
    prompt(T0 + 5_000, "other@rig");
    prompt(T0 - 1_000);
    expect(reader()(SEAT, T0)).toBeNull();
  });

  it("drops a seat with nothing heard in the last 15 minutes, by the daemon's clock", () => {
    prompt(T0, "gone@rig");
    wire(T0, "gone@rig");
    prompt(T0 + 60_000);
    expect(read.seatsKept()).toBe(2);
    clock = T0 + 15 * 60_000 + 1;
    prompt(T0 + 15 * 60_000 + 1);
    expect(read.seatsKept()).toBe(1);
    expect(reader()(SEAT, T0)).toBe(T0 + 15 * 60_000 + 1);
  });

  it("uses the configured operator session, read on each call", () => {
    row("my-operator@ops", T0 + 1_000);
    let operator: string | null = null;
    const readAs = createLastConversationMessageAt(db, bus, { isPerson: () => false, operatorSession: () => operator, now: () => clock });
    expect(readAs(SEAT, T0)).toBeNull();
    operator = "my-operator@ops";
    expect(readAs(SEAT, T0)).toBe(T0 + 1_000);
  });

  it("counts a person's send whose text was written but whose rendering wasn't confirmed (indeterminate)", () => {
    uncertainSend("alice@external", T0 + 29_500);
    prompt(T0 + 30_000);
    expect(reader()(SEAT, T0)).toBe(T0 + 29_500);
  });

  it("counts the operator agent's indeterminate send, and not another agent's, a send never written or one before sinceMs", () => {
    uncertainSend("peer@rig", T0 + 40_000);
    uncertainSend("alice@external", null);
    uncertainSend("alice@external", T0 - 1);
    uncertainSend("alice@external", T0 + 50_000, "other@rig");
    expect(reader()(SEAT, T0)).toBeNull();
    uncertainSend("operator-agent@kernel", T0 + 45_000);
    expect(reader()(SEAT, T0)).toBe(T0 + 45_000);
  });

  it("ignores delivery evidence whose admission is none or unknown", () => {
    row("alice@external", null, SEAT, "indeterminate");
    wire(T0 + 30_000, SEAT, "none");
    wire(T0 + 31_000, SEAT, "unknown");
    expect(reader()(SEAT, T0)).toBeNull();
  });

  it("takes a hook's observedAt ahead of the daemon's clock as the daemon's now, so it can't hold a seat or clear others", () => {
    prompt(T0 + 60_000, "kept@rig");
    clock = T0 + 2 * 60_000;
    prompt(T0 + 60 * 60_000);
    expect(read.seatsKept()).toBe(2);
    expect(reader()(SEAT, T0)).toBe(T0 + 2 * 60_000);
    clock = T0 + 10 * 60_000;
    expect(reader()(SEAT, T0 + 5 * 60_000)).toBeNull();
  });

  it("keeps reading when the person check fails for one sender", () => {
    const readSafe = createLastConversationMessageAt(db, bus, {
      isPerson: (address) => { if (address === "broken@external") throw new Error("registry unreadable"); return address === "alice@external"; },
      operatorSession: () => null, now: () => clock,
    });
    row("broken@external", T0 + 30_000);
    row("alice@external", T0 + 10_000);
    expect(readSafe(SEAT, T0)).toBe(T0 + 10_000);
  });

  it("counts a combined wake by the members it wrote, not a person's member it dropped before writing", () => {
    const dropped = row("alice@external", null, SEAT, "pending");
    wire(T0 + 30_000, SEAT, { outboxIds: [row("peer@rig", null, SEAT, "indeterminate"), dropped] });
    expect(reader()(SEAT, T0)).toBeNull();
    wire(T0 + 40_000, SEAT, { outboxIds: ["outbox-missing", row("alice@external", null, SEAT, "indeterminate")] });
    expect(reader()(SEAT, T0)).toBe(T0 + 40_000);
  });

  it("reads a seat under each of its current addresses: its logical address and its physical session name", () => {
    const readBoth = createLastConversationMessageAt(db, bus, {
      isPerson: (address) => address === "alice@external", operatorSession: () => null, now: () => clock,
      addresses: (name) => (name === "dev-tmux" || name === SEAT ? [SEAT, "dev-tmux"] : [name]),
    });
    row("alice@external", T0 + 10_000);
    expect(readBoth("dev-tmux", T0)).toBe(T0 + 10_000);
    uncertainSend("alice@external", T0 + 20_000, "dev-tmux");
    expect(readBoth(SEAT, T0)).toBe(T0 + 20_000);
    prompt(T0 + 45_000, "dev-tmux");
    expect(readBoth(SEAT, T0)).toBe(T0 + 45_000);
    expect(reader()("dev-tmux", T0)).toBe(T0 + 45_000);
    expect(reader()(SEAT, T0)).toBe(T0 + 10_000);
  });

  it("never returns a time ahead of the daemon's clock", () => {
    row("alice@external", T0 + 10 * 60_000);
    expect(reader()(SEAT, T0)).toBe(clock);
  });
});
