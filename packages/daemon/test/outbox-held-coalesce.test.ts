// #2430: a full held quota dropped every later wake to the seat, and the held messages never left (83 of 100 from one
// cross-host sender). Now a seat holds one message per sender: a sender's newest held message retires its earlier ones
// there into itself and names them. Nothing is lost: held messages are never replayed, a coalesced one stays readable by
// ID, and the newest names it.
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COALESCE_ACTOR, GUARD_NUDGE_PREFIX, OutboxHandler, OutboxHandlerError, rowWakeAtSeat, rowWakeStillHeld, unheldWakeWords } from "../src/domain/outbox-handler.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const binding = (nodeId: string) => ({ nodeId, session: `${nodeId}@rig`, occupant: null, pane: "%1" });

describe("one held message per sender at a seat (#2430)", () => {
  let db: Database.Database;
  let outbox: OutboxHandler;
  let n: number;

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    outbox = new OutboxHandler(db);
    n = 0;
  });
  afterEach(() => db.close());

  const hold = (sender: string, node = "seat-a", opts?: Parameters<OutboxHandler["retain"]>[3], id = `held-${++n}`) => {
    outbox.retain({ outboxId: id, senderSession: sender, destinationSession: `${node}@rig`, body: `message ${id} from ${sender}` }, binding(node), false, opts);
    return id;
  };
  const held = (node = "seat-a") => outbox.heldForNode(node, 1000).items.map((item) => ({
    id: item.outboxId, sender: item.senderSession, coalesced: (item as { coalesced?: { count: number; outboxIds: string[] } }).coalesced,
  }));
  const quotaCode = (fn: () => unknown) => { try { fn(); return "ok"; } catch (error) { return (error as OutboxHandlerError).code; } };
  /** Fill seat-a to its 100-message quota with distinct senders; `busy` holds one of them. */
  const fill = (busy?: string) => {
    const own = busy ? hold(busy) : undefined;
    for (let i = busy ? 1 : 0; i < 100; i++) hold(`peer-${i}@rig`);
    expect(outbox.retentionUsage("seat-a").count).toBe(100);
    return own;
  };

  it("a sender's newest held message retires its earlier ones into itself and names them, below the quota too", () => {
    const first = hold("busy@other-host");
    const second = hold("busy@other-host");
    const third = hold("busy@other-host");

    expect(held()).toEqual([{ id: third, sender: "busy@other-host", coalesced: { count: 2, outboxIds: [first, second] } }]);
    expect(outbox.getById(first)).toMatchObject({
      deliveryState: "retired", retiredBy: COALESCE_ACTOR, retirementReason: `coalesced into ${third}`, body: `message ${first} from busy@other-host`,
    });
    expect(outbox.coalescedInto(third)).toEqual([first, second]);
    expect(outbox.coalescedInto(second)).toEqual([]);
  });

  it("one sender can't fill the quota: a hundred messages from it hold one record", () => {
    for (let i = 0; i < 100; i++) hold("busy@other-host");
    expect(outbox.retentionUsage("seat-a").count).toBe(1);
    expect(quotaCode(() => hold("someone-new@rig"))).toBe("ok");
  });

  it("at a full quota, a sender that holds a message there takes its place; one that holds nothing is refused", () => {
    const earlier = fill("busy@other-host")!;

    const newest = hold("busy@other-host");
    expect(outbox.retentionUsage("seat-a").count).toBe(100);
    expect(outbox.coalescedInto(newest)).toEqual([earlier]);

    expect(quotaCode(() => hold("newcomer@rig"))).toBe("retained_quota_full");
    expect(held().filter((row) => row.id !== newest).every((row) => row.coalesced === undefined)).toBe(true);
  });

  it("never coalesces the other parts of the same send, and their next send names them", () => {
    const parts = ["part-1", "part-2"];
    for (const id of parts) hold("peer@rig", "seat-a", { sameSend: parts }, id);
    expect(held().map((row) => row.id)).toEqual(parts);

    const later = ["part-3", "part-4"];
    for (const id of later) hold("peer@rig", "seat-a", { sameSend: later }, id);

    expect(held().map((row) => row.id)).toEqual(later);
    expect(outbox.coalescedInto("part-3")).toEqual(parts);
    expect(outbox.coalescedInto("part-4")).toEqual([]);
  });

  it("a committed wake is never refused and takes its sender's place; the sender's next message coalesces it like any other", () => {
    const earlier = fill("busy@other-host")!;
    outbox.record({ outboxId: "committed", senderSession: "busy@other-host", destinationSession: "seat-a@rig", body: "committed" });
    outbox.claimForDelivery("committed");
    outbox.retain({ outboxId: "committed", senderSession: "busy@other-host", destinationSession: "seat-a@rig", body: "committed" }, binding("seat-a"), true);
    expect(outbox.coalescedInto("committed")).toEqual([earlier]);

    const later = hold("busy@other-host");
    expect(outbox.coalescedInto(later)).toEqual([earlier, "committed"]);
    expect(outbox.getById("committed")).toMatchObject({ deliveryState: "retired", body: "committed" });
  });

  it("a message that settles as held late never hides a newer one from the same sender: it joins the newest instead", () => {
    // A committed wake staged first, held only after the sender's next message was.
    outbox.record({ outboxId: "late-wake", senderSession: "busy@other-host", destinationSession: "seat-a@rig", body: "staged first" });
    const newer = hold("busy@other-host");
    outbox.claimForDelivery("late-wake");
    outbox.retain({ outboxId: "late-wake", senderSession: "busy@other-host", destinationSession: "seat-a@rig", body: "staged first" }, binding("seat-a"), true);

    expect(held().map((row) => row.id)).toEqual([newer]);
    expect(outbox.coalescedInto(newer)).toEqual(["late-wake"]);
    expect(outbox.getById("late-wake")).toMatchObject({ deliveryState: "retired", retirementReason: `coalesced into ${newer}` });
  });

  it("an older message that settles as held late joins the newest without breaking up a newer multipart send", () => {
    // A committed wake staged first; then the sender's next send is held as two parts; then the wake settles as held.
    outbox.record({ outboxId: "late-wake", senderSession: "busy@other-host", destinationSession: "seat-a@rig", body: "staged first" });
    const parts = ["part-1", "part-2"];
    for (const id of parts) hold("busy@other-host", "seat-a", { sameSend: parts }, id);
    outbox.claimForDelivery("late-wake");
    outbox.retain({ outboxId: "late-wake", senderSession: "busy@other-host", destinationSession: "seat-a@rig", body: "staged first" }, binding("seat-a"), true);

    expect(held().map((row) => row.id)).toEqual(parts);
    expect(outbox.coalescedInto("part-2")).toEqual(["late-wake"]);
    expect(outbox.getById("part-1")).toMatchObject({ deliveryState: "retained" });
    expect(outbox.getById("late-wake")).toMatchObject({ deliveryState: "retired", retirementReason: "coalesced into part-2" });
  });

  it("a draft-aware attempt that settles as held late keeps a newer multipart send together too", () => {
    // The attempt is staged and moves on to sending; the sender's next send is held as two parts; then the attempt
    // settles as held (retained without coalescing, then coalesceSettled, as the draft-aware path does).
    outbox.record({ outboxId: "attempt", senderSession: "busy@other-host", destinationSession: "seat-a@rig", body: "attempt" });
    outbox.claimForDelivery("attempt");
    const parts = ["part-1", "part-2"];
    for (const id of parts) hold("busy@other-host", "seat-a", { sameSend: parts }, id);
    outbox.retain({ outboxId: "attempt", senderSession: "busy@other-host", destinationSession: "seat-a@rig", body: "attempt" }, binding("seat-a"), false, { coalesce: false });
    outbox.coalesceSettled("attempt", ["attempt"]);

    expect(held().map((row) => row.id)).toEqual(parts);
    expect(outbox.coalescedInto("part-2")).toEqual(["attempt"]);
    expect(outbox.getById("part-1")).toMatchObject({ deliveryState: "retained" });
  });

  it("an urgent held message coalesced under a later routine one carries its marking to the newest", () => {
    outbox.retain({ outboxId: "urgent", senderSession: "peer@rig", destinationSession: "seat-a@rig", body: "urgent", urgency: "urgent" }, binding("seat-a"));
    const routine = hold("peer@rig");
    expect(outbox.coalescedInto(routine)).toEqual(["urgent"]);
    expect(outbox.getById(routine)).toMatchObject({ urgency: "urgent" });
    expect(outbox.getById(hold("other@rig"))).toMatchObject({ urgency: "routine" });
  });

  it("a hand retirement whose reason reads the same is neither listed as coalesced nor rewritten", () => {
    // Same sender, same seat, the reason a person typed reads exactly like the link to the next message.
    const handRetired = hold("peer@rig");
    outbox.retire(handRetired, "person@rig", "coalesced into held-2");
    const target = hold("peer@rig");
    expect(target).toBe("held-2");

    expect(outbox.coalescedInto(target)).toEqual([]);
    expect(held().find((row) => row.id === target)?.coalesced).toBeUndefined();

    // Coalescing held-2 repoints its links; the hand retirement is not one of them.
    const newest = hold("peer@rig");
    expect(outbox.coalescedInto(newest)).toEqual([target]);
    expect(outbox.getById(handRetired)).toMatchObject({ retiredBy: "person@rig", retirementReason: "coalesced into held-2" });
  });

  it("leaves an unattributed sender and a watchdog's reminders to the quota as before", () => {
    for (const sender of ["unknown", "watchdog@system"]) {
      const db2 = cloneAllMigrationsTestDb(); const o = new OutboxHandler(db2);
      for (let i = 0; i < 100; i++) o.retain({ outboxId: `x-${i}`, senderSession: sender, destinationSession: "s@rig", body: "x" }, binding("s"));
      expect(o.retentionUsage("s").count).toBe(100);
      expect(quotaCode(() => o.retain({ outboxId: "x-100", senderSession: sender, destinationSession: "s@rig", body: "x" }, binding("s")))).toBe("retained_quota_full");
      db2.close();
    }
  });

  it("a draft-aware attempt coalesces only when it settles as held, and its sender's held message counts as its room", () => {
    const earlier = fill("busy@other-host")!;

    const attempt = hold("busy@other-host", "seat-a", { coalesce: false });
    expect(outbox.getById(earlier)?.deliveryState).toBe("retained");
    expect(outbox.coalescedInto(attempt)).toEqual([]);

    outbox.coalesceSettled(attempt, [attempt]);
    expect(outbox.coalescedInto(attempt)).toEqual([earlier]);
    expect(outbox.retentionUsage("seat-a").count).toBe(100);
    expect(quotaCode(() => hold("newcomer@rig", "seat-a", { coalesce: false }))).toBe("retained_quota_full");
  });

  it("the queue's draft-aware capacity check follows the same rule", () => {
    const earlier = fill("busy@other-host")!;
    expect(quotaCode(() => outbox.assertRetentionCapacity("seat-a", "wake", "busy@other-host", ["wake-intent-q1"]))).toBe("ok");
    expect(quotaCode(() => outbox.assertRetentionCapacity("seat-a", "wake", "newcomer@rig", ["wake-intent-q2"]))).toBe("retained_quota_full");
    expect(quotaCode(() => outbox.assertRetentionCapacity("seat-a", "wake", "busy@other-host", [earlier]))).toBe("retained_quota_full");
    expect(quotaCode(() => outbox.assertRetentionCapacity("seat-a", "wake"))).toBe("retained_quota_full");
  });
});

