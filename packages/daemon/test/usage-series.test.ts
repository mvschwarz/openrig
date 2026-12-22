// 51-08 A3 — the over-time query + top-N burn projection (plan-lock rev-1).
// PM decisions 3+4: ONE daemon-side projection serves both the route and the
// CLI — no fifth copy of thresholds; the rig serves FACTS (rates, spans,
// deltas), the detector owns judgments. RED-first: written before
// usage-series.ts existed.
import { describe, it, expect, beforeEach } from "vitest";
import BetterSqlite3, { type Database } from "better-sqlite3";
import { usageSamplesSchema } from "../src/db/migrations/062_usage_samples.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { telemetryRoutes } from "../src/routes/telemetry.js";
import { UsageSamplesStore } from "../src/domain/usage-samples-store.js";
import { queryUsageSeries, computeTopBurn } from "../src/domain/usage-series.js";

const NOW = "2026-08-07T12:00:00.000Z";

function db_(): Database {
  const db = new BetterSqlite3(":memory:");
  db.exec(usageSamplesSchema.sql);
  return db;
}

function seedContext(
  store: UsageSamplesStore,
  seat: string,
  at: string,
  tin: number,
  tout: number,
): void {
  store.appendContextSample(
    {
      nodeId: `n-${seat}`,
      seatSession: seat,
      source: "claude_statusline_json",
      sampledAt: at,
      totalInputTokens: tin,
      totalOutputTokens: tout,
      usedPercentage: 10,
    },
    at,
  );
}

describe("queryUsageSeries — raw rows, time-bounded, per-seat", () => {
  let db: Database;
  let store: UsageSamplesStore;
  beforeEach(() => {
    db = db_();
    store = new UsageSamplesStore(db);
  });

  it.each([
    ["2026-08-07T11:00:00+01:00", "2026-08-07T10:00:00.000Z"],
    ["2026-08-07T09:00:00-01:00", "2026-08-07T10:00:00.000Z"],
    ["2026-08-07T10:00:00Z", "2026-08-07T10:00:00.000Z"],
  ])("compares the instant of bound %s, not its spelling", (bound, utc) => {
    seedContext(store, "a@r", "2026-08-07T09:59:59.999Z", 1, 0);
    seedContext(store, "a@r", "2026-08-07T10:00:00.000Z", 2, 0);
    seedContext(store, "a@r", "2026-08-07T10:00:00.001Z", 3, 0);
    expect(queryUsageSeries(db, { seatSession: "a@r", sinceIso: bound })).toEqual(queryUsageSeries(db, { seatSession: "a@r", sinceIso: utc }));
    expect(queryUsageSeries(db, { seatSession: "a@r", untilIso: bound })).toEqual(queryUsageSeries(db, { seatSession: "a@r", untilIso: utc }));
  });

  it.each(["2026-02-30T10:00:00Z", "2026-01-32T10:00:00Z", "2026-08-07T24:00:00Z", "2026-08-07T10:60:00Z", "2026-08-07T10:00:60Z"])("keeps unsupported invalid bound %s unchanged", (bound) => {
    seedContext(store, "a@r", "2026-03-01T10:00:00.000Z", 1, 0);
    const expected = db.prepare("SELECT total_input_tokens FROM usage_samples WHERE captured_at >= ? ORDER BY captured_at, id").all(bound) as { total_input_tokens: number }[];
    expect(queryUsageSeries(db, { sinceIso: bound }).map(row => row.totalInputTokens)).toEqual(expected.map(row => row.total_input_tokens));
  });

  it("keeps inclusive/exclusive edges for a bound between stored millisecond instants", () => {
    seedContext(store, "a@r", "2026-08-07T10:00:00.000Z", 1, 0);
    seedContext(store, "a@r", "2026-08-07T10:00:00.001Z", 2, 0);
    const bound = "2026-08-07T11:00:00.0001+01:00";
    expect(queryUsageSeries(db, { sinceIso: bound }).map(row => row.totalInputTokens)).toEqual([2]);
    expect(queryUsageSeries(db, { untilIso: bound }).map(row => row.totalInputTokens)).toEqual([1]);
  });

  it("serves the RAW stored rows filtered by seat and since-bound, oldest first", () => {
    seedContext(store, "a@r", "2026-08-07T10:00:00.000Z", 1000, 100);
    seedContext(store, "a@r", "2026-08-07T11:00:00.000Z", 3000, 200);
    seedContext(store, "b@r", "2026-08-07T11:00:00.000Z", 500, 50);
    const rows = queryUsageSeries(db, { seatSession: "a@r", sinceIso: "2026-08-07T09:00:00.000Z" });
    expect(rows.map((r) => r.totalInputTokens)).toEqual([1000, 3000]);
    expect(rows.every((r) => r.seatSession === "a@r")).toBe(true);
    // no account field in any served row (Option-A pin at the projection)
    for (const r of rows) {
      expect(Object.keys(r).some((k) => /account/i.test(k))).toBe(false);
    }
  });

  it("since-bound is absolute on captured_at: a row just outside is excluded, just inside included", () => {
    seedContext(store, "a@r", "2026-08-07T09:59:59.999Z", 1000, 100);
    seedContext(store, "a@r", "2026-08-07T10:00:00.001Z", 2000, 100);
    const rows = queryUsageSeries(db, { seatSession: "a@r", sinceIso: "2026-08-07T10:00:00.000Z" });
    expect(rows.length).toBe(1);
    expect(rows[0]!.totalInputTokens).toBe(2000);
  });

  it("opts into current rig membership by node ID through the series route", async () => {
    db.exec(coreSchema.sql);
    db.exec(`INSERT INTO rigs (id, name) VALUES ('r1', 'workers'), ('r2', 'workers');
      INSERT INTO nodes (id, rig_id, logical_id) VALUES ('n-a', 'r1', 'worker'), ('n-b', 'r2', 'worker');`);
    const times = ["2026-08-07T10:00:00.000Z", "2026-08-07T11:00:00.000Z", NOW];
    for (const [i, nodeId] of ["n-a", "n-b", "n-removed"].entries()) {
      const at = times[i]!;
      store.appendContextSample({ nodeId, seatSession: "worker", source: "fixture", sampledAt: at,
        totalInputTokens: 10, totalOutputTokens: 0, usedPercentage: 0 }, at);
    }
    const app = telemetryRoutes({ db: () => db });
    const plain = await app.request("/usage/series?lane=context");
    expect((await plain.json()).rows.every((row: object) => !("currentRig" in row))).toBe(true);
    const query = "/usage/series?lane=context&seat=worker&since=2026-08-07T10:00:00.000Z&include_rig=true&limit=3";
    const attributed = await app.request(query);
    expect(attributed.status).toBe(200);
    expect((await attributed.json()).rows).toMatchObject([
      { nodeId: "n-a", currentRig: { id: "r1", name: "workers" } },
      { nodeId: "n-b", currentRig: { id: "r2", name: "workers" } },
      { nodeId: "n-removed", currentRig: null },
    ]);
    db.exec("UPDATE nodes SET rig_id = 'r2', logical_id = 'moved' WHERE id = 'n-a'");
    const moved = await app.request(query);
    expect((await moved.json()).rows[0].currentRig.id).toBe("r2");
  });
});

