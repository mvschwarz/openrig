// Live's catch-up and replay read (GET /api/events/page): bounded JSON pages of stored events from a seq or a time, filtered by type,
// with the cursor for the next page; and seqAtOrAfter, the time-to-seq lookup it uses.
import { describe, it, expect } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { seqAtOrAfter } from "../src/routes/events.js";

describe("GET /api/events/page", () => {
  it("pages from a seq or a time, keeps only the asked types, and says where to go on", async () => {
    const db = createFullTestDb();
    const { app, eventBus } = createTestApp(db);
    const emit = (n: number) => eventBus.emit({ type: n % 2 ? "queue.created" : "rig.created", qitemId: `q${n}`, rigId: "r", sourceSession: "a@t", destinationSession: "b@t", priority: "routine", tier: null, summary: `s${n}` } as never);
    for (let n = 1; n <= 7; n++) emit(n);
    db.prepare("UPDATE events SET created_at = '2026-12-20 01:00:00' WHERE seq <= 3").run();
    db.prepare("UPDATE events SET created_at = '2026-12-20 02:00:00' WHERE seq > 3").run();

    let r = await (await app.request("/api/events/page?after=0&types=queue.&limit=2")).json() as { events: { seq: number; type: string }[]; next: number; more: boolean };
    expect(r.events.map((e) => e.type)).toEqual(["queue.created", "queue.created"]);
    expect(r.more).toBe(true);
    r = await (await app.request(`/api/events/page?after=${r.next}&types=queue.&limit=2`)).json() as typeof r;
    expect(r.events.length).toBe(2);
    r = await (await app.request(`/api/events/page?after=${r.next}&types=queue.`)).json() as typeof r;
    expect([r.events.length, r.more]).toEqual([0, false]);

    expect(seqAtOrAfter(eventBus, Date.parse("2026-12-20T01:30:00Z"))).toBe(4);
    const since = await (await app.request("/api/events/page?since=2026-12-20T01:30:00Z")).json() as typeof r;
    expect(since.events[0]!.seq).toBe(4);
    const until = await (await app.request("/api/events/page?after=0&until=2026-12-20T01:30:00Z")).json() as typeof r;
    expect(until.events.map((e) => e.seq)).toEqual([1, 2, 3]);
    const none = await (await app.request("/api/events/page")).json() as typeof r;
    expect([none.events.length, none.more]).toEqual([0, false]);   // no start: from now, nothing yet
    db.close();
  });

  it("seqAtOrAfter walks back across a clock that stepped back, to the earliest event at or after the time within its bound", async () => {
    const db = createFullTestDb();
    const { app, eventBus } = createTestApp(db);
    for (let n = 1; n <= 6; n++) eventBus.emit({ type: "queue.created", qitemId: `q${n}`, sourceSession: "a@t", destinationSession: "b@t", priority: "routine", tier: null, summary: null } as never);
    // seq 1-2 at 01:00, then the clock stepped back: seq 3 at 00:30 (before the time asked), seq 4-6 at 02:00. Asked from 00:45, halving
    // lands on 4; the events at 01:00 (1, 2) sit behind the dip at 3 and must not be left out.
    db.prepare("UPDATE events SET created_at = '2026-12-20 01:00:00' WHERE seq <= 2").run();
    db.prepare("UPDATE events SET created_at = '2026-12-20 00:30:00' WHERE seq = 3").run();
    db.prepare("UPDATE events SET created_at = '2026-12-20 02:00:00' WHERE seq > 3").run();
    expect(seqAtOrAfter(eventBus, Date.parse("2026-12-20T00:45:00Z"))).toBe(1);
    const page = await (await app.request("/api/events/page?since=2026-12-20T00:45:00Z")).json() as { events: { seq: number }[] };
    expect(page.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);   // the dip's own event (3) rides along: history, never a gap
    db.close();
  });

  it("says when the range it was asked for began below the events retention floor (pruned), so a reader treats history as incomplete", async () => {
    const db = createFullTestDb();
    const { app, eventBus } = createTestApp(db);
    for (let n = 1; n <= 4; n++) eventBus.emit({ type: "queue.created", qitemId: `q${n}`, sourceSession: "a@t", destinationSession: "b@t", priority: "routine", tier: null, summary: null } as never);
    let r = await (await app.request("/api/events/page?after=0")).json() as { floor: number; pruned: boolean };
    expect([r.floor, r.pruned]).toEqual([0, false]);
    db.prepare("INSERT INTO events_retention_marks (id, low_water_seq, resume_seq, prunable_types, updated_at) VALUES (1, 2, NULL, '[]', '2026-12-20 00:00:00') ON CONFLICT(id) DO UPDATE SET low_water_seq = 2").run();
    r = await (await app.request("/api/events/page?after=0")).json() as typeof r;
    expect([r.floor, r.pruned]).toEqual([2, true]);
    r = await (await app.request("/api/events/page?after=3")).json() as typeof r;
    expect(r.pruned).toBe(false);
    db.close();
  });
});
