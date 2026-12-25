import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { streamItemsSchema } from "../src/db/migrations/023_stream_items.js";
import { EventBus } from "../src/domain/event-bus.js";
import { StreamStore } from "../src/domain/stream-store.js";
import { syncNetworkDecisions } from "../src/domain/network/network-decisions.js";
import { readHubDecisions, HubError, type HubDecision } from "../src/domain/network/hub-client.js";

const NET = "netaaaaaaaaaaaaaaaaaaaaaaaaaa";
const record = (n: number, extra: Partial<HubDecision> = {}): HubDecision => ({
  schema: "openrig.decision/v1", id: `decision-20261225-10${String(n).padStart(2, "0")}-refund-window`, title: "Refund window: 30 days",
  decision: "Keep the refund window at 30 days", reason: null, kind: "standing", decidedBy: { name: "June", entityId: `person-june@n-${NET}` },
  at: `2026-12-25T10:${String(n).padStart(2, "0")}:00.000Z`, scope: { network: NET }, source: { network: NET, via: "chat", app: "claude" }, words: null, ...extra,
});

/** A hub that keeps the given decisions and answers rig_decisions as the network hub does: oldest first after `since`, 200 at most. */
function hubOf(all: HubDecision[]) {
  const asked: Array<string | undefined> = [];
  return { asked, decisions: async (since?: string) => { asked.push(since); return all.filter((d) => !since || d.at > since).slice(0, 200); } };
}

