import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { streamItemsSchema } from "../src/db/migrations/023_stream_items.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { inboxEntriesSchema } from "../src/db/migrations/026_inbox_entries.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { i3IdentityProvenanceSchema } from "../src/db/migrations/067_i3_identity_provenance.js";
import { EventBus } from "../src/domain/event-bus.js";
import { StreamStore } from "../src/domain/stream-store.js";
import { streamRoutes } from "../src/routes/stream.js";
import { deriveCanonicalSessionName } from "../src/domain/session-name.js";
import { expectLimitParsing } from "./helpers/limit-query-cases.js";

function buildApp(opts: { eventBus: EventBus; streamStore: StreamStore }): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("eventBus" as never, opts.eventBus);
    c.set("streamStore" as never, opts.streamStore);
    await next();
  });
  app.route("/api/stream", streamRoutes());
  return app;
}

describe("stream routes", () => {
  let db: Database.Database;
  let bus: EventBus;
  let store: StreamStore;
  let app: Hono;

  beforeEach(() => {
    db = createDb();
    migrate(db, [
      coreSchema,
      eventsSchema,
      streamItemsSchema,
      // 067's 4 ALTERs need their base tables present in this DB
      queueItemsSchema,
      queueTransitionsSchema,
      inboxEntriesSchema,
      outboxEntriesSchema,
      i3IdentityProvenanceSchema, // P21 §4 era-stamp column on stream_items (+ the other spine stores)
    ]);
    bus = new EventBus(db);
    store = new StreamStore(db, bus);
    app = buildApp({ eventBus: bus, streamStore: store });
  });

  afterEach(() => db.close());

  it("POST /api/stream/emit creates and returns the item", async () => {
    const res = await app.request("/api/stream/emit", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "alice@rig" }, // P21 I3: source from the transport header
      body: JSON.stringify({
        sourceSession: "alice@rig",
        body: "hello",
        hintDestination: "bob@rig",
        interrupt: true,
      }),
    });
    expect(res.status).toBe(201);
    const data = (await res.json()) as { streamItemId: string; body: string; interrupt: boolean };
    expect(data.body).toBe("hello");
    expect(data.interrupt).toBe(true);
    expect(data.streamItemId).toMatch(/^[0-9A-Z]{26}$/);
  });

  it("POST /api/stream/emit rejects missing body (source is header-derived; missing-source is the 401 path)", async () => {
    const res = await app.request("/api/stream/emit", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "alice@rig" },
      body: JSON.stringify({ sourceSession: "alice@rig" }),
    });
    expect(res.status).toBe(400);
    const data = (await res.json()) as { error: string };
    expect(data.error).toMatch(/body/);
  });

  // P21 I3 — stream emit was an allow-all body-supplied sourceSession site; I3 derives it from the header.
  it("emit — header absent + body sourceSession → delivers under the claimed actor, stream_items claimed:v1", async () => {
    const res = await app.request("/api/stream/emit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceSession: "alice@rig", body: "hi" }),
    });
    expect(res.status).toBe(201);
    const { streamItemId } = (await res.json()) as { streamItemId: string };
    const row = db
      .prepare("SELECT source_session, identity_provenance FROM stream_items WHERE stream_item_id = ?")
      .get(streamItemId) as { source_session: string; identity_provenance: string | null } | undefined;
    expect(row?.source_session).toBe("alice@rig");
    expect(row?.identity_provenance).toBe("claimed:v1");
  });

  it("emit — header present + differing body sourceSession → wire supersedes (source alice@rig, transport:v1); 409 retired", async () => {
    const res = await app.request("/api/stream/emit", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "alice@rig" },
      body: JSON.stringify({ sourceSession: "evil@rig", body: "hi" }), // superseded by the wire identity
    });
    expect(res.status).toBe(201);
    const { streamItemId } = (await res.json()) as { streamItemId: string };
    const row = db
      .prepare("SELECT source_session, identity_provenance FROM stream_items WHERE stream_item_id = ?")
      .get(streamItemId) as { source_session: string; identity_provenance: string | null } | undefined;
    expect(row?.source_session).toBe("alice@rig");
    expect(row?.identity_provenance).toBe("transport:v1");
  });

  it("emit — derives source from the header + era-stamps stream_items transport:v1", async () => {
    const res = await app.request("/api/stream/emit", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "alice@rig" },
      body: JSON.stringify({ sourceSession: "alice@rig", body: "hi" }),
    });
    expect(res.status).toBe(201);
    const { streamItemId } = (await res.json()) as { streamItemId: string };
    const row = db
      .prepare("SELECT source_session, identity_provenance FROM stream_items WHERE stream_item_id = ?")
      .get(streamItemId) as { source_session: string; identity_provenance: string | null } | undefined;
    expect(row?.source_session).toBe("alice@rig");
    expect(row?.identity_provenance).toBe("transport:v1");
  });

  it("GET /api/stream/list refuses only a non-numeric or unbindable limit (#586)", async () => {
    for (const body of ["1", "2", "3"]) store.emit({ sourceSession: "alice@rig", body, hintDestination: "bob@rig" });
    await expectLimitParsing(app, "/api/stream/list");
  });

  it("GET /api/stream/list returns chronological items with filters", async () => {
    store.emit({ sourceSession: "alice@rig", body: "1", hintDestination: "bob@rig" });
    store.emit({ sourceSession: "carol@rig", body: "2", hintDestination: "bob@rig" });
    store.emit({ sourceSession: "alice@rig", body: "3" });

    const res = await app.request("/api/stream/list?sourceSession=alice@rig");
    expect(res.status).toBe(200);
    const data = (await res.json()) as Array<{ body: string }>;
    expect(data).toHaveLength(2);
    expect(data.map((i) => i.body)).toEqual(["1", "3"]);

    const filtered = await app.request("/api/stream/list?hintDestination=bob@rig");
    const filteredData = (await filtered.json()) as Array<{ body: string }>;
    expect(filteredData).toHaveLength(2);
  });

  it("GET /api/stream/list?direction=latest returns the newest active page chronologically", async () => {
    const items = Array.from({ length: 7 }, (_, index) =>
      store.emit({ sourceSession: "alice@rig", body: `item-${index + 1}` }),
    );

    const first = await app.request("/api/stream/list?limit=5&direction=latest");
    expect(first.status).toBe(200);
    expect(((await first.json()) as Array<{ body: string }>).map((item) => item.body)).toEqual([
      "item-3", "item-4", "item-5", "item-6", "item-7",
    ]);

    store.archive(items[6]!.streamItemId);
    const afterArchive = await app.request("/api/stream/list?limit=5&direction=latest");
    expect(((await afterArchive.json()) as Array<{ body: string }>).map((item) => item.body)).toEqual([
      "item-2", "item-3", "item-4", "item-5", "item-6",
    ]);
  });

  it("metadata lists preserve filters, order, pagination and archive visibility without body text", async () => {
    const emit = (streamItemId: string, sourceSession = "alice@rig", hintDestination = "bob@rig", hintTags = ["context"]) =>
      store.emit({ streamItemId, sourceSession, body: `private observation ${streamItemId}`,
        hintDestination, hintTags, hintType: "question", hintUrgency: "urgent", interrupt: true });
    const first = emit("first");
    const second = emit("second");
    const third = emit("third");
    const archived = emit("archived");
    emit("wrong-source", "carol@rig");
    emit("wrong-destination", "alice@rig", "dave@rig");
    emit("wrong-tag", "alice@rig", "bob@rig", ["context-extra"]);
    // Equal emission times exercise the sort-key tie break. Time-window endpoints are inclusive.
    db.prepare("UPDATE stream_items SET ts_emitted = ?").run("2026-08-03T09:00:00.000Z");
    db.prepare("UPDATE stream_items SET ts_emitted = ? WHERE stream_item_id = ?")
      .run("2026-08-03T10:00:00.000Z", third.streamItemId);
    store.archive(archived.streamItemId);
    const filters = "sourceSession=alice%40rig&hintDestination=bob%40rig&hintTag=context";
    const cases: Array<[string, string[]]> = [
      [filters, ["first", "second", "third"]],
      [`${filters}&limit=1`, ["first"]],
      [`${filters}&afterSortKey=${first.streamSortKey}&limit=1`, ["second"]],
      [`${filters}&afterSortKey=${second.streamSortKey}`, ["third"]],
      [`${filters}&afterSortKey=${third.streamSortKey}`, []],
      [`${filters}&direction=latest&limit=2`, ["second", "third"]],
      [`${filters}&since=2026-08-03T10:00:00Z&until=2026-08-03T10:00:00Z`, ["third"]],
      [`${filters}&includeArchived=true`, ["first", "second", "archived", "third"]],
    ];
    for (const [query, ids] of cases) {
      const res = await app.request(`/api/stream/list/metadata?${query}`);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain("private observation");
      expect(text).not.toMatch(/body|excerpt/i);
      const metadata: Array<Record<string, unknown>> = JSON.parse(text);
      expect(metadata.map(item => item.streamItemId)).toEqual(ids);
      const full = await app.request(`/api/stream/list?${query}`);
      const items: Array<Record<string, unknown>> = await full.json();
      expect(items.map(item => item.streamItemId)).toEqual(ids);
      expect(items.every(item => typeof item.body === "string")).toBe(true);
      expect(metadata).toEqual(items.map(item => ({
        streamItemId: item.streamItemId, tsEmitted: item.tsEmitted, streamSortKey: item.streamSortKey,
        sourceSession: item.sourceSession, format: item.format, hintType: item.hintType,
        hintUrgency: item.hintUrgency, hintDestination: item.hintDestination, hintTags: item.hintTags,
        interrupt: item.interrupt, archivedAt: item.archivedAt,
      })));
    }
  });

  it("metadata lists omit truncated bodies and keep full reads unchanged", async () => {
    const item = store.emit({ sourceSession: "alice@rig", body: "private-observation".repeat(2000) });
    const res = await app.request("/api/stream/list/metadata");
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).not.toMatch(/body|excerpt|private-observation|truncated by OpenRig/i);
    expect(JSON.parse(text)).toEqual([{
      streamItemId: item.streamItemId, tsEmitted: item.tsEmitted, streamSortKey: item.streamSortKey,
      sourceSession: "alice@rig", format: "text", hintType: null, hintUrgency: null,
      hintDestination: null, hintTags: null, interrupt: false, archivedAt: null,
    }]);
    const full = await app.request(`/api/stream/${item.streamItemId}`);
    expect(await full.json()).toMatchObject({ body: item.body });
  });

  it("metadata lists keep list validation and expired-cursor errors", async () => {
    for (const query of ["limit=invalid", "direction=sideways", "direction=latest&afterSortKey=k1",
      "since=not-a-time", "until=not-a-time", "since=2026-02-30T00:00:00Z",
      "until=2026-08-03T09:00:00.0009Z",
      "since=2026-08-03T10:00:00Z&until=2026-08-03T09:00:00Z", "afterSortKey=missing"]) {
      const full = await app.request(`/api/stream/list?${query}`);
      const metadata = await app.request(`/api/stream/list/metadata?${query}`);
      expect(metadata.status).toBe(query === "afterSortKey=missing" ? 410 : 400);
      expect(metadata.status).toBe(full.status);
      expect(await metadata.json()).toEqual(await full.json());
    }
  });

  it("GET /api/stream/list rejects invalid or ambiguous direction input", async () => {
    expect((await app.request("/api/stream/list?direction=sideways")).status).toBe(400);
    expect((await app.request("/api/stream/list?direction=latest&afterSortKey=k1")).status).toBe(400);
  });

  it("GET /api/stream/list wires exact tag and canonicalized inclusive ISO time filters", async () => {
    const lower = store.emit({ sourceSession: "alice@rig", body: "lower", hintTags: ["context"] });
    const upper = store.emit({ sourceSession: "alice@rig", body: "upper", hintTags: ["context"] });
    const wrongTag = store.emit({ sourceSession: "alice@rig", body: "wrong-tag", hintTags: ["context-extra"] });
    const wrongSource = store.emit({ sourceSession: "bob@rig", body: "wrong-source", hintTags: ["context"] });
    const outsideWindow = store.emit({ sourceSession: "alice@rig", body: "outside-window", hintTags: ["context"] });
    const setTime = db.prepare("UPDATE stream_items SET ts_emitted = ? WHERE stream_item_id = ?");
    setTime.run("2026-08-03T09:00:00.000Z", lower.streamItemId);
    setTime.run("2026-08-03T10:00:00.000Z", upper.streamItemId);
    setTime.run("2026-08-03T09:30:00.000Z", wrongTag.streamItemId);
    setTime.run("2026-08-03T09:45:00.000Z", wrongSource.streamItemId);
    setTime.run("2026-08-03T10:00:00.001Z", outsideWindow.streamItemId);

    const res = await app.request(
      "/api/stream/list?sourceSession=alice%40rig&hintTag=context&since=2026-08-03T11%3A00%3A00%2B02%3A00&until=2026-08-03T06%3A00%3A00-04%3A00",
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as Array<{ body: string }>).map((item) => item.body)).toEqual(["lower", "upper"]);
  });

  it("GET /api/stream/list rejects invalid time windows", async () => {
    const invalidSince = await app.request("/api/stream/list?since=not-a-time");
    expect(invalidSince.status).toBe(400);
    expect(await invalidSince.json()).toEqual({ error: "since must be a valid ISO timestamp" });
    const invalidUntil = await app.request("/api/stream/list?until=not-a-time");
    expect(invalidUntil.status).toBe(400);
    expect(await invalidUntil.json()).toEqual({ error: "until must be a valid ISO timestamp" });
    const reversed = await app.request(
      "/api/stream/list?since=2026-08-03T10%3A00%3A00.000Z&until=2026-08-03T09%3A00%3A00.000Z",
    );
    expect(reversed.status).toBe(400);
    expect(await reversed.json()).toEqual({ error: "since must not be after until" });
  });

  it.each([
    ["since", "2026-02-30T00:00:00Z"],
    ["until", "2026-01-01T24:00:00Z"],
  ])("GET /api/stream/list rejects impossible %s timestamp components", async (field, value) => {
    const res = await app.request(`/api/stream/list?${field}=${encodeURIComponent(value)}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: `${field} must be a valid ISO timestamp` });
  });

  it.each([
    "since",
    "until",
  ])("GET /api/stream/list rejects unsupported %s sub-millisecond precision", async (field) => {
    const res = await app.request(`/api/stream/list?${field}=2026-08-03T09%3A00%3A00.0009Z`);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: `${field} must use at most millisecond precision` });
  });

  it("GET /api/stream/:id returns 404 on unknown id", async () => {
    const res = await app.request("/api/stream/nonexistent");
    expect(res.status).toBe(404);
  });

  it("POST /api/stream/:id/archive succeeds and excludes from default list", async () => {
    const item = store.emit({ sourceSession: "alice@rig", body: "x" });
    const res = await app.request(`/api/stream/${item.streamItemId}/archive`, { method: "POST" });
    expect(res.status).toBe(200);
    const list = await app.request("/api/stream/list");
    const data = (await list.json()) as unknown[];
    expect(data).toHaveLength(0);
  });

  // ---- PL-004 Phase A revision (R1): SSE route — live GET reaches handler ----
  // Per QA finding: HEAD comparison was inadequate. Dynamic route shadowing
  // (/:streamItemId catching `sse` and `watch` as ids) returns 404 with
  // `stream item not found` instead of the SSE handler. Live GET asserting
  // content-type: text/event-stream proves the handler is reached.

  it("GET /api/stream/sse returns 200 + content-type: text/event-stream (handler reached)", async () => {
    const res = await app.request("/api/stream/sse");
    try {
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type") ?? "").toContain("text/event-stream");
    } finally {
      await res.body?.cancel();
    }
  });

  it("GET /api/stream/watch returns 200 + content-type: text/event-stream (handler reached)", async () => {
    const res = await app.request("/api/stream/watch");
    try {
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type") ?? "").toContain("text/event-stream");
    } finally {
      await res.body?.cancel();
    }
  });

  it.each(["sse", "watch"])("GET /api/stream/%s replays the latest 50 items in order before live items", async (route) => {
    for (let i = 0; i < 52; i++) {
      store.emit({ sourceSession: "alice@rig", body: `history ${i}` });
    }
    const res = await app.request(`/api/stream/${route}`);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    try {
      for (let i = 2; i < 52; i++) {
        expect(decoder.decode((await reader.read()).value)).toContain(`"body":"history ${i}"`);
      }
      store.emit({ sourceSession: "alice@rig", body: "live" });
      expect(decoder.decode((await reader.read()).value)).toContain('"body":"live"');
    } finally {
      await reader.cancel();
    }
  });

  it.each(["sse", "watch"])("GET /api/stream/%s sends backfill and live items without replay duplicates", async (route) => {
    store.emit({ sourceSession: "alice@rig", body: "history" });
    const list = store.list.bind(store);
    const duringReplay = vi.spyOn(store, "list").mockImplementationOnce((opts) => {
      store.emit({ sourceSession: "alice@rig", body: "during replay" });
      return list(opts);
    });
    const res = await app.request(`/api/stream/${route}`);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    try {
      const first = decoder.decode((await reader.read()).value);
      const second = decoder.decode((await reader.read()).value);
      expect(first).toContain('"body":"history"');
      expect(second).toContain('"body":"during replay"');
      store.emit({ sourceSession: "alice@rig", body: "live" });
      expect(decoder.decode((await reader.read()).value)).toContain('"body":"live"');
    } finally {
      duringReplay.mockRestore();
      await reader.cancel();
    }
    await vi.waitFor(() => expect(bus.subscriberCount).toBe(0));
  });

  it.each(["sse", "watch"])("GET /api/stream/%s drains replay arrivals before newer live items", async (route) => {
    store.emit({ sourceSession: "alice@rig", body: "history" });
    const list = store.list.bind(store);
    const duringReplay = vi.spyOn(store, "list").mockImplementationOnce((opts) => {
      const initial = list(opts);
      for (let i = 0; i < 20; i++) store.emit({ sourceSession: "alice@rig", body: `pending-${i}` });
      return initial;
    });
    const res = await app.request(`/api/stream/${route}`);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const bodies: string[] = [];
    try {
      for (let i = 0; i < 22; i++) {
        const frame = decoder.decode((await reader.read()).value);
        const data = frame.split("\n").find((line) => line.startsWith("data: "))!;
        bodies.push((JSON.parse(data.slice(6)) as { body: string }).body);
        if (i === 1) store.emit({ sourceSession: "alice@rig", body: "new live item" });
      }
      expect(bodies).toEqual(["history", ...Array.from({ length: 20 }, (_, i) => `pending-${i}`), "new live item"]);
    } finally {
      duringReplay.mockRestore();
      await reader.cancel();
    }
    await vi.waitFor(() => expect(bus.subscriberCount).toBe(0));
  });

  it.each(["sse", "watch"])("GET /api/stream/%s releases its subscription when cancelled during backfill", async (route) => {
    store.emit({ sourceSession: "alice@rig", body: "existing history" });
    const res = await app.request(`/api/stream/${route}`);
    expect(bus.subscriberCount).toBe(1);
    await res.body?.cancel();
    await vi.waitFor(() => expect(bus.subscriberCount).toBe(0), { timeout: 1000 });
  });

  it("GET /api/stream/sse does NOT return stream-item-not-found (route-order regression guard)", async () => {
    const res = await app.request("/api/stream/sse");
    try {
      expect(res.status).not.toBe(404);
      const ct = res.headers.get("content-type") ?? "";
      expect(ct).not.toContain("application/json");
    } finally {
      await res.body?.cancel();
    }
  });

  it("GET /api/stream/:id/intake says where intake recorded the item: null when it didn't, 404 for an unknown item", async () => {
    const item = store.emit({ sourceSession: deriveCanonicalSessionName("dev", "build", "starter"), body: "obs" });
    const res = await app.request(`/api/stream/${item.streamItemId}/intake`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ streamItemId: item.streamItemId, intake: null });
    expect((await app.request("/api/stream/no-such-item/intake")).status).toBe(404);
  });
});