describe("computeTopBurn — tokens/hour + window velocity, facts not judgments", () => {
  let db: Database;
  let store: UsageSamplesStore;
  beforeEach(() => {
    db = db_();
    store = new UsageSamplesStore(db);
  });

  it("ranks seats by tokens/hour over the window; the synthetic burner is top-1", () => {
    // burner: 600k tokens across 10:00→12:00 (2h) = 300k/h
    seedContext(store, "burner@r", "2026-08-07T10:00:00.000Z", 100_000, 0);
    seedContext(store, "burner@r", "2026-08-07T11:00:00.000Z", 400_000, 0);
    seedContext(store, "burner@r", "2026-08-07T12:00:00.000Z", 700_000, 0);
    // calm seat: 10k across the same span = 5k/h
    seedContext(store, "calm@r", "2026-08-07T10:00:00.000Z", 10_000, 0);
    seedContext(store, "calm@r", "2026-08-07T12:00:00.000Z", 20_000, 0);
    const top = computeTopBurn(db, { windowHours: 4, nowIso: NOW });
    expect(top.ranked.length).toBe(2);
    expect(top.ranked[0]!.seatSession).toBe("burner@r");
    expect(top.ranked[0]!.tokensPerHour).toBe(300_000);
    expect(top.ranked[1]!.seatSession).toBe("calm@r");
    expect(top.ranked[1]!.tokensPerHour).toBe(5_000);
  });

  it("a totals RESET (restart) never fabricates negative burn: positive deltas sum, resets counted", () => {
    seedContext(store, "a@r", "2026-08-07T10:00:00.000Z", 500_000, 0);
    seedContext(store, "a@r", "2026-08-07T11:00:00.000Z", 600_000, 0); // +100k
    seedContext(store, "a@r", "2026-08-07T11:30:00.000Z", 50_000, 0);  // RESET (restart)
    seedContext(store, "a@r", "2026-08-07T12:00:00.000Z", 150_000, 0); // +100k
    const top = computeTopBurn(db, { windowHours: 4, nowIso: NOW });
    expect(top.ranked[0]!.tokensPerHour).toBe(100_000); // 200k positive delta over 2h span
    expect(top.ranked[0]!.resets).toBe(1);
  });

  it("HONEST UNKNOWN: a seat with series history but <2 in-window samples is listed unknown, never 0", () => {
    seedContext(store, "stale@r", "2026-08-07T01:00:00.000Z", 100_000, 0);
    seedContext(store, "stale@r", "2026-08-07T02:00:00.000Z", 200_000, 0);
    seedContext(store, "single@r", "2026-08-07T11:30:00.000Z", 1_000, 0);
    const top = computeTopBurn(db, { windowHours: 2, nowIso: NOW });
    expect(top.ranked.length).toBe(0);
    const unknown = Object.fromEntries(top.unknown.map((u) => [u.seatSession, u.reason]));
    expect(unknown["stale@r"]).toBe("no_fresh_samples");
    expect(unknown["single@r"]).toBe("insufficient_samples");
    // and NEVER a fabricated zero row in the ranking
    expect(top.ranked.some((r) => r.tokensPerHour === 0)).toBe(false);
  });

  it("window velocity rides the provider lane per window kind (facts: first/last/velocity)", () => {
    store.appendProviderWindowSample(
      { seatSession: "a@r", window: "five_hour", usedPercent: 20, resetsAt: null, asOf: "2026-08-07T10:00:00.000Z" },
      "2026-08-07T10:00:00.000Z",
    );
    store.appendProviderWindowSample(
      { seatSession: "a@r", window: "five_hour", usedPercent: 60, resetsAt: null, asOf: "2026-08-07T12:00:00.000Z" },
      "2026-08-07T12:00:00.000Z",
    );
    seedContext(store, "a@r", "2026-08-07T10:00:00.000Z", 1000, 0);
    seedContext(store, "a@r", "2026-08-07T12:00:00.000Z", 2000, 0);
    const top = computeTopBurn(db, { windowHours: 4, nowIso: NOW });
    const w = top.ranked[0]!.windows.find((x) => x.window === "five_hour")!;
    expect(w.usedPercentFirst).toBe(20);
    expect(w.usedPercentLast).toBe(60);
    expect(w.percentPerHour).toBe(20); // +40% over 2h
  });

  it("a provider window that reset inside the span reports no velocity, never a negative one", () => {
    store.appendProviderWindowSample(
      { seatSession: "a@r", window: "five_hour", usedPercent: 90, resetsAt: "2026-08-07T11:00:00.000Z", asOf: "2026-08-07T10:00:00.000Z" },
      "2026-08-07T10:00:00.000Z",
    );
    store.appendProviderWindowSample(
      { seatSession: "a@r", window: "five_hour", usedPercent: 5, resetsAt: "2026-08-07T16:00:00.000Z", asOf: "2026-08-07T12:00:00.000Z" },
      "2026-08-07T12:00:00.000Z",
    );
    seedContext(store, "a@r", "2026-08-07T10:00:00.000Z", 1000, 0);
    seedContext(store, "a@r", "2026-08-07T12:00:00.000Z", 2000, 0);
    const top = computeTopBurn(db, { windowHours: 4, nowIso: NOW });
    const w = top.ranked[0]!.windows.find((x) => x.window === "five_hour")!;
    expect(w.usedPercentFirst).toBe(90);
    expect(w.usedPercentLast).toBe(5);
    expect(w.percentPerHour).toBeNull(); // was (5 - 90) / 2 = -42.5
  });

  function providerSample(at: string, usedPercent: number, resetsAt: string | null) {
    store.appendProviderWindowSample({ seatSession: "a@r", window: "five_hour", usedPercent, resetsAt, asOf: at }, at);
  }
  function fiveHour() {
    seedContext(store, "a@r", "2026-08-07T10:00:00.000Z", 1000, 0);
    seedContext(store, "a@r", "2026-08-07T12:00:00.000Z", 2000, 0);
    return computeTopBurn(db, { windowHours: 4, nowIso: NOW }).ranked[0]!.windows.find((x) => x.window === "five_hour")!;
  }

  it("a window that reset and climbed past the old reading reports no rate across the reset", () => {
    providerSample("2026-08-07T10:00:00.000Z", 10, "2026-08-07T11:00:00.000Z");
    providerSample("2026-08-07T12:00:00.000Z", 30, "2026-08-07T16:00:00.000Z");
    const w = fiveHour();
    expect(w.usedPercentFirst).toBe(10); // the span's first reading
    expect(w.usedPercentLast).toBe(30);
    expect(w.percentPerHour).toBeNull(); // main gave +10%/h across two windows
  });

  it("rates only the latest window's readings after a reset", () => {
    providerSample("2026-08-07T09:00:00.000Z", 95, "2026-08-07T09:30:00.000Z");
    providerSample("2026-08-07T10:00:00.000Z", 10, "2026-08-07T14:30:00.000Z");
    providerSample("2026-08-07T12:00:00.000Z", 30, "2026-08-07T14:30:30.000Z"); // within clock tolerance: same window
    const w = fiveHour();
    expect(w.usedPercentFirst).toBe(95);
    expect(w.percentPerHour).toBe(10); // (30 - 10) / 2h within the current window
  });

  it("topN caps the ranking; the cap is reported so truncation is never silent", () => {
    for (let i = 0; i < 5; i += 1) {
      seedContext(store, `s${i}@r`, "2026-08-07T10:00:00.000Z", 0, 0);
      seedContext(store, `s${i}@r`, "2026-08-07T12:00:00.000Z", (i + 1) * 1000, 0);
    }
    const top = computeTopBurn(db, { windowHours: 4, nowIso: NOW, topN: 2 });
    expect(top.ranked.length).toBe(2);
    expect(top.ranked[0]!.seatSession).toBe("s4@r");
    expect(top.totalRankedSeats).toBe(5);
  });
});