describe("a network's decisions in this machine's stream", () => {
  let db: Database.Database;
  let stream: StreamStore;
  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, streamItemsSchema]);
    stream = new StreamStore(db, new EventBus(db));
  });
  afterEach(() => db.close());

  it("copies each as the decisions skill reads one: tagged decision, its own id, its record with the network", async () => {
    const hub = hubOf([record(1)]);
    expect(await syncNetworkDecisions(stream, { networkId: NET, localSession: "lead@lab" }, hub)).toBe(1);
    const items = stream.list({ hintTag: "decision" });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.streamItemId).toBe(record(1).id);
    expect(item.hintType).toBe("decision");
    expect(item.hintTags).toEqual(["decision", `network:${NET}`]);
    const body = JSON.parse(item.body);
    // The skill's own test: schema, the record's id equal to the stream item's, a title and a decision.
    expect(body).toEqual(record(1));
    expect(body.id).toBe(item.streamItemId);
  });

  it("writes each once: a second pass reads only newer ones, and a fresh read of them all leaves one row each", async () => {
    const all = [record(1)];
    const hub = hubOf(all);
    const binding = { networkId: NET, localSession: "lead@lab" };
    await syncNetworkDecisions(stream, binding, hub);
    all.push(record(2));
    expect(await syncNetworkDecisions(stream, binding, hub)).toBe(1);
    expect(hub.asked).toEqual([undefined, record(1).at]);
    // A daemon that restarts (a new stream object over the same database) reads them all again, and the stream keeps one of each.
    const again = new StreamStore(db, new EventBus(db));
    expect(await syncNetworkDecisions(again, binding, hubOf(all))).toBe(2);
    expect(stream.list({ hintTag: "decision" }).map((i) => i.streamItemId).sort()).toEqual([record(1).id, record(2).id]);
  });

  it("pages past 200, and keeps no record of another network", async () => {
    const many = Array.from({ length: 250 }, (_, n) => record(0, { id: `decision-20261225-1000-d${n}`, at: new Date(Date.UTC(2026, 11, 25, 10, 0, n)).toISOString() }));
    many.push(record(59, { id: "decision-20261225-1059-elsewhere", at: "2026-12-25T11:00:00.000Z", scope: { network: "netbbbbbbbbbbbbbbbbbbbbbbbbbb" } }));
    expect(await syncNetworkDecisions(stream, { networkId: NET, localSession: "s@r" }, hubOf(many))).toBe(250);
    expect(stream.list({ hintTag: "decision", limit: 500 })).toHaveLength(250);
  });

  it("says so when another network's decision already has the id, and keeps the first", async () => {
    const lines: string[] = [];
    await syncNetworkDecisions(stream, { networkId: "netbbbbbbbbbbbbbbbbbbbbbbbbbb", localSession: "s@r" },
      hubOf([record(1, { scope: { network: "netbbbbbbbbbbbbbbbbbbbbbbbbbb" }, decision: "Keep it at 14 days" })]));
    await syncNetworkDecisions(stream, { networkId: NET, localSession: "s@r" }, hubOf([record(1)]), () => true, (l) => lines.push(l));
    expect(lines).toEqual([`network decision ${record(1).id} from ${NET} wasn't copied: the stream already has a different item with that id`]);
    expect(JSON.parse(stream.getById(record(1).id)!.body).decision).toBe("Keep it at 14 days");
    // The same decision again is no news.
    await syncNetworkDecisions(stream, { networkId: "netbbbbbbbbbbbbbbbbbbbbbbbbbb", localSession: "s@r" },
      hubOf([record(1, { scope: { network: "netbbbbbbbbbbbbbbbbbbbbbbbbbb" }, decision: "Keep it at 14 days" })]), () => true, (l) => lines.push(l));
    expect(lines).toHaveLength(1);
  });

  it("stops when a full page doesn't move past the cursor, and reads at most 50 pages a pass", async () => {
    const lines: string[] = [];
    const same = Array.from({ length: 200 }, (_, n) => record(0, { id: `decision-20261225-1000-s${n}` }));
    let calls = 0;
    const stuck = { decisions: async () => { calls++; return same; } };
    expect(await syncNetworkDecisions(stream, { networkId: NET, localSession: "s@r" }, stuck, () => true, (l) => lines.push(l))).toBe(400);
    expect(calls).toBe(2);   // the first page moves the cursor; the second, the same page again, doesn't
    expect(lines).toEqual([`network decisions from ${NET}: the hub's page didn't move past ${record(0).at}, so reading stopped this pass`]);
    // A hub with more than 50 full pages, each moving on: 50 pages this pass, then it stops and says so.
    let page = 0;
    const endless = { decisions: async () => { page++; return Array.from({ length: 200 }, (_, n) => record(0, { id: `decision-20261225-1000-p${page}-${n}`, at: new Date(Date.UTC(2026, 0, 1) + page * 1000 + n).toISOString() })); } };
    const other = new StreamStore(db, new EventBus(db)), more: string[] = [];
    await syncNetworkDecisions(other, { networkId: NET, localSession: "s@r" }, endless, () => true, (l) => more.push(l));
    expect(page).toBe(50);
    expect(more).toEqual([`network decisions from ${NET}: 50 pages read this pass; the rest come next pass`]);
  });

  it("never takes a time that isn't ISO as its cursor", async () => {
    const hub = hubOf([record(1, { at: "yesterday" })]);
    await syncNetworkDecisions(stream, { networkId: NET, localSession: "s@r" }, hub);
    await syncNetworkDecisions(stream, { networkId: NET, localSession: "s@r" }, hub);
    expect(hub.asked).toEqual([undefined, undefined]);
  });

  it("does nothing without a network id, or with a hub that doesn't offer decisions", async () => {
    expect(await syncNetworkDecisions(stream, { networkId: null, localSession: "s@r" }, hubOf([record(1)]))).toBe(0);
    expect(await syncNetworkDecisions(stream, { networkId: NET, localSession: "s@r" }, {})).toBe(0);
    expect(stream.list({ hintTag: "decision" })).toHaveLength(0);
  });
});

describe("rig_decisions' answer", () => {
  it("keeps what reads as a decision and leaves the rest out; an answer with no list can't be read", () => {
    expect(readHubDecisions({ decisions: [record(1), { schema: "other", id: "decision-x" }, { ...record(2), id: "../etc" }, null] })).toEqual([record(1)]);
    expect(() => readHubDecisions({ text: "no" })).toThrow(HubError);
  });
});