describe("#5196: a queue wake folded into a later one stays listed while its task waits", () => {
  const setup = () => {
    const db = cloneAllMigrationsTestDb();
    const outbox = new OutboxHandler(db);
    const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    const make = async () => (await repo.create({ sourceSession: "lead@rig", destinationSession: "seat-a@rig", body: "work", nudge: false })).qitemId;
    const hold = (qitemId: string, id = `wake-intent-${qitemId}`) => outbox.retain({ outboxId: id, senderSession: "lead@rig",
      destinationSession: "seat-a@rig", body: `wake ${id}`, auditPointer: qitemId }, binding("seat-a"));
    return { db, outbox, repo, make, hold };
  };

  it("lists each folded wake whose task is still pending and unclaimed at the seat, after the newest is read too, and drops a claimed one", async () => {
    const { db, outbox, repo, make, hold } = setup();
    try {
      const a = await make(), b = await make(), c = await make();
      hold(a); hold(b); hold(c); // one sender: the newest, c's, folds a's and b's into itself (#2430), unchanged
      const page = outbox.heldForNode("seat-a", 100);
      expect(page.items.map((item) => item.outboxId)).toEqual([`wake-intent-${c}`]);
      expect(page.total).toBe(1);
      expect(page.foldedWakes).toEqual([a, b].map((id) => ({ outboxId: `wake-intent-${id}`, qitemId: id, foldedInto: `wake-intent-${c}`, read: `rig queue show ${id}` })));
      expect(page).toMatchObject({ foldedTotal: 2, foldedTruncated: false });
      expect(outbox.retentionUsage("seat-a").count).toBe(1); // listing them takes no quota
      // The newest is read and retired: nothing held names a or b, and they're still listed.
      outbox.retire(`wake-intent-${c}`, "seat-a@rig", "read it");
      expect(outbox.heldForNode("seat-a", 100).foldedWakes?.map((f) => f.qitemId)).toEqual([a, b]);
      // A claimed task is picked up: it drops out.
      repo.claim({ qitemId: a, destinationSession: "seat-a@rig" });
      expect(outbox.heldForNode("seat-a", 100).foldedWakes?.map((f) => f.qitemId)).toEqual([b]);
      expect(rowWakeAtSeat(db, b, "seat-a@rig")).toEqual({ state: "folded", into: `wake-intent-${c}` });
      expect(rowWakeAtSeat(db, c, "seat-a@rig")).toEqual({ state: "retired" });
      expect(rowWakeAtSeat(db, "qitem-none", "seat-a@rig")).toEqual({ state: "none" });
    } finally {
      db.close();
    }
  });

  it("pages folded tasks past the page size with their own totals, one entry per task by its newest wake", async () => {
    const { db, outbox, make, hold } = setup();
    try {
      const a = await make(), b = await make(), c = await make();
      // a has two wakes (its create wake, then an unpark wake): both fold, and a is named once, by the newer.
      hold(a); hold(a, "wake-intent-blocker-1"); hold(b); hold(c);
      outbox.retire(`wake-intent-${c}`, "seat-a@rig", "read it"); // the surviving held message is gone too
      const first = outbox.heldForNode("seat-a", 1, 0);
      expect(first).toMatchObject({ items: [], total: 0, truncated: false, foldedTotal: 2, foldedTruncated: true });
      expect(first.foldedWakes).toEqual([{ outboxId: "wake-intent-blocker-1", qitemId: a, foldedInto: `wake-intent-${c}`, read: `rig queue show ${a}` }]);
      const second = outbox.heldForNode("seat-a", 1, 1);
      expect(second).toMatchObject({ foldedTotal: 2, foldedTruncated: false });
      expect(second.foldedWakes?.map((f) => f.qitemId)).toEqual([b]);
      expect(outbox.heldForNode("seat-a", 1, 2)).toMatchObject({ foldedWakes: [], foldedTotal: 2, foldedTruncated: false });
    } finally {
      db.close();
    }
  });

  it("says so when the folded list or a task's wake can't be read, instead of an empty list or a hold", async () => {
    const { db, outbox, make, hold } = setup();
    try {
      const a = await make(), b = await make();
      hold(a); hold(b);
      // Only these reads fail (as a locked or damaged table would): the folded list's, and a task's wake state.
      const prepare = db.prepare.bind(db);
      const failing = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
        if (sql.includes("WITH latest") || sql.includes("WHERE audit_pointer = ? AND destination_session = ?")) throw new Error("database is locked");
        return prepare(sql);
      }) as typeof db.prepare);
      const page = outbox.heldForNode("seat-a", 100);
      expect(page.items.map((item) => item.outboxId)).toEqual([`wake-intent-${b}`]); // the held messages still list
      expect(page.foldedWakes).toBeUndefined();
      expect(page.foldedWakesError).toBe("Folded queue wakes couldn't be read (database is locked); rig queue list shows this seat's unclaimed work.");
      expect(rowWakeAtSeat(db, b, "seat-a@rig")).toEqual({ state: "unknown", error: "database is locked" });
      expect(rowWakeStillHeld(db, b, "seat-a@rig")).toBe(false); // unreadable isn't certified held, even for a held wake
      failing.mockRestore();
      expect(rowWakeStillHeld(db, b, "seat-a@rig")).toBe(true);
      expect(rowWakeStillHeld(db, "qitem-none", "seat-a@rig")).toBe(false); // nothing on record isn't a hold either
      expect(rowWakeAtSeat(db, a, "seat-a@rig")).toEqual({ state: "folded", into: `wake-intent-${b}` });
    } finally {
      db.close();
    }
  });

  it("a row's retry wake (sent when no wake intent was committed) reads like its wake intent: held, then folded and listed", async () => {
    const { db, outbox, make, hold } = setup();
    try {
      const a = await make(), b = await make();
      const retry = `${GUARD_NUDGE_PREFIX}${a}-0123abcd`;
      hold(a, retry);
      expect(rowWakeAtSeat(db, a, "seat-a@rig")).toEqual({ state: "held" });
      hold(b); // the same sender's later wake folds a's retry wake into itself (#2430)
      expect(rowWakeAtSeat(db, a, "seat-a@rig")).toEqual({ state: "folded", into: `wake-intent-${b}` });
      expect(outbox.heldForNode("seat-a", 100).foldedWakes).toEqual([{ outboxId: retry, qitemId: a, foldedInto: `wake-intent-${b}`, read: `rig queue show ${a}` }]);
    } finally {
      db.close();
    }
  });

  it("names a task only while its newest wake at the seat is the folded one: a later wake of it, delivered, takes it off the list", async () => {
    const { db, outbox, make, hold } = setup();
    try {
      const a = await make(), b = await make();
      hold(a); hold(b); // the same sender's later wake folds a's into itself (#2430)
      expect(outbox.heldForNode("seat-a", 100).foldedWakes?.map((f) => f.qitemId)).toEqual([a]);
      // a is woken again, and that wake is typed into the seat: a's newest wake there isn't the folded one any more.
      db.prepare(`INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, audit_pointer, delivery_state, ts_dispatched)
        VALUES (?, 'lead@rig', 'seat-a@rig', 'wake again', ?, 'delivered', ?)`).run(`wake-intent-${a}-again`, a, new Date(Date.now() + 1000).toISOString());
      const page = outbox.heldForNode("seat-a", 100);
      expect(page.foldedWakes).toBeUndefined();
      expect(page.foldedTotal).toBeUndefined();
      expect(page.items.map((item) => item.outboxId)).toEqual([`wake-intent-${b}`]); // b's held message still lists
    } finally {
      db.close();
    }
  });

  it("reads a task's wake by its newest wake at the seat, of any state: a later one delivered, under way, failed or unconfirmed isn't folded", async () => {
    const { db, outbox, make, hold } = setup();
    try {
      const a = await make(), b = await make(), c = await make();
      hold(a); hold(b); // the same sender's later wake folds a's into itself (#2430)
      expect(rowWakeAtSeat(db, a, "seat-a@rig")).toEqual({ state: "folded", into: `wake-intent-${b}` });
      const wake = db.prepare(`INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, audit_pointer, delivery_state, ts_dispatched)
        VALUES (?, 'lead@rig', 'seat-a@rig', 'wake again', ?, ?, ?)`);
      const later = new Date(Date.now() + 1000).toISOString();
      // a is woken again at the seat. Whatever that wake's state, it's a's newest there: a's wake isn't the folded one now,
      // which is also why the held messages' folded list leaves a out.
      wake.run(`wake-intent-${a}-again`, a, "pending", later);
      for (const delivery of ["pending", "sending", "delivered", "failed", "indeterminate"] as const) {
        db.prepare("UPDATE outbox_entries SET delivery_state = ? WHERE outbox_id = ?").run(delivery, `wake-intent-${a}-again`);
        expect(rowWakeAtSeat(db, a, "seat-a@rig")).toEqual({ state: "newest", delivery });
        expect(rowWakeStillHeld(db, a, "seat-a@rig")).toBe(false);
        expect(outbox.heldForNode("seat-a", 100).foldedWakes).toBeUndefined();
      }
      // A delivery state OpenRig doesn't write can't be read as any of those.
      db.prepare("UPDATE outbox_entries SET delivery_state = 'bogus' WHERE outbox_id = ?").run(`wake-intent-${a}-again`);
      expect(rowWakeAtSeat(db, a, "seat-a@rig")).toEqual({ state: "unknown", error: `unrecognised delivery state "bogus"` });
      // A wake of the task still held at the seat is a hold, whatever came after it.
      wake.run(`wake-intent-${b}-again`, b, "delivered", later);
      expect(rowWakeAtSeat(db, b, "seat-a@rig")).toEqual({ state: "held" });
      expect(rowWakeStillHeld(db, b, "seat-a@rig")).toBe(true);
      // A task with only a delivered wake on record there has a wake on record.
      wake.run(`wake-intent-${c}`, c, "delivered", later);
      expect(rowWakeAtSeat(db, c, "seat-a@rig")).toEqual({ state: "newest", delivery: "delivered" });
    } finally {
      db.close();
    }
  });

  it("a task whose newest wake at the seat isn't held or retired is told what that wake did, with no foldedWakes pointer", () => {
    for (const [delivery, did] of [["pending", "is under way"], ["sending", "is under way"], ["delivered", "was delivered"], ["failed", "failed"],
      ["indeterminate", "may have been delivered"]] as const) {
      const at = { state: "newest", delivery } as const;
      expect(unheldWakeWords(at, "qitem-a", "seat-a@rig")).toBe(`the newest wake for qitem-a at seat-a@rig ${did}, so its hold isn't confirmed `
        + "and it's treated as unclaimed work (rig queue show qitem-a)");
      const claimed = unheldWakeWords(at, "qitem-a", "seat-a@rig", true);
      expect(claimed).toBe(`the newest wake for qitem-a at seat-a@rig ${did}, so its hold isn't confirmed; seat-a@rig keeps its claim on it `
        + "(rig queue show qitem-a)");
      expect(claimed).not.toMatch(/unclaimed|folded/);
    }
  });

  it("a claimed row whose wake isn't held keeps its claim in the words, with no unclaimed wait or foldedWakes pointer", () => {
    for (const at of [{ state: "folded", into: "wake-intent-x" }, { state: "retired" }, { state: "none" }, { state: "unknown", error: "locked" }] as const) {
      const words = unheldWakeWords(at, "qitem-a", "seat-a@rig", true) ?? "";
      expect(words).toContain("seat-a@rig keeps its claim");
      expect(words).not.toMatch(/unclaimed|foldedWakes/);
      expect(unheldWakeWords(at, "qitem-a", "seat-a@rig")).toMatch(/unclaimed/); // an unclaimed row reads as before
    }
    expect(unheldWakeWords({ state: "held" }, "qitem-a", "seat-a@rig", true)).toBeNull();
  });
});