describe("top burn across same-name node histories", () => {
  function sample(store: UsageSamplesStore, nodeId: string, at: string, total: number) {
    store.appendContextSample({ nodeId, seatSession: "dev.qa@reused-rig", source: "codex_token_count_jsonl",
      sampledAt: at, totalInputTokens: total, totalOutputTokens: 0, usedPercentage: 10 }, at);
  }

  it("does not treat alternating node counter baselines as consumption or resets", () => {
    const db = db_();
    try {
      const store = new UsageSamplesStore(db);
      sample(store, "old", "2026-08-07T10:00:00.000Z", 1000);
      sample(store, "new", "2026-08-07T10:30:00.000Z", 100000);
      sample(store, "old", "2026-08-07T11:00:00.000Z", 1000);
      sample(store, "new", "2026-08-07T12:00:00.000Z", 100000);
      expect(computeTopBurn(db, { windowHours: 4, nowIso: NOW }).ranked[0]).toMatchObject({ tokensDelta: 0, tokensPerHour: 0, resets: 0 });
    } finally { db.close(); }
  });

  it("sums actual deltas and resets within each node only", () => {
    const db = db_();
    try {
      const store = new UsageSamplesStore(db);
      sample(store, "old", "2026-08-07T10:00:00.000Z", 1000);
      sample(store, "new", "2026-08-07T10:30:00.000Z", 100000);
      sample(store, "old", "2026-08-07T11:00:00.000Z", 1500);
      sample(store, "new", "2026-08-07T11:30:00.000Z", 500);
      sample(store, "new", "2026-08-07T12:00:00.000Z", 750);
      expect(computeTopBurn(db, { windowHours: 4, nowIso: NOW }).ranked[0]).toMatchObject({ tokensDelta: 750, tokensPerHour: 375, resets: 1 });
    } finally { db.close(); }
  });

  it("reports insufficient samples when neither node has a measurable pair", () => {
    const db = db_();
    try {
      const store = new UsageSamplesStore(db);
      sample(store, "old", "2026-08-07T10:00:00.000Z", 1000);
      sample(store, "new", "2026-08-07T12:00:00.000Z", 100000);
      const result = computeTopBurn(db, { windowHours: 4, nowIso: NOW });
      expect(result.ranked).toEqual([]);
      expect(result.unknown).toEqual([{ seatSession: "dev.qa@reused-rig", reason: "insufficient_samples" }]);
    } finally { db.close(); }
  });
});
